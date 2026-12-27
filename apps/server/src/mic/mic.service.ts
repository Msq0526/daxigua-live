import { Injectable, Logger, type OnModuleDestroy, type OnModuleInit } from "@nestjs/common";
import { ErrorCode, type MicSeatMessage } from "@starlive/shared";
import { genId } from "../common/audit";
import { BizException } from "../common/errors";
import { EVT, publishEvent } from "../common/event-bus";
import { acquireLock } from "../common/lock";
import {
  countActiveMic,
  createMicApplication,
  findActiveMicAnywhere,
  findActiveMicOfUser,
  findActiveMicOfUserAnywhere,
  getMicApplication,
  listOpenMicApplications,
  listRoomMic,
  setMicStatus,
  usedSeatNos,
  type MicApplication,
} from "../common/mic-store";
import { isRedirectRoom } from "../common/redirect-guard";
import { getRoom } from "../common/room-store";
import { micPublishToken, withPublishToken } from "../common/publish-token";
import { escrowCoins, releaseEscrow, settleEscrow, transferCoins } from "../common/wallet-store";
import { SystemService } from "../system/system.service";
import { isWebrtcPlaybackEnabled } from "../common/feature-flags";
import {
  buildMicPlaybackUrl,
  buildMicWhipUrl,
  buildMicWhepUrl,
  micStreamKey,
  withMicStreamUrls,
} from "./mic-stream";

const DEFAULTS = {
  price: 100,
  maxSeats: 3,
};

/** 待审批申请最长保留时间：超时自动取消并退钱（不让托管的费用无限期挂着） */
const PENDING_TTL_MS = 15 * 60_000;

