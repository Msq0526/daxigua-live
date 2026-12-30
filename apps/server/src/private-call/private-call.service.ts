import { Injectable, Logger, type OnModuleDestroy, type OnModuleInit } from "@nestjs/common";
import { ErrorCode, Keys, type PrivateCallMessage } from "@starlive/shared";
import { genId } from "../common/audit";
import { BizException } from "../common/errors";
import { EVT, publishEvent } from "../common/event-bus";
import { acquireLock } from "../common/lock";
import { q1 } from "../common/mysql";
import { callPlaySession, revokeCallPlaySession, withPlayToken } from "../common/play-session";
import { pvPublishToken, withPublishToken } from "../common/publish-token";
import { redis } from "../common/redis";
import { isRedirectRoom } from "../common/redirect-guard";
import { getRoom } from "../common/room-store";
import { config } from "../config/config";
import { escrowCoins, releaseEscrow, settleEscrow, transferCoins } from "../common/wallet-store";
import { SystemService } from "../system/system.service";
import {
  busyView,
  createPrivateCall,
  findActiveCallOfRoom,
  findOpenCallOfUser,
  getPrivateCall,
  idleView,
  listActivePrivateCalls,
  listRoomPrivateCalls,
  setPrivateCallStatus,
  waitHint,
  type PrivateCall,
} from "./pv-store";
import { buildPvPlaybackUrl, buildPvWhepUrl, buildPvWhipUrl, pvOwnerStreamKey, pvStreamKey } from "./pv-stream";

/** 通话档位（后台可改可增删；minutes=通话分钟数，coins=整档价格） */
export interface PvPackage {
  minutes: number;
  coins: number;
}

/** pending 申请最长等待：超时自动取消 + 全额退回（防主播长期不审批导致资金挂起） */
const PENDING_TTL_MS = 15 * 60_000;

/**
 * 通话进行中，房间停播 / 被封禁 / 被删除持续超过这个时长才自动挂断并结算：
 * 主播App关播、OBS 断线都会让房间离线——留出重连时间，不让推流抖一下就掐断一通付费通话。
 */
const ROOM_OFFLINE_GRACE_MS = 60_000;

/** 下发给客户端的通话对象：不含资金托管的内部字段（escrowed / ownerId） */
type PrivateCallView = Omit<PrivateCall, "escrowed" | "ownerId">;

/**
 * 一路流的地址：
 * - whepUrl / playbackUrl：看这路流（带播放凭据 ?tok=<通话级播放会话>，通话结束即作废）
 * - whipUrl：往这路流推（带推流令牌 ?tok=<publish token>，只有该推流的一方拿得到）
 */
interface PvStreamUrls {
  streamKey: string;
  whipUrl: string;
  whepUrl?: string;
  playbackUrl: string;
}

function withTok(url: string | undefined, tok: string): string | undefined {
  return url ? withPlayToken(url, tok) : undefined;
}

/** 发起者这一侧的流（pv_<callId>）：发起者推、主播看 */
function callerStream(call: PrivateCall, tok: string): PvStreamUrls {
  const sk = pvStreamKey(call.id);
  return {
    streamKey: sk,
    whipUrl: withPublishToken(buildPvWhipUrl(sk), pvPublishToken(sk)),
    whepUrl: withTok(buildPvWhepUrl(sk), tok),
    playbackUrl: withTok(buildPvPlaybackUrl(sk), tok) ?? buildPvPlaybackUrl(sk),
  };
}

/** 主播这一侧的流（pvo_<callId>）：主播推、发起者看 */
function ownerStream(call: PrivateCall, tok: string): PvStreamUrls {
  const sk = pvOwnerStreamKey(call.id);
  return {
    streamKey: sk,
    whipUrl: withPublishToken(buildPvWhipUrl(sk), pvPublishToken(sk)),
    whepUrl: withTok(buildPvWhepUrl(sk), tok),
    playbackUrl: withTok(buildPvPlaybackUrl(sk), tok) ?? buildPvPlaybackUrl(sk),
  };
}

