import { Injectable } from "@nestjs/common";
import { ErrorCode, Keys, type Lottery } from "@starlive/shared";
import { genId } from "../common/audit";
import { BizException } from "../common/errors";
import { EVT, publishEvent } from "../common/event-bus";
import { acquireLock } from "../common/lock";
import { redis, redisPipeline } from "../common/redis";
import { getRoom } from "../common/room-store";
import { exec, q1 } from "../common/mysql";
import { getMicSettings } from "../mic/mic.settings";

function shuffle<T>(arr: T[]): T[] {
  const a = [...arr];
  for (let i = a.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [a[i], a[j]] = [a[j], a[i]];
  }
  return a;
}

/** 抽奖奖品类型：mic = 免费连麦 1 次（后续新增奖品在此扩枚举） */
export type LotteryPrize = "mic";

/** 房主每日免费发起抽奖次数（超出按连麦单价扣费） */
const FREE_DAILY_CREATES = 3;

/** 当日 0 点时间戳（房主免费次数按自然日重置） */
function dayStart(now = Date.now()): number {
  const d = new Date(now);
  d.setHours(0, 0, 0, 0);
  return d.getTime();
}

/** 房主今日已发起抽奖次数（含免费+付费） */
async function countTodayCreates(ownerId: string): Promise<number> {
  const raw = await redis().get(Keys.lotteryDailyCount(ownerId, dayStart()));
  return Number(raw ?? 0);
}

@Injectable()
export class LotteryService {
  async create(input: {
    roomId: string;
    ownerId: string;
    title: string;
    winnerCount: number;
    durationSec: number;
    prize?: LotteryPrize;
  }) {
    const room = await getRoom(input.roomId);
    if (!room) throw new BizException(ErrorCode.NOT_FOUND, "房间不存在");
    if (room.ownerId !== input.ownerId) {
      throw new BizException(ErrorCode.FORBIDDEN, "仅房主可发起抽奖", 403);
    }
    const winnerCount = Math.floor(input.winnerCount);
    if (winnerCount < 1 || winnerCount > 100) {
      throw new BizException(ErrorCode.INVALID_AMOUNT, "中奖人数 1-100");
    }
    const durationSec = Math.floor(input.durationSec);
    if (durationSec < 10 || durationSec > 3600) {
      throw new BizException(ErrorCode.INVALID_AMOUNT, "倒计时 10 秒 - 1 小时");
    }
    const prize: LotteryPrize = input.prize ?? "mic";

    // 房主每日前 3 次发起免费；第 4 次起按连麦单价扣房主费用（无余额则拒绝）
    const daily = await countTodayCreates(input.ownerId);
    const free = daily < FREE_DAILY_CREATES;
    const micPrice = (await getMicSettings()).price;
    let charged = 0;
    if (!free) {
      if (micPrice <= 0) throw new BizException(ErrorCode.FORBIDDEN, "连麦抽奖未开启", 403);
      const { getBalance } = await import("../common/wallet-store");
      const bal = await getBalance(input.ownerId);
      if (bal.coins < micPrice) {
        throw new BizException(ErrorCode.INSUFFICIENT_BALANCE, `发起抽奖需 ${micPrice} 币（今日免费次数已用完），当前余额 ${bal.coins} 币`);
      }
      charged = micPrice;
    }

    const id = genId("lt_");
    const now = Date.now();
    const lottery: Lottery = {
      id,
      roomId: input.roomId,
      ownerId: input.ownerId,
      title: input.title || "幸运抽奖",
      winnerCount,
      startedAt: now,
      endsAt: now + durationSec * 1000,
      drawn: false,
    };
    await redisPipeline((p) => {
      p.hset(Keys.lottery(id), {
        ...lottery,
        prize,
        winnerCount: String(winnerCount),
        startedAt: String(now),
        endsAt: String(lottery.endsAt),
        drawn: "false",
      });
      p.set(Keys.roomActiveLottery(input.roomId), id);
      // 每日计数：原子自增 + 隔天过期（24h 后自然失效，避免跨日残留）
      const dailyKey = Keys.lotteryDailyCount(input.ownerId, dayStart(now));
      p.incr(dailyKey);
      p.expire(dailyKey, 86_400);
    });

    // 付费发起：扣房主费用（第 4 次起），无收入（平台运营抽奖成本）
    if (charged > 0) {
      const { PLATFORM_USER_ID, transferCoins } = await import("../common/wallet-store");
      // 扣费到平台账户（owner 自掏腰包，不走房主收入）
      await transferCoins(input.ownerId, PLATFORM_USER_ID, charged, "lottery_fee", "lottery_income", id);
    }

    publishEvent(EVT.LOTTERY_STARTED, { id, roomId: input.roomId, title: lottery.title, winnerCount, prize, free, ts: now });
    return { id, endsAt: lottery.endsAt, prize, free, charged };
  }

