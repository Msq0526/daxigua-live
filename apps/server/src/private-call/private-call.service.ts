import { Injectable, Logger, type OnModuleDestroy, type OnModuleInit } from "@nestjs/common";
import { ErrorCode, type PrivateCallMessage } from "@starlive/shared";
import { genId } from "../common/audit";
import { BizException } from "../common/errors";
import { EVT, publishEvent } from "../common/event-bus";
import { acquireLock } from "../common/lock";
import { isRedirectRoom } from "../common/redirect-guard";
import { getRoom } from "../common/room-store";
import { getBalance, transferCoins } from "../common/wallet-store";
import {
  createPrivateCall,
  findActiveCallOfRoom,
  findOpenCallOfUser,
  getPrivateCall,
  listActivePrivateCalls,
  listRoomPrivateCalls,
  setPrivateCallStatus,
  type PrivateCall,
} from "./pv-store";
import { buildPvWhipUrl, buildPvWhepUrl, pvStreamKey } from "./pv-stream";

/** 通话档位（后台可改可增删；minutes=通话分钟数，coins=整档价格） */
export interface PvPackage {
  minutes: number;
  coins: number;
}

/** 通话地址（仅下发给双方与管理后台；不进任何房间广播） */
export interface PvStreamUrls {
  streamKey: string;
  whipUrl?: string;
  whepUrl?: string;
  playbackUrl: string;
}

function withUrls(c: PrivateCall): PrivateCall & PvStreamUrls {
  const sk = pvStreamKey(c.id);
  return {
    ...c,
    streamKey: sk,
    whipUrl: buildPvWhipUrl(sk),
    whepUrl: buildPvWhepUrl(sk),
    playbackUrl: `/hls/${sk}/index.m3u8`,
  };
}

function pvMessage(call: PrivateCall): PrivateCallMessage {
  return {
    callId: call.id,
    roomId: call.roomId,
    userId: call.userId,
    userName: call.userName,
    status: call.status,
    minutes: call.minutes,
    expiresAt: call.expiresAt,
    ts: Date.now(),
  };
}

/** 全额退款（拒绝/取消）：主播 → 发起者 */
async function refundToUser(call: PrivateCall): Promise<void> {
  const room = await getRoom(call.roomId).catch(() => null);
  if (!room || call.priceCoins <= 0) return;
  await transferCoins(room.ownerId, call.userId, call.priceCoins, "pv_refund", "pv_refund", call.id);
}