function baseView(c: PrivateCall): PrivateCallView & { callId: string } {
  const { escrowed: _escrowed, ownerId: _ownerId, ...rest } = c;
  // callId 别名：双端发起者侧按 callId 取值（挂断/取消），与 id 等价
  return { ...rest, callId: c.id };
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

/** 通话级播放凭据：双方共用，只允许看这路通话的两条流；寿命跟随通话剩余时间 */
async function playTokenOf(call: PrivateCall): Promise<string> {
  const ttl =
    call.status === "active" && call.expiresAt
      ? Math.max(call.expiresAt - Date.now(), 30_000) + 60_000
      : PENDING_TTL_MS;
  return callPlaySession(call.id, ttl);
}

/** 资金操作失败统一转成业务错误：通话 / 申请状态未变，可重试；底层原因记日志便于排查 */
const moneyLogger = new Logger("PrivateCall");
function moneyError(what: string, callId: string, e: unknown): BizException {
  moneyLogger.error(
    `[pv:${callId}] ${what}失败: ${e instanceof Error ? `${e.message} ${(e as { code?: string }).code ?? ""}` : String(e)}`,
  );
  return new BizException(
    ErrorCode.INTERNAL,
    `${what}失败：系统繁忙或资金状态异常，申请已保留，请稍后重试或联系客服`,
    500,
  );
}

/**
 * 全额退款（拒绝 / 取消 / 超时）：把钱退回发起者。
 * - 走托管的新申请：钱一直冻结在发起者自己的钱包里，直接解冻（不依赖主播余额，不可能因主播花掉而失败）；
 * - 升级前创建的存量申请：钱当初已直接转给主播，沿用「主播 → 发起者」反向转账，
 *   收款方优先取房间现房主，房间已删时回查入账流水；解析不到则抛错让状态保持可重试。
 */
async function refundToUser(call: PrivateCall): Promise<void> {
  if (call.priceCoins <= 0) return;
  if (call.escrowed) {
    await releaseEscrow(call.userId, call.priceCoins, "pv_refund", call.id);
    return;
  }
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
  } catch (e) {
    throw moneyError("退款", call.id, e);
  }
}

/**
 * 履约完成（通话接通过并结束 / 到期挂断）：把托管的费用结算给主播。
 * 结算对象优先取申请时记下的房主，房间之后被删或换了主人都不影响。
 * 存量（未托管）申请的钱当初已在主播账上，无需结算。
 */
async function settleToOwner(call: PrivateCall): Promise<void> {
  if (call.priceCoins <= 0 || !call.escrowed) return;
  const ownerId = call.ownerId ?? (await getRoom(call.roomId).catch(() => null))?.ownerId;
  if (!ownerId) throw new Error(`[pv:${call.id}] 结算失败：无法解析收款方`);
  await settleEscrow(call.userId, ownerId, call.priceCoins, "pv_income", call.id);
}