  async join(lotteryId: string, userId: string) {
    const raw = await redis().hgetall(Keys.lottery(lotteryId));
    if (!raw || !raw.id) throw new BizException(ErrorCode.NOT_FOUND, "抽奖不存在");
    if (raw.drawn === "true") throw new BizException(ErrorCode.LOTTERY_NOT_ACTIVE, "抽奖已结束");
    if (Number(raw.endsAt) < Date.now()) throw new BizException(ErrorCode.LOTTERY_NOT_ACTIVE, "抽奖已结束");

    const added = await redis().sadd(Keys.lotteryParticipants(lotteryId), userId);
    if (added === 0) throw new BizException(ErrorCode.ALREADY_JOINED, "你已参与该抽奖");

    publishEvent(EVT.LOTTERY_JOINED, {
      id: lotteryId,
      roomId: raw.roomId,
      title: raw.title,
      winnerCount: Number(raw.winnerCount),
      ts: Date.now(),
    });
    return { ok: true };
  }

  async draw(lotteryId: string, ownerId: string) {
    const release = await acquireLock(`lottery:${lotteryId}`, 15000);
    if (!release) throw new BizException(ErrorCode.INTERNAL, "系统繁忙");
    try {
      const raw = await redis().hgetall(Keys.lottery(lotteryId));
      if (!raw || !raw.id) throw new BizException(ErrorCode.NOT_FOUND, "抽奖不存在");
      if (raw.ownerId !== ownerId) throw new BizException(ErrorCode.FORBIDDEN, "仅房主可开奖", 403);
      if (raw.drawn === "true") throw new BizException(ErrorCode.LOTTERY_NOT_ACTIVE, "已开奖");

      const participants = await redis().smembers(Keys.lotteryParticipants(lotteryId));
      const winnerCount = Math.min(Number(raw.winnerCount), participants.length);
      const winners = shuffle(participants).slice(0, winnerCount);
      const prize: LotteryPrize = (raw.prize as LotteryPrize) || "mic";

      // 中奖者解析为用户名，弹窗/面板直接可读（一次流水线批量取）
      const { getUsersByIds } = await import("../common/user-store");
      const winnerUsers = await getUsersByIds(winners);
      const winnerNames = winners.map((id) => {
        const u = winnerUsers.get(id);
        return u?.name ?? u?.username ?? id;
      });

      // 奖品发放：免费连麦 1 次 → 给中奖者充值等级表加免费次数（复用等级福利存储）
      if (prize === "mic") {
        const { grantFreeMic } = await import("../common/level-store");
        for (const w of winners) {
          await grantFreeMic(w).catch(() => undefined);
        }
      }

      await redisPipeline((p) => {
        p.hset(Keys.lottery(lotteryId), {
          drawn: "true",
          prize,
          winners: JSON.stringify(winners),
          winnerNames: JSON.stringify(winnerNames),
        });
        p.del(Keys.roomActiveLottery(raw.roomId));
        p.lpush(Keys.roomLotteries(raw.roomId), lotteryId);
      });

      publishEvent(EVT.LOTTERY_DRAWN, {
        id: lotteryId,
        roomId: raw.roomId,
        winners,
        winnerNames,
        prize,
        participants: participants.length,
        ts: Date.now(),
      });
      return { winners, winnerNames, prize };
    } finally {
      await release();
    }
  }

  async get(roomId: string) {
    const id = await redis().get(Keys.roomActiveLottery(roomId));
    if (!id) return null;
    const raw = await redis().hgetall(Keys.lottery(id));
    if (!raw || !raw.id) return null;
    const participants = await redis().scard(Keys.lotteryParticipants(id));
    return {
      id: raw.id,
      roomId: raw.roomId,
      ownerId: raw.ownerId,
      title: raw.title,
      winnerCount: Number(raw.winnerCount),
      startedAt: Number(raw.startedAt),
      endsAt: Number(raw.endsAt),
      drawn: raw.drawn === "true",
      participants,
    };
  }

  /** 历史抽奖列表；viewerId 是房主时才附带中奖者的用户 ID，其他人只看到昵称 */
  async history(roomId: string, viewerId?: string) {
    const room = await getRoom(roomId).catch(() => null);
    const isOwner = !!viewerId && room?.ownerId === viewerId;
    const ids = await redis().lrange(Keys.roomLotteries(roomId), 0, 19);
    if (ids.length === 0) return [];
    const rows = await redisPipeline<Record<string, string>>((p) => {
      for (const id of ids) p.hgetall(Keys.lottery(id));
    });
    return rows
      .filter((r) => r && r.id)
      .map((r) => ({
        id: r.id,
        title: r.title,
        winnerCount: Number(r.winnerCount),
        winnerNames: r.winnerNames ? (JSON.parse(r.winnerNames) as string[]) : [],
        ...(isOwner ? { winners: r.winners ? (JSON.parse(r.winners) as string[]) : [] } : {}),
        endsAt: Number(r.endsAt),
      }));
  }

  /** 房主抽奖状态：今日已发起次数/免费额度/扣费单价（前端提示用） */
  async status(roomId: string, ownerId: string) {
    const room = await getRoom(roomId);
    if (!room || room.ownerId !== ownerId) return null;
    const used = await countTodayCreates(ownerId);
    const price = (await getMicSettings()).price;
    const freeLeft = Math.max(0, FREE_DAILY_CREATES - used);
    return { freeLeft, used, dailyFree: FREE_DAILY_CREATES, price, nextCost: used < FREE_DAILY_CREATES ? 0 : price };
  }
}