@Injectable()
export class PrivateCallService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(PrivateCallService.name);
  private sweepTimer: NodeJS.Timeout | null = null;

  /** 配置（system_config JSON 的 pv_enabled / pv_packages，后台「私密通话设置」卡可改） */
  async config(): Promise<{ pvEnabled: boolean; packages: PvPackage[] }> {
    const { runtimeConfig } = await import("../common/runtime-config");
    const pvEnabled = (await runtimeConfig("pv_enabled")) === "true";
    let packages: PvPackage[] = [
      { minutes: 30, coins: 500 },
      { minutes: 60, coins: 900 },
      { minutes: 90, coins: 1500 },
    ];
    const raw = await runtimeConfig("pv_packages");
    if (raw) {
      try {
        const arr = JSON.parse(raw) as { minutes?: unknown; coins?: unknown }[];
        if (Array.isArray(arr) && arr.length > 0) {
          packages = arr
            .map((p) => ({
              minutes: Math.max(1, Math.floor(Number(p.minutes) || 0)),
              coins: Math.max(1, Math.floor(Number(p.coins) || 0)),
            }))
            .filter((p) => p.minutes > 0 && p.coins > 0);
          if (packages.length === 0) {
            packages = [
              { minutes: 30, coins: 500 },
              { minutes: 60, coins: 900 },
              { minutes: 90, coins: 1500 },
            ];
          }
        }
      } catch {
        /* 解析失败用默认档位 */
      }
    }
    return { pvEnabled, packages };
  }

  /**
   * 房间通话视图（按身份裁剪）：
   * - 发起者：myCall（含 WHIP/播放地址）
   * - 主播：pending 队列 + active 对方画面地址（WHEP）
   * - 其他观众：active 的最小元数据（无任何流地址），甚至可为空——前端对非双方不渲染
   */
  async roomView(roomId: string, userId: string) {
    const cfg = await this.config();
    const room = await getRoom(roomId);
    if (!room) throw new BizException(ErrorCode.NOT_FOUND, "房间不存在", 404);
    const isOwner = room.ownerId === userId;
    const calls = await listRoomPrivateCalls(roomId);
    const mine = calls.find((c) => c.userId === userId) ?? null;
    const active = calls.find((c) => c.status === "active") ?? null;
    const pending = calls.filter((c) => c.status === "pending");

    const myCall = mine ? withUrls(mine) : null;
    const ownerView = isOwner
      ? { pending, active: active ? withUrls(active) : null }
      : null;

    return {
      pvEnabled: cfg.pvEnabled,
      packages: cfg.packages,
      isOwner,
      myCall,
      ownerView,
      active: active
        ? {
            callId: active.id,
            userId: active.userId,
            userName: active.userName,
            minutes: active.minutes,
            expiresAt: active.expiresAt,
          }
        : null,
      pendingCount: pending.length,
    };
  }

  /** 发起 1v1 通话申请：选档一次性扣费；主播拒绝全额退款 */
  async apply(
    roomId: string,
    userId: string,
    userName: string,
    packageIndex: number,
  ): Promise<{ message: PrivateCallMessage; whipUrl: string; playbackUrl: string }> {
    const cfg = await this.config();
    if (!cfg.pvEnabled) throw new BizException(ErrorCode.FORBIDDEN, "私密通话功能未开启", 403);
    const room = await getRoom(roomId);
    if (!room) throw new BizException(ErrorCode.NOT_FOUND, "房间不存在", 404);
    // 私密通话只在平台开播房（redirect 推拉流房的 owner 是导入账号，无通话对象）
    if (isRedirectRoom(room)) {
      throw new BizException(ErrorCode.FORBIDDEN, "该直播间仅可观看", 403);
    }
    if (room.ownerId === userId) {
      throw new BizException(ErrorCode.FORBIDDEN, "不能对自己发起私密通话");
    }
    if (room.status !== "active") {
      throw new BizException(ErrorCode.FORBIDDEN, "主播未开播");
    }

    const pkg = cfg.packages[Math.max(0, packageIndex)] ?? cfg.packages[0];
    if (!pkg) throw new BizException(ErrorCode.INTERNAL, "通话档位未配置");

    const open = await findOpenCallOfUser(userId);
    if (open) throw new BizException(ErrorCode.CONFLICT, "你已有进行中的私密通话申请");

    const release = await acquireLock(`balance:${userId}`, 15000);
    if (!release) throw new BizException(ErrorCode.INTERNAL, "系统繁忙");
    try {
      const balance = await getBalance(userId);
      if (balance.coins < pkg.coins) {
        throw new BizException(ErrorCode.INSUFFICIENT_BALANCE, "星币余额不足");
      }
      const call = await createPrivateCall({
        id: genId("pv_"),
        roomId,
        userId,
        userName,
        minutes: pkg.minutes,
        priceCoins: pkg.coins,
      });
      await transferCoins(userId, room.ownerId, pkg.coins, "pv_pay", "pv_income", call.id);

      const urls = withUrls(call);
      publishEvent(EVT.PV_UPDATED, pvMessage(call));
      return { message: pvMessage(call), whipUrl: urls.whipUrl!, playbackUrl: urls.playbackUrl };
    } finally {
      await release();
    }
  }

  /** 主播同意：active + expires_at = now + minutes */
  async approve(callId: string, userId: string): Promise<void> {
    const call = await requireCall(callId);
    await assertRoomOwner(call, userId);
    if (call.status !== "pending") throw new BizException(ErrorCode.INVALID_AMOUNT, "该申请不在待审批状态");
    const room = await getRoom(call.roomId);
    if (!room || room.status !== "active") {
      throw new BizException(ErrorCode.FORBIDDEN, "主播未开播，无法接通");
    }
    const expiresAt = Date.now() + call.minutes * 60_000;
    await setPrivateCallStatus(callId, "active", { expiresAt });
    publishEvent(EVT.PV_UPDATED, pvMessage({ ...call, status: "active", expiresAt }));
  }

  /** 主播拒绝：全额退款 */
  async reject(callId: string, userId: string): Promise<void> {
    const call = await requireCall(callId);
    await assertRoomOwner(call, userId);
    if (call.status !== "pending") throw new BizException(ErrorCode.INVALID_AMOUNT, "该申请不在待审批状态");
    await setPrivateCallStatus(callId, "rejected", { endedBy: userId });
    await refundToUser(call);
    publishEvent(EVT.PV_UPDATED, pvMessage({ ...call, status: "rejected" }));
  }

  /** 结束：pending 取消走退款；active 直接结束（不退款）；双方或 admin 可挂断 */
  async end(callId: string, userId: string, isAdmin = false): Promise<void> {
    const call = await requireCall(callId);
    const room = await getRoom(call.roomId).catch(() => null);
    const isParticipant = call.userId === userId || room?.ownerId === userId;
    if (!isParticipant && !isAdmin) throw new BizException(ErrorCode.FORBIDDEN, "无权操作该通话", 403);
    if (call.status === "pending") {
      await setPrivateCallStatus(callId, "rejected", { endedBy: userId });
      await refundToUser(call);
      publishEvent(EVT.PV_UPDATED, pvMessage({ ...call, status: "rejected" }));
      return;
    }
    if (call.status === "active") {
      await setPrivateCallStatus(callId, "ended", { endedBy: userId });
      publishEvent(EVT.PV_UPDATED, pvMessage({ ...call, status: "ended" }));
    }
  }

  /** 到期 sweep：active 且过 expires_at → 自动挂断（30s 周期） */
  async sweepExpired(): Promise<void> {
    const all = await listActivePrivateCalls();
    const now = Date.now();
    for (const c of all) {
      if (c.status === "active" && c.expiresAt && now > c.expiresAt) {
        await setPrivateCallStatus(c.id, "ended", { endedBy: "system:expired" });
        publishEvent(EVT.PV_UPDATED, pvMessage({ ...c, status: "ended" }));
        this.logger.log(`[pv:${c.id}] 通话到期自动挂断（${c.minutes} 分钟档）`);
      }
    }
  }

  /** 管理后台监看：先 sweep 过期再返回进行中的通话 */
  async sweepExpiredThenList(): Promise<PrivateCall[]> {
    await this.sweepExpired();
    return listActivePrivateCalls();
  }

  /** 发起者推流端点（WHIP）与播放地址——仅发起者本人可取 */
  async myPublish(userId: string): Promise<{ callId: string; roomId: string; minutes: number; status: string; whipUrl: string; playbackUrl: string } | null> {
    const open = await findOpenCallOfUser(userId);
    if (!open) return null;
    const urls = withUrls(open);
    return {
      callId: open.id,
      roomId: open.roomId,
      minutes: open.minutes,
      status: open.status,
      whipUrl: urls.whipUrl ?? "",
      playbackUrl: urls.playbackUrl,
    };
  }

  /** 主播当前 active 对方画面地址（WHEP）——仅房主可取 */
  async roomActiveStream(roomId: string, userId: string): Promise<{ callId: string; whepUrl?: string } | null> {
    const room = await getRoom(roomId).catch(() => null);
    if (!room || room.ownerId !== userId) return null;
    const active = await findActiveCallOfRoom(roomId);
    if (!active) return null;
    const sk = pvStreamKey(active.id);
    return { callId: active.id, whepUrl: buildPvWhepUrl(sk) };
  }

  onModuleInit(): void {
    this.sweepTimer = setInterval(() => {
      void this.sweepExpired().catch((e) =>
        this.logger.warn(`pv sweep 失败: ${e instanceof Error ? e.message : String(e)}`),
      );
    }, 30_000);
    this.sweepTimer.unref?.();
  }

  onModuleDestroy(): void {
    if (this.sweepTimer) clearInterval(this.sweepTimer);
  }
}

async function requireCall(callId: string): Promise<PrivateCall> {
  const call = await getPrivateCall(callId);
  if (!call) throw new BizException(ErrorCode.NOT_FOUND, "通话不存在", 404);
  return call;
}

/** 审批权限：房间主播 或 admin（resolveAdmin 60s 缓存） */
async function assertRoomOwner(call: PrivateCall, userId: string): Promise<void> {
  const { resolveAdmin } = await import("../common/admin");
  const a = await resolveAdmin(userId).catch(() => null);
  if (a?.isSuperAdmin) return;
  const room = await getRoom(call.roomId);
  if (room?.ownerId === userId) return;
  throw new BizException(ErrorCode.FORBIDDEN, "仅主播可操作", 403);
}