async function settleOrThrow(call: PrivateCall): Promise<void> {
  try {
    await settleToOwner(call);
  } catch (e) {
    throw moneyError("结算", call.id, e);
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

@Injectable()
export class PrivateCallService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(PrivateCallService.name);
  private sweepTimer: NodeJS.Timeout | null = null;
  /** 通话 ID → 第一次发现其房间离线的时刻（只在内存里：进程重启后重新计时，多等一分钟无伤大雅） */
  private roomOfflineSince = new Map<string, number>();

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
    const defaults: PvPackage[] = [
      { minutes: 30, coins: 500 },
      { minutes: 60, coins: 900 },
      { minutes: 90, coins: 1500 },
    ];
    let packages = defaults;
    const raw = cfg.pv_packages;
    if (raw) {
      try {
        const arr = JSON.parse(raw) as { minutes?: unknown; coins?: unknown }[];
        if (Array.isArray(arr) && arr.length > 0) {
          const parsed = arr
            .map((p) => ({
              minutes: Math.max(1, Math.floor(Number(p.minutes) || 0)),
              coins: Math.max(1, Math.floor(Number(p.coins) || 0)),
            }))
            .filter((p) => p.minutes > 0 && p.coins > 0);
          if (parsed.length > 0) packages = parsed;
        }
      } catch {
        /* 解析失败用默认档位 */
      }
    }
    return { pvEnabled, packages };
  }

  /**
   * 房间通话视图（按身份裁剪）：
   * - 发起者：myCall（自己这路的推流地址；接通后还有看主播这路流的地址 + 播放凭据）
   * - 主播：pending 队列；接通后拿到看发起者这路流的地址、自己这路流的推流地址 + 播放凭据
   * - 其他观众：什么都不给——流地址本身不鉴权（MediaMTX 只认路径名），凭据就是钥匙，
   *   绝不能出现在非当事人的视图里；callId / userName 也不给。
   * - 所有人都能拿到 busy：主播是不是在通话中、还要多久结束（不含通话 ID 与发起人）。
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

    const isParticipant = isOwner || !!mine;
    // 播放凭据只在「已接通」时签发；pending 阶段还没有流可看
    const tok = active && isParticipant ? await playTokenOf(active) : null;

    const myCall =
      mine && tok && active?.id === mine.id
        ? { ...baseView(mine), ...this.callerSide(active, tok) }
        : mine && isParticipant
          ? { ...baseView(mine), whipUrl: callerStream(mine, "").whipUrl }
          : null;
    const ownerView = isOwner
      ? {
          pending: pending.map(baseView),
          active: active && tok ? { ...baseView(active), ...this.ownerSide(active, tok) } : null,
        }
      : null;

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
      // 主播忙碌状态：对所有人公开（只有剩余时间）
      busy: busyView(roomId, active),
    };
  }

  /** 发起者侧（接通后）：自己这路（推）+ 主播那路（看） */
  private callerSide(call: PrivateCall, tok: string) {
    const mine = callerStream(call, tok);
    const theirs = ownerStream(call, tok);
    return {
      sid: tok,
      whipUrl: mine.whipUrl,
      playbackUrl: mine.playbackUrl,
      // 看主播这路流（双向通话；此前只有观众→主播单向，主播的回话只能走公开房间流）
      peerWhepUrl: theirs.whepUrl,
      peerPlaybackUrl: theirs.playbackUrl,
    };
  }

  /** 主播侧（接通后）：看发起者这路 + 自己这路（推） */
  private ownerSide(call: PrivateCall, tok: string) {
    const theirs = callerStream(call, tok);
    const mine = ownerStream(call, tok);
    return {
      sid: tok,
      whepUrl: theirs.whepUrl,
      playbackUrl: theirs.playbackUrl,
      // 主播自己往这路流推（发起者看这一路）
      ownerWhipUrl: mine.whipUrl,
      ownerPlaybackUrl: mine.playbackUrl,
    };
  }

  /**
   * 发起 1v1 通话申请：选档一次性付费（资金托管：冻结在发起者自己钱包里）；
   * 主播拒绝 / 超时全额解冻退回；接通并结束（或到期挂断）才结算给主播。
   * pending 超 15 分钟未审批自动取消退款（sweep）。
   * 查重与冻结全部在 balance 锁内完成——并发双开只会成功一笔。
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
    // 主播正在和别人通话时不接受新申请：否则这笔钱会被冻结着排队，观众也不知道要等到什么时候。
    // 直接告诉他还要等多久，界面同样会显示倒计时。
    const ongoing = await findActiveCallOfRoom(roomId);
    if (ongoing) {
      throw new BizException(
        ErrorCode.CONFLICT,
        `主播正在私密通话中，约 ${waitHint(ongoing.expiresAt)} 后结束，请稍后再发起`,
        409,
      );
    }

    const pkg = cfg.packages[Math.max(0, packageIndex)] ?? cfg.packages[0];
    if (!pkg) throw new BizException(ErrorCode.INTERNAL, "通话功能暂未开放");

    // 全程持有用户余额锁：查重（防并发双扣）+ 冻结 + 建单原子化
    const release = await acquireLock(`balance:${userId}`, 15000);
    if (!release) throw new BizException(ErrorCode.INTERNAL, "系统繁忙");
    const callId = genId("pv_");
    // escrowed = 「钱已冻结、但还没有申请记录对它负责」；建单成功后由记录的生命周期负责资金
    let escrowed = false;
    try {
      const open = await findOpenCallOfUser(userId); // 锁内复查（并发窗口的另一请求已建单则拒绝）
      if (open) throw new BizException(ErrorCode.CONFLICT, "你已有进行中的私密通话申请");

      let call: PrivateCall;
      try {
        // 先冻结、后建单：余额校验与冻结在同一条事务里，不存在「查完余额又被花掉」的窗口
        await escrowCoins(userId, pkg.coins, "pv_pay", callId);
        escrowed = true;
        call = await createPrivateCall({
          id: callId,
          roomId,
          userId,
          userName,
          minutes: pkg.minutes,
          priceCoins: pkg.coins,
          escrowed: true,
          ownerId: room.ownerId,
        });
        escrowed = false;
      } catch (e) {
        if ((e as Error & { code?: string }).code === "INSUFFICIENT_BALANCE") {
          const currency = (await this.system.getConfig()).currency_name || "星币";
          throw new BizException(ErrorCode.INSUFFICIENT_BALANCE, `${currency}余额不足`);
        }
        // 冻结成功但建单失败：立刻把刚冻结的钱解冻回去，不能让用户的钱悬空
        if (escrowed) {
          await releaseEscrow(userId, pkg.coins, "pv_refund", callId).catch((err) =>
            this.logger.error(`[pv:${callId}] 建单失败后解冻失败，需人工核对: ${String(err)}`),
          );
        }
        throw e;
      }

      // 申请阶段不签发播放凭据（还没有流可看），只给发起者自己的推流地址
      const urls = callerStream(call, "");
      publishEvent(EVT.PV_UPDATED, pvMessage(call));
      return { message: pvMessage(call), whipUrl: urls.whipUrl, playbackUrl: urls.playbackUrl };
    } finally {
      await release();
    }
  }

  /**
   * 接通后自动录制双方两路视频（进 Redis 队列，由 worker 落盘 + 写元数据）。
   * 录像只存在服务端；后台有 moderation.private_call 权限的管理员和通话双方可看。
   */
  private async enqueuePvRecordings(
    call: PrivateCall,
    room: { title?: string; ownerId?: string },
  ): Promise<void> {
    const base = {
      type: "pv_recording",
      callId: call.id,
      roomId: call.roomId,
      roomTitle: room.title ?? call.roomId,
      userId: call.userId,
      userName: call.userName,
      ownerId: room.ownerId ?? call.ownerId ?? "",
      maxSeconds: call.minutes * 60 + 120,
    };
    const jobs = [
      { ...base, side: "caller", streamKey: pvStreamKey(call.id) },
      { ...base, side: "owner", streamKey: pvOwnerStreamKey(call.id) },
    ];
    for (const job of jobs) {
      await redis().lpush(Keys.queueRecording, JSON.stringify(job));
    }
  }

  /** 通话结束：主动断开两路私密流通路（推流端不退出也能让录像/监看停止） */
  private async stopPvStreams(callId: string): Promise<void> {
    const paths = [pvStreamKey(callId), pvOwnerStreamKey(callId)];
    await Promise.all(
      paths.map(async (p) => {
        try {
          await fetch(`${config.mediamtxApi}/v3/paths/delete/${encodeURIComponent(p)}`, {
            method: "DELETE",
            signal: AbortSignal.timeout(3000),
          });
        } catch {
          /* MediaMTX 不可达不影响挂断结算 */
        }
      }),
    );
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
      const startedAt = Date.now();
      const expiresAt = startedAt + call.minutes * 60_000;
      await setPrivateCallStatus(callId, "active", { expiresAt });
      publishEvent(EVT.PV_UPDATED, pvMessage({ ...call, status: "active", expiresAt }));
      // 全房间：主播进入通话，告诉大家还要等多久（不含通话 ID 与发起人）
      publishEvent(EVT.PV_BUSY, busyView(call.roomId, { ...call, status: "active", expiresAt, approvedAt: startedAt })!);
      // 自动录像：双方两路流各录一份（worker 并行录制，互不影响）
      await this.enqueuePvRecordings(
        { ...call, status: "active", expiresAt },
        { title: room.title, ownerId: room.ownerId },
      ).catch((e) => this.logger.warn(`[pv:${callId}] 录制入队失败: ${e instanceof Error ? e.message : String(e)}`));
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
      // 先退款、后落状态：退款失败时状态仍是 pending，可由主播重试或 15 分钟超时 sweep 兜底
      await refundOrThrow(call);
      await setPrivateCallStatus(callId, "rejected", { endedBy: userId });
      publishEvent(EVT.PV_UPDATED, pvMessage({ ...call, status: "rejected" }));
      await revokeCallPlaySession(call.id).catch(() => undefined);
    } finally {
      await release();
    }
  }

  /**
   * 结束/取消：pending 取消 → 全额退回；接通过（active）后结束 → 通话已履约，把托管的费用结算给主播。
   * 双方或 admin 可调用；callId 锁防并发双退 / 双结。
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
      } else if (call.status === "active") {
        // 先结算、后落状态：结算失败时通话仍是 active，可重试，钱不会卡在托管里
        await settleOrThrow(call);
        await setPrivateCallStatus(callId, "ended", { endedBy: userId });
        publishEvent(EVT.PV_UPDATED, pvMessage({ ...call, status: "ended" }));
        publishEvent(EVT.PV_BUSY, idleView(call.roomId));
        // 断开两路私密流：即使某一端 App 没退出也不会继续录 / 继续推
        await this.stopPvStreams(call.id).catch(() => undefined);
      }
      // 通话结束：播放凭据立即作废（流在 2 秒内被拒）
      await revokeCallPlaySession(call.id).catch(() => undefined);
    } finally {
      await release();
    }
  }

  /**
   * sweep（30s 周期，callId 锁逐条防并发）：
   * 1) active 过 expires_at → 自动挂断并把托管费用结算给主播
   * 2) active 但房间停播 / 被封禁 / 被删除持续超过宽限期 → 挂断并结算
   *    （主播关播走人后，发起者的钱不能一直冻着占到期；发起者也省得对着黑屏等挂断）
   * 3) pending 超 15 分钟未审批 → 自动取消 + 全额退回（防资金长期挂起）
   * 单条失败不影响同轮其余通话；资金操作失败的保持原状态，下轮继续重试。
   */
  async sweepExpired(): Promise<void> {
    const all = await listActivePrivateCalls();
    const now = Date.now();
    // 已经不在进行中的通话不再需要离线计时
    for (const id of this.roomOfflineSince.keys()) {
      if (!all.some((c) => c.id === id)) this.roomOfflineSince.delete(id);
    }
    for (const c of all) {
      const room = await getRoom(c.roomId).catch(() => null);
      const roomLive = !!room && room.status === "active" && !room.banned;
      if (roomLive) {
        this.roomOfflineSince.delete(c.id);
      } else if (c.status === "active") {
        this.roomOfflineSince.set(c.id, this.roomOfflineSince.get(c.id) ?? now);
      }

      const release = await acquireLock(`pv:${c.id}`, 15_000);
      if (!release) continue;
      try {
        const fresh = await getPrivateCall(c.id);
        if (!fresh) continue;
        if (fresh.status === "active" && fresh.expiresAt && now > fresh.expiresAt) {
          await settleToOwner(fresh);
          await setPrivateCallStatus(fresh.id, "ended", { endedBy: "system:expired" });
          await revokeCallPlaySession(fresh.id).catch(() => undefined);
          publishEvent(EVT.PV_UPDATED, pvMessage({ ...fresh, status: "ended" }));
          publishEvent(EVT.PV_BUSY, idleView(fresh.roomId));
          await this.stopPvStreams(fresh.id).catch(() => undefined);
          this.logger.log(`[pv:${fresh.id}] 通话到期自动挂断（${fresh.minutes} 分钟档），费用已结算给主播`);
        } else if (
          fresh.status === "active" &&
          !roomLive &&
          now - (this.roomOfflineSince.get(fresh.id) ?? now) >= ROOM_OFFLINE_GRACE_MS
        ) {
          const latest = await getRoom(fresh.roomId).catch(() => null);
          if (latest && latest.status === "active" && !latest.banned) continue; // 锁内复查：刚恢复开播就不挂
          await settleToOwner(fresh);
          await setPrivateCallStatus(fresh.id, "ended", { endedBy: "system:room_offline" });
          await revokeCallPlaySession(fresh.id).catch(() => undefined);
          publishEvent(EVT.PV_UPDATED, pvMessage({ ...fresh, status: "ended" }));
          publishEvent(EVT.PV_BUSY, idleView(fresh.roomId));
          await this.stopPvStreams(fresh.id).catch(() => undefined);
          this.logger.warn(`[pv:${fresh.id}] 房间已停播超过 1 分钟，自动挂断并把费用结算给主播`);
        } else if (fresh.status === "pending" && now - fresh.createdAt > PENDING_TTL_MS) {
          // 先退款后落状态：退款失败则保持 pending，下一轮继续重试（不会出现「已取消但没退钱」）
          await refundToUser(fresh);
          await setPrivateCallStatus(fresh.id, "rejected", { endedBy: "system:pending_timeout" });
          publishEvent(EVT.PV_UPDATED, pvMessage({ ...fresh, status: "rejected" }));
          this.logger.log(`[pv:${fresh.id}] pending 超 15 分钟未审批，自动取消并退款`);
        }
      } catch (e) {
        // 单条失败只记录，不中断同轮其余通话；该通话保持原状态，下一轮重试
        this.logger.warn(`[pv:${c.id}] sweep 处理失败: ${e instanceof Error ? e.message : String(e)}`);
      } finally {
        release?.();
      }
    }
  }

  /** 发起者端：自己这路的推流地址；接通后另有播放凭据与看主播那路流的地址——仅发起者本人可取 */
  async myPublish(
    userId: string,
  ): Promise<{
    callId: string;
    roomId: string;
    minutes: number;
    status: string;
    whipUrl: string;
    playbackUrl: string;
    sid?: string;
    peerWhepUrl?: string;
    peerPlaybackUrl?: string;
  } | null> {
    const open = await findOpenCallOfUser(userId);
    if (!open) return null;
    const mine = callerStream(open, "");
    const base = {
      callId: open.id,
      roomId: open.roomId,
      minutes: open.minutes,
      status: open.status,
      whipUrl: mine.whipUrl,
      playbackUrl: mine.playbackUrl,
    };
    if (open.status !== "active") return base;
    const tok = await playTokenOf(open);
    return { ...base, ...this.callerSide(open, tok) };
  }

  /**
   * 主播端：接通后拿到看发起者这路流的地址、自己这路流的推流地址、播放凭据——仅房主可取。
   * （/pv/publish 是发起者用的；/pv/active-stream 与本方法等价，保留旧路径兼容已发布的客户端）
   */
  async ownerPublish(
    roomId: string,
    userId: string,
  ): Promise<{
    callId: string;
    sid: string;
    whepUrl?: string;
    playbackUrl: string;
    ownerWhipUrl: string;
    ownerPlaybackUrl: string;
  } | null> {
    const room = await getRoom(roomId).catch(() => null);
    if (!room || room.ownerId !== userId) return null;
    const active = await findActiveCallOfRoom(roomId);
    if (!active) return null;
    const tok = await playTokenOf(active);
    return { callId: active.id, ...this.ownerSide(active, tok) };
  }

  /** 房主拉当前通话的双方画面地址——仅房主可取（= ownerPublish） */
  async roomActiveStream(roomId: string, userId: string): Promise<Record<string, unknown> | null> {
    return this.ownerPublish(roomId, userId);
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
