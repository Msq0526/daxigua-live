import { Injectable, Logger, type OnModuleDestroy, type OnModuleInit } from "@nestjs/common";
import { ErrorCode, type PrivateCallMessage } from "@starlive/shared";
import { genId } from "../common/audit";
import { BizException } from "../common/errors";
import { EVT, publishEvent } from "../common/event-bus";
import { acquireLock } from "../common/lock";
import { q1 } from "../common/mysql";
import { isRedirectRoom } from "../common/redirect-guard";
import { getRoom } from "../common/room-store";
import { getBalance, transferCoins } from "../common/wallet-store";
import { SystemService } from "../system/system.service";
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

/** pending 申请最长等待：超时自动取消 + 全额退款（防主播长期不审批导致资金挂起） */
const PENDING_TTL_MS = 15 * 60_000;
//（该常量在下方使用）

function withUrls(c: PrivateCall): PrivateCall & PvStreamUrls & { callId: string } {
  const sk = pvStreamKey(c.id);
  return {
    ...c,
    // callId 别名：双端发起者侧按 callId 取值（挂断/取消），与 id 等价
    callId: c.id,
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

/**
 * 全额退款（拒绝/取消/超时）：主播 → 发起者。
 * 收款方解析：优先房间现房主；房间已被删除时回查入账流水（pv_income 的收款人）——
 * 任何情况下都不能「静默不退」，解析不到收款人则抛错让状态保持可重试。
 */
async function refundToUser(call: PrivateCall): Promise<void> {
  if (call.priceCoins <= 0) return;
  const room = await getRoom(call.roomId).catch(() => null);
  let streamerId = room?.ownerId;
  if (!streamerId) {
    const ledger = await q1<{ user_id: string }>(
      "SELECT user_id FROM wallet_transactions WHERE ref_id = ? AND type = 'pv_income' LIMIT 1",
      [call.id],
    ).catch(() => null);
    streamerId = ledger?.user_id;
  }
  if (!streamerId) {
    throw new Error(`[pv:${call.id}] 退款失败：无法解析收款方（房间已删且无入账流水）`);
  }
  await transferCoins(streamerId, call.userId, call.priceCoins, "pv_refund", "pv_refund", call.id);
}

/** 退款并转成明确的业务错误（HTTP 端点用）：失败时通话状态未变，可重试 */
async function refundOrThrow(call: PrivateCall): Promise<void> {
  try {
    await refundToUser(call);
  } catch {
    throw new BizException(
      ErrorCode.INTERNAL,
      "退款失败：主播账户余额不足或系统异常，申请已保留，请稍后重试或联系客服",
      500,
    );
  }
}

@Injectable()
export class PrivateCallService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(PrivateCallService.name);
  private sweepTimer: NodeJS.Timeout | null = null;

  constructor(private readonly system: SystemService) {}

  /**
   * 配置（与 mic 同源：SystemService.getConfig → MySQL system_config，
   * 管理后台「私密通话设置」保存后立即生效）。
   * ⚠️ 不用 runtimeConfig（读 Redis hash）——后台 config-update 只写 MySQL，
   * 两个存储源不一致会导致开关/档位保存后不生效。
   */
  async config(): Promise<{ pvEnabled: boolean; packages: PvPackage[] }> {
    const cfg = await this.system.getConfig();
    const pvEnabled = cfg.pv_enabled === "true";
    let packages: PvPackage[] = [
      { minutes: 30, coins: 500 },
      { minutes: 60, coins: 900 },
      { minutes: 90, coins: 1500 },
    ];
    const raw = cfg.pv_packages;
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
   * - 其他观众：active 的最小元数据（无任何流地址）——前端对非双方不渲染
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

    // 私密通话仅开放给「开通直播权限的主播」的房间：房主须有 broadcast 权限
    const { hasPerm } = await import("../common/user-perms");
    const ownerHasBroadcast = await hasPerm(room.ownerId, "broadcast").catch(() => false);
    const pvAvailable = cfg.pvEnabled && ownerHasBroadcast;

    const myCall = mine ? withUrls(mine) : null;
    const ownerView = isOwner
      ? { pending, active: active ? withUrls(active) : null }
      : null;

    // 隐私边界：非当事人（既非发起者也非房主）拿不到任何通话信息——
    // callId 可拼出流地址（/hls/pv_<callId>/…），userName 也不该让同房观众知道谁在私密通话
    const isParticipant = isOwner || !!mine;

    return {
      pvEnabled: cfg.pvEnabled,
      pvAvailable,
      packages: cfg.packages,
      isOwner,
      myCall,
      ownerView,
      active:
        active && isParticipant
          ? {
              callId: active.id,
              userId: active.userId,
              userName: active.userName,
              minutes: active.minutes,
              expiresAt: active.expiresAt,
            }
          : null,
      pendingCount: isParticipant ? pending.length : 0,
    };
  }

  /**
   * 发起 1v1 通话申请：选档一次性扣费；主播拒绝全额退款；
   * pending 超 15 分钟未审批自动取消退款（sweep）。
   * 查重与扣费全部在 balance 锁内完成——并发双开只会成功一笔。
   */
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
    // 权限收口：私密通话仅开放给「开通直播权限的主播」的房间（与弹幕/连麦一致）
    const { hasPerm } = await import("../common/user-perms");
    if (!(await hasPerm(room.ownerId, "broadcast"))) {
      throw new BizException(ErrorCode.FORBIDDEN, "该主播未开通直播权限，无法发起私密通话", 403);
    }

    const pkg = cfg.packages[Math.max(0, packageIndex)] ?? cfg.packages[0];
    if (!pkg) throw new BizException(ErrorCode.INTERNAL, "通话档位未配置");

    // 全程持有用户余额锁：查重（防并发双扣）+ 余额校验 + 扣费 + 建单原子化
    const release = await acquireLock(`balance:${userId}`, 15000);
    if (!release) throw new BizException(ErrorCode.INTERNAL, "系统繁忙");
    try {
      const open = await findOpenCallOfUser(userId); // 锁内复查（并发窗口的另一请求已建单则拒绝）
      if (open) throw new BizException(ErrorCode.CONFLICT, "你已有进行中的私密通话申请");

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

  /** 主播同意：active + expires_at = now + minutes（callId 锁防审批/挂断并发） */
  async approve(callId: string, userId: string): Promise<void> {
    const release = await acquireLock(`pv:${callId}`, 15000);
    if (!release) throw new BizException(ErrorCode.INTERNAL, "系统繁忙");
    try {
      const call = await requireCall(callId); // 锁内重读，拿到最新状态
      await assertRoomOwner(call, userId);
      if (call.status !== "pending") throw new BizException(ErrorCode.INVALID_AMOUNT, "该申请不在待审批状态");
      const room = await getRoom(call.roomId);
      if (!room || room.status !== "active") {
        throw new BizException(ErrorCode.FORBIDDEN, "主播未开播，无法接通");
      }
      // 同一房间同一时刻只允许一路私密通话（否则多路同时计费、多路推流互相抢占）
      const other = await findActiveCallOfRoom(call.roomId);
      if (other && other.id !== callId) {
        throw new BizException(ErrorCode.CONFLICT, "你已有一路进行中的私密通话，请先结束");
      }
      const expiresAt = Date.now() + call.minutes * 60_000;
      await setPrivateCallStatus(callId, "active", { expiresAt });
      publishEvent(EVT.PV_UPDATED, pvMessage({ ...call, status: "active", expiresAt }));
    } finally {
      await release();
    }
  }

  /** 主播拒绝：全额退款（锁内状态复查，杜绝并发双重退款） */
  async reject(callId: string, userId: string): Promise<void> {
    const release = await acquireLock(`pv:${callId}`, 15000);
    if (!release) throw new BizException(ErrorCode.INTERNAL, "系统繁忙");
    try {
      const call = await requireCall(callId);
      await assertRoomOwner(call, userId);
      if (call.status !== "pending") throw new BizException(ErrorCode.INVALID_AMOUNT, "该申请不在待审批状态");
      // 先退款、后落状态：退款失败（如主播已把这笔钱花掉/提现）时状态仍是 pending，
      // 可由主播重试或 15 分钟超时 sweep 兜底；反过来先落 rejected 则退款失败后无人补偿
      await refundOrThrow(call);
      await setPrivateCallStatus(callId, "rejected", { endedBy: userId });
      publishEvent(EVT.PV_UPDATED, pvMessage({ ...call, status: "rejected" }));
    } finally {
      await release();
    }
  }

  /**
   * 结束/取消：pending 取消走全额退款；active 直接结束（不退款）。
   * 双方或 admin 可调用；callId 锁防并发双退款。
   */
  async end(callId: string, userId: string, isAdmin = false): Promise<void> {
    const release = await acquireLock(`pv:${callId}`, 15000);
    if (!release) throw new BizException(ErrorCode.INTERNAL, "系统繁忙");
    try {
      const call = await requireCall(callId);
      const room = await getRoom(call.roomId).catch(() => null);
      const isParticipant = call.userId === userId || room?.ownerId === userId;
      if (!isParticipant && !isAdmin) throw new BizException(ErrorCode.FORBIDDEN, "无权操作该通话", 403);
      if (call.status === "pending") {
        await refundOrThrow(call); // 先退款后落状态（同 reject）
        await setPrivateCallStatus(callId, "rejected", { endedBy: userId });
        publishEvent(EVT.PV_UPDATED, pvMessage({ ...call, status: "rejected" }));
        return;
      }
      if (call.status === "active") {
        await setPrivateCallStatus(callId, "ended", { endedBy: userId });
        publishEvent(EVT.PV_UPDATED, pvMessage({ ...call, status: "ended" }));
      }
    } finally {
      await release();
    }
  }

  /**
   * sweep（30s 周期，callId 锁逐条防并发）：
   * 1) active 过 expires_at → 自动挂断（不退款）
   * 2) pending 超 15 分钟未审批 → 自动取消 + 全额退款（防资金长期挂起）
   * 单条失败不影响同轮其余通话；退款失败的保持 pending，下轮继续重试。
   */
  async sweepExpired(): Promise<void> {
    const all = await listActivePrivateCalls();
    const now = Date.now();
    for (const c of all) {
      const release = await acquireLock(`pv:${c.id}`, 15000);
      if (!release) continue;
      try {
        const fresh = await getPrivateCall(c.id);
        if (!fresh) continue;
        if (fresh.status === "active" && fresh.expiresAt && now > fresh.expiresAt) {
          await setPrivateCallStatus(fresh.id, "ended", { endedBy: "system:expired" });
          publishEvent(EVT.PV_UPDATED, pvMessage({ ...fresh, status: "ended" }));
          this.logger.log(`[pv:${fresh.id}] 通话到期自动挂断（${fresh.minutes} 分钟档）`);
        } else if (fresh.status === "pending" && now - fresh.createdAt > PENDING_TTL_MS) {
          // 先退款后落状态：退款失败则保持 pending，下一轮继续重试（不会出现「已取消但没退钱」）
          await refundToUser(fresh);
          await setPrivateCallStatus(fresh.id, "rejected", { endedBy: "system:pending_timeout" });
          publishEvent(EVT.PV_UPDATED, pvMessage({ ...fresh, status: "rejected" }));
          this.logger.log(`[pv:${fresh.id}] pending 超 15 分钟未审批，自动取消并退款`);
        }
      } catch (e) {
        // 单条失败（如主播余额不足导致退款失败）只记录，不中断同轮其余通话
        this.logger.warn(`[pv:${c.id}] sweep 处理失败: ${e instanceof Error ? e.message : String(e)}`);
      } finally {
        release?.();
      }
    }
  }

  /** 发起者推流端点（WHIP）与播放地址——仅发起者本人可取 */
  async myPublish(
    userId: string,
  ): Promise<{ callId: string; roomId: string; minutes: number; status: string; whipUrl: string; playbackUrl: string } | null> {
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

  /** 管理后台监看：先 sweep 过期/超时再返回进行中的通话 */
  async sweepExpiredThenList(): Promise<PrivateCall[]> {
    await this.sweepExpired();
    return listActivePrivateCalls();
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