@Injectable()
export class MicService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(MicService.name);
  private sweepTimer: NodeJS.Timeout | null = null;

  constructor(private readonly system: SystemService) {}

  /** 房间连麦配置（价格/麦位数/是否开启） */
  private async settings() {
    const cfg = await this.system.getConfig();
    const price = Number(cfg.mic_price_coins ?? DEFAULTS.price);
    const maxSeats = Number(cfg.mic_max_seats ?? DEFAULTS.maxSeats);
    return {
      enabled: (cfg.mic_enabled ?? "true") !== "false",
      price: Number.isFinite(price) && price >= 0 ? Math.floor(price) : DEFAULTS.price,
      maxSeats: Number.isFinite(maxSeats) && maxSeats > 0 ? Math.floor(maxSeats) : DEFAULTS.maxSeats,
    };
  }

  private toMessage(a: MicApplication): MicSeatMessage {
    return {
      id: a.id,
      roomId: a.roomId,
      userId: a.userId,
      userName: a.userName,
      seatNo: a.seatNo,
      priceCoins: a.priceCoins,
      freeMic: a.freeMic,
      status: a.status,
      createdAt: a.createdAt,
      approvedAt: a.approvedAt,
      ts: Date.now(),
    };
  }

  private broadcast(a: MicApplication) {
    publishEvent(EVT.MIC_UPDATED, this.toMessage(a));
  }

  /** 房间麦位情况：谁在麦上、谁在排队、价格、剩余麦位数 */
  async list(roomId: string, viewerId?: string) {
    const room = await getRoom(roomId);
    if (!room) throw new BizException(ErrorCode.NOT_FOUND, "房间不存在");
    const [apps, s] = await Promise.all([listRoomMic(roomId), this.settings()]);
    const active = apps.filter((a) => a.status === "active");
    const pending = apps.filter((a) => a.status === "pending");
    const isOwner = viewerId === room.ownerId;
    const webrtcEnabled = await isWebrtcPlaybackEnabled();
    return {
      enabled: s.enabled,
      priceCoins: s.price,
      maxSeats: s.maxSeats,
      activeSeats: active.map((a) => withMicStreamUrls(this.toMessage(a), webrtcEnabled)),
      // 排队名单只给房主看，避免暴露谁在申请
      pendingCount: isOwner ? pending.length : undefined,
      pending: isOwner ? pending.map((a) => this.toMessage(a)) : undefined,
      myApplication: viewerId
        ? apps
            .filter((a) => a.userId === viewerId)
            .map((a) => this.toMessage(a))
            .map((a) => withMicStreamUrls(a, webrtcEnabled))[0]
        : undefined,
      isOwner,
    };
  }

  /** 申请连麦：先扣费（托管到房主），再由房主决定是否上麦 */
  async apply(roomId: string, userId: string, userName: string) {
    const s = await this.settings();
    if (!s.enabled) throw new BizException(ErrorCode.FORBIDDEN, "该房间未开启连麦");

    const room = await getRoom(roomId);
    if (!room) throw new BizException(ErrorCode.NOT_FOUND, "房间不存在");
    // 引流观看房全局封锁：仅可观看，连麦申请 403
    if (isRedirectRoom(room)) {
      throw new BizException(ErrorCode.FORBIDDEN, "该直播间仅可观看", 403);
    }
    if (room.ownerId === userId) throw new BizException(ErrorCode.FORBIDDEN, "主播不能申请自己的麦位");
    if (room.status !== "active") throw new BizException(ErrorCode.FORBIDDEN, "主播未开播");

    const [exists, elsewhere, activeCount, usedSeats] = await Promise.all([
      findActiveMicOfUser(roomId, userId),
      findActiveMicAnywhere(userId),
      countActiveMic(roomId),
      usedSeatNos(roomId),
    ]);
    if (exists) throw new BizException(ErrorCode.CONFLICT, "你已有待审批或正在连麦的申请");
    if (elsewhere) throw new BizException(ErrorCode.CONFLICT, "你正在其他房间连麦，请先下麦");
    if (activeCount >= s.maxSeats) throw new BizException(ErrorCode.CONFLICT, "麦位已满");

    // 找一个空麦位号（1..maxSeats）
    let seatNo = 1;
    for (let i = 1; i <= s.maxSeats; i += 1) {
      if (!usedSeats.includes(i)) {
        seatNo = i;
        break;
      }
    }

    const release = await acquireLock(`balance:${userId}`, 15000);
    if (!release) throw new BizException(ErrorCode.INTERNAL, "系统繁忙，请重试");
    const id = genId("mic_");
    // 充值等级福利：有当月免费连麦次数则优先扣免费（不扣币、房主无收入）
    let usedFree = false;
    // escrowed = 「钱已冻结、但还没有申请记录对它负责」；建单成功后由记录的生命周期负责资金
    let escrowed = false;
    try {
      if (s.price > 0) {
        const { consumeFreeMic } = await import("../common/level-store");
        usedFree = await consumeFreeMic(userId).catch(() => false);
      }
      const paid = !usedFree && s.price > 0;

      let app: MicApplication;
      try {
        if (paid) {
          // 资金托管：先冻结、后建单。余额校验与冻结在同一条事务里，
          // 不存在「查完余额又被花掉」的窗口；钱始终在申请人自己账上，拒绝 / 取消时原路解冻。
          await escrowCoins(userId, s.price, "mic_pay", id);
          escrowed = true;
        }
        app = await createMicApplication({
          id,
          roomId,
          userId,
          userName,
          seatNo,
          priceCoins: paid ? s.price : 0,
          freeMic: usedFree ? 1 : 0,
          escrowed: paid,
          ownerId: room.ownerId,
        });
        escrowed = false;
      } catch (e) {
        // 冻结成功但建单失败：立刻把刚冻结的钱解冻回去，不能让用户的钱悬空
        if (escrowed) {
          await releaseEscrow(userId, s.price, "mic_refund", id).catch(() => undefined);
        }
        // 建申请失败：若已扣免费次数则补偿归还，避免白扣
        if (usedFree && s.price > 0) {
          try {
            const { exec } = await import("../common/mysql");
            await exec(
              "UPDATE recharge_level_status SET free_mic_left = free_mic_left + 1, updated_at = ? WHERE user_id = ? AND free_mic_left < free_mic_total",
              [Date.now(), userId],
            );
          } catch {
            /* 补偿失败不阻断：免费额度按月重置，可接受 */
          }
        }
        if ((e as Error & { code?: string }).code === "INSUFFICIENT_BALANCE") {
          throw new BizException(ErrorCode.INSUFFICIENT_BALANCE, `连麦需要 ${s.price} 币，当前余额不足`);
        }
        if (e instanceof BizException) throw e;
        throw new BizException(ErrorCode.INTERNAL, "扣费失败，请稍后重试");
      }

      this.broadcast(app);
      return { application: this.toMessage(app), priceCoins: usedFree ? 0 : s.price, seatNo, usedFree };
    } finally {
      release();
    }
  }

  /**
   * 未履约（拒绝 / 取消 / 超时）：把申请的钱退回申请人。
   * - 走托管的申请：钱冻结在申请人自己账上，直接解冻（不依赖主播余额，不可能因主播花掉而失败）；
   * - 升级前创建的存量申请：钱当初已直接转给房主，沿用「房主 → 申请人」反向转账。
   * 资金操作失败时抛业务错误，调用方不落状态（保持 pending 可重试）——不再静默吞掉退款失败。
   */
  private async releaseOrRefund(app: MicApplication, fallbackOwnerId?: string): Promise<void> {
    if (app.priceCoins <= 0 || app.freeMic) return;
    try {
      if (app.escrowed) {
        await releaseEscrow(app.userId, app.priceCoins, "mic_refund", app.id);
        return;
      }
      const ownerId = fallbackOwnerId ?? app.ownerId ?? (await getRoom(app.roomId).catch(() => null))?.ownerId;
      if (!ownerId) throw new Error(`[mic:${app.id}] 退款失败：无法解析收款方`);
      await transferCoins(ownerId, app.userId, app.priceCoins, "mic_refund", "mic_refund", app.id);
    } catch {
      throw new BizException(
        ErrorCode.INTERNAL,
        "退款失败：系统繁忙或资金状态异常，申请已保留，请稍后重试或联系客服",
        500,
      );
    }
  }

  /** 履约完成（上过麦后下麦 / 房间停播）：把托管的费用结算给房主。存量未托管的申请钱已在房主账上。 */
  private async settleToOwner(app: MicApplication): Promise<void> {
    if (app.priceCoins <= 0 || app.freeMic || !app.escrowed) return;
    const ownerId = app.ownerId ?? (await getRoom(app.roomId).catch(() => null))?.ownerId;
    if (!ownerId) {
      throw new BizException(ErrorCode.INTERNAL, "结算失败：无法解析主播账号，请稍后重试", 500);
    }
    try {
      await settleEscrow(app.userId, ownerId, app.priceCoins, "mic_income", app.id);
    } catch {
      throw new BizException(ErrorCode.INTERNAL, "结算失败：系统繁忙，请稍后重试", 500);
    }
  }

  /** 房主同意上麦 */
  async approve(applicationId: string, actorId: string) {
    const app = await this.requireApplication(applicationId);
    const room = await this.requireRoom(app.roomId);
    await this.assertOwnerOrAdmin(room.ownerId, actorId);
    if (app.status !== "pending") {
      throw new BizException(ErrorCode.CONFLICT, "该申请已处理");
    }
    const s = await this.settings();
    const activeCount = await countActiveMic(app.roomId);
    if (activeCount >= s.maxSeats) throw new BizException(ErrorCode.CONFLICT, "麦位已满");

    await setMicStatus(app.id, "active");
    const updated = { ...app, status: "active" as const, approvedAt: Date.now() };
    this.broadcast(updated);
    return { application: this.toMessage(updated) };
  }

  /** 房主拒绝：全额退回申请人（先退钱、后落状态；退钱失败则保持 pending 可重试） */
  async reject(applicationId: string, actorId: string) {
    const app = await this.requireApplication(applicationId);
    const room = await this.requireRoom(app.roomId);
    await this.assertOwnerOrAdmin(room.ownerId, actorId);
    if (app.status !== "pending") throw new BizException(ErrorCode.CONFLICT, "该申请已处理");

    await this.releaseOrRefund(app, room.ownerId);
    await setMicStatus(app.id, "rejected");

    const updated = { ...app, status: "rejected" as const };
    this.broadcast(updated);
    return { application: this.toMessage(updated), refunded: app.priceCoins > 0 && !app.freeMic };
  }

  /**
   * 下麦（本人在麦/排队时主动退出，或房主踢下麦）。
   * - 待审批时取消 → 视为拒绝，钱原路退回；
   * - 已上麦 → 通话已履约，把托管的费用结算给房主后下麦（费用不退）。
   */
  async end(applicationId: string, actorId: string) {
    const app = await this.requireApplication(applicationId);
    const room = await this.requireRoom(app.roomId);
    const isOwner = await this.isOwnerOrAdmin(room.ownerId, actorId);
    if (app.userId !== actorId && !isOwner) {
      throw new BizException(ErrorCode.FORBIDDEN, "无权结束该连麦");
    }
    if (app.status === "ended" || app.status === "rejected") {
      throw new BizException(ErrorCode.CONFLICT, "该连麦已结束");
    }

    if (app.status === "pending") {
      return this.reject(app.id, room.ownerId === actorId ? actorId : room.ownerId);
    }

    await this.settleToOwner(app);
    await setMicStatus(app.id, "ended", { endedBy: actorId });
    const updated = { ...app, status: "ended" as const, endedAt: Date.now(), endedBy: actorId };
    this.broadcast(updated);
    return { application: this.toMessage(updated) };
  }

  /**
   * 定时清理（30s 周期）——不让托管的钱无限期挂着：
   * 1) pending 超 15 分钟未审批 → 自动取消并退钱（旧逻辑会一直挂着等房主处理）；
   * 2) active 但房间已停播 / 被封禁 / 被删除 → 结算给房主并下麦
   *    （旧逻辑里主播下播后麦位会一直被占着，钱也永远停在申请人账上没结算）。
   * 单条失败不影响其余；资金操作失败的记录保持原状态，下一轮重试。
   */
  async sweepStale(now = Date.now()): Promise<void> {
    const open = await listOpenMicApplications();
    for (const app of open) {
      try {
        if (app.status === "pending" && now - app.createdAt > PENDING_TTL_MS) {
          const release = await acquireLock(`mic:${app.id}`, 15_000);
          if (!release) continue;
          try {
            const fresh = await getMicApplication(app.id);
            if (!fresh || fresh.status !== "pending" || now - fresh.createdAt <= PENDING_TTL_MS) continue;
            const room = await getRoom(fresh.roomId).catch(() => null);
            await this.releaseOrRefund(fresh, room?.ownerId);
            await setMicStatus(fresh.id, "rejected", { endedBy: "system:pending_timeout" });
            this.broadcast({ ...fresh, status: "rejected" });
            this.logger.log(`[mic:${fresh.id}] 待审批超 15 分钟未处理，自动取消并退回费用`);
          } finally {
            await release();
          }
        } else if (app.status === "active") {
          const room = await getRoom(app.roomId).catch(() => null);
          const roomLive = !!room && room.status === "active" && !room.banned;
          if (roomLive) continue;
          const release = await acquireLock(`mic:${app.id}`, 15_000);
          if (!release) continue;
          try {
            const fresh = await getMicApplication(app.id);
            if (!fresh || fresh.status !== "active") continue;
            const latest = await getRoom(fresh.roomId).catch(() => null);
            if (latest && latest.status === "active" && !latest.banned) continue;
            await this.settleToOwner(fresh);
            await setMicStatus(fresh.id, "ended", { endedBy: "system:room_offline" });
            this.broadcast({ ...fresh, status: "ended" });
            this.logger.log(`[mic:${fresh.id}] 房间已停播，自动下麦并把费用结算给房主`);
          } finally {
            await release();
          }
        }
      } catch (e) {
        this.logger.warn(`[mic:${app.id}] 清理失败: ${e instanceof Error ? e.message : String(e)}`);
      }
    }
  }

  onModuleInit(): void {
    this.sweepTimer = setInterval(() => {
      void this.sweepStale().catch((e) =>
        this.logger.warn(`连麦清理失败: ${e instanceof Error ? e.message : String(e)}`),
      );
    }, 30_000);
    this.sweepTimer.unref?.();
  }

  onModuleDestroy(): void {
    if (this.sweepTimer) clearInterval(this.sweepTimer);
  }

  /** 房主视角：正在排队/在麦上的全部记录 */
  async ownerList(roomId: string, actorId: string) {
    const room = await this.requireRoom(roomId);
    await this.assertOwnerOrAdmin(room.ownerId, actorId);
    const [apps, s] = await Promise.all([listRoomMic(roomId), this.settings()]);
    const webrtcEnabled = await isWebrtcPlaybackEnabled();
    return {
      priceCoins: s.price,
      maxSeats: s.maxSeats,
      seats: apps.map((a) => withMicStreamUrls(this.toMessage(a), webrtcEnabled)),
    };
  }

  /**
   * 推流端点：查调用者在任何房间的 active 连麦，返回推流地址。
   * 连麦者上麦后用 streamKey 往 MediaMTX 推流（浏览器 WHIP / OBS RTMP 均可），
   * 观众通过 /api/mic/list 里对应麦位的 playbackUrl/whepUrl 观看。
   */
  async publishInfo(userId: string) {
    const app = await findActiveMicOfUserAnywhere(userId);
    if (!app || app.status !== "active") {
      throw new BizException(ErrorCode.NOT_FOUND, "当前没有在麦上");
    }
    const streamKey = micStreamKey(app.id);
    return {
      applicationId: app.id,
      roomId: app.roomId,
      seatNo: app.seatNo,
      streamKey,
      // 推流地址带申请人的推流令牌：麦位路径名对全房间观众是公开的（就在麦位播放地址里），
      // 没有令牌谁都能往这个麦位推自己的画面
      whipUrl: withPublishToken(buildMicWhipUrl(streamKey), micPublishToken(app.id)),
      whepUrl: buildMicWhepUrl(streamKey),
      playbackUrl: buildMicPlaybackUrl(streamKey),
    };
  }

  private async requireApplication(id: string): Promise<MicApplication> {
    const app = await getMicApplication(id);
    if (!app) throw new BizException(ErrorCode.NOT_FOUND, "连麦申请不存在");
    return app;
  }

  private async requireRoom(roomId: string) {
    const room = await getRoom(roomId);
    if (!room) throw new BizException(ErrorCode.NOT_FOUND, "房间不存在");
    return room;
  }

  private async isOwnerOrAdmin(ownerId: string, actorId: string): Promise<boolean> {
    if (ownerId === actorId) return true;
    const { isAdminUser } = await import("../common/admin");
    return isAdminUser(actorId);
  }

  private async assertOwnerOrAdmin(ownerId: string, actorId: string): Promise<void> {
    if (!(await this.isOwnerOrAdmin(ownerId, actorId))) {
      throw new BizException(ErrorCode.FORBIDDEN, "只有房主可以操作");
    }
  }
}
