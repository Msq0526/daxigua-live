import { Injectable } from "@nestjs/common";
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
  listRoomMic,
  setMicStatus,
  usedSeatNos,
  type MicApplication,
} from "../common/mic-store";
import { isRedirectRoom } from "../common/redirect-guard";
import { getRoom } from "../common/room-store";
import { getBalance, transferCoins } from "../common/wallet-store";
import { SystemService } from "../system/system.service";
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

@Injectable()
export class MicService {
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
    return {
      enabled: s.enabled,
      priceCoins: s.price,
      maxSeats: s.maxSeats,
      activeSeats: active.map((a) => withMicStreamUrls(this.toMessage(a))),
      // 排队名单只给房主看，避免暴露谁在申请
      pendingCount: isOwner ? pending.length : undefined,
      pending: isOwner ? pending.map((a) => this.toMessage(a)) : undefined,
      myApplication: viewerId
        ? apps
            .filter((a) => a.userId === viewerId)
            .map((a) => this.toMessage(a))
            .map(withMicStreamUrls)[0]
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
    try {
      // 充值等级福利：有当月免费连麦次数则优先扣免费（不扣币、房主无收入）
      let usedFree = false;
      if (s.price > 0) {
        const { consumeFreeMic } = await import("../common/level-store");
        usedFree = await consumeFreeMic(userId).catch(() => false);
      }

      if (!usedFree && s.price > 0) {
        const balance = await getBalance(userId);
        if (balance.coins < s.price) {
          throw new BizException(
            ErrorCode.INSUFFICIENT_BALANCE,
            `连麦需要 ${s.price} 币，当前余额 ${balance.coins} 币`,
          );
        }
      }

      const id = genId("mic_");
      let app: MicApplication;
      try {
        app = await createMicApplication({
          id,
          roomId,
          userId,
          userName,
          seatNo,
          priceCoins: usedFree ? 0 : s.price,
          freeMic: usedFree ? 1 : 0,
        });
      } catch (e) {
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
        throw e;
      }

      if (!usedFree && s.price > 0) {
        // 扣款入房主账，凭证写 mic_pay/mic_income，退款时反向
        try {
          await transferCoins(userId, room.ownerId, s.price, "mic_pay", "mic_income", id);
        } catch (e) {
          // 扣费失败要把申请记录回滚成 rejected，避免留下空申请
          await setMicStatus(id, "rejected").catch(() => undefined);
          const code = (e as Error & { code?: string }).code;
          if (code === "INSUFFICIENT_BALANCE") {
            throw new BizException(ErrorCode.INSUFFICIENT_BALANCE, "余额不足，无法连麦");
          }
          throw new BizException(ErrorCode.INTERNAL, "扣费失败，请稍后重试");
        }
      }

      this.broadcast(app);
      return { application: this.toMessage(app), priceCoins: usedFree ? 0 : s.price, seatNo, usedFree };
    } finally {
      release();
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

  /** 房主拒绝：全额退回连麦费 */
  async reject(applicationId: string, actorId: string) {
    const app = await this.requireApplication(applicationId);
    const room = await this.requireRoom(app.roomId);
    await this.assertOwnerOrAdmin(room.ownerId, actorId);
    if (app.status !== "pending") throw new BizException(ErrorCode.CONFLICT, "该申请已处理");

    await setMicStatus(app.id, "rejected");
    if (app.priceCoins > 0) {
      // 退款失败不回滚状态：钱在房主账上可人工补，状态必须一致
      await transferCoins(
        room.ownerId,
        app.userId,
        app.priceCoins,
        "mic_refund",
        "mic_refund",
        app.id,
      ).catch(() => undefined);
    }
    const updated = { ...app, status: "rejected" as const };
    this.broadcast(updated);
    return { application: this.toMessage(updated), refunded: app.priceCoins > 0 };
  }

  /** 下麦（本人在麦/排队时主动退出，或房主踢下麦）；不退款 */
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

    // 待审批状态下自己取消 → 视为拒绝并退款；已上麦则由发起方/房主结束，费用不退
    if (app.status === "pending") {
      return this.reject(app.id, room.ownerId === actorId ? actorId : room.ownerId);
    }

    await setMicStatus(app.id, "ended", { endedBy: actorId });
    const updated = { ...app, status: "ended" as const, endedAt: Date.now(), endedBy: actorId };
    this.broadcast(updated);
    return { application: this.toMessage(updated) };
  }

  /** 房主视角：正在排队/在麦上的全部记录 */
  async ownerList(roomId: string, actorId: string) {
    const room = await this.requireRoom(roomId);
    await this.assertOwnerOrAdmin(room.ownerId, actorId);
    const [apps, s] = await Promise.all([listRoomMic(roomId), this.settings()]);
    return {
      priceCoins: s.price,
      maxSeats: s.maxSeats,
      seats: apps.map((a) => withMicStreamUrls(this.toMessage(a))),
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
      whipUrl: buildMicWhipUrl(streamKey),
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
    const { resolveAdmin } = await import("../common/admin");
    const admin = await resolveAdmin(actorId).catch(() => null);
    return Boolean(admin);
  }

  private async assertOwnerOrAdmin(ownerId: string, actorId: string): Promise<void> {
    if (!(await this.isOwnerOrAdmin(ownerId, actorId))) {
      throw new BizException(ErrorCode.FORBIDDEN, "只有房主可以操作");
    }
  }
}
