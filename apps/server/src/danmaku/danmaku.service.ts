import { Injectable } from "@nestjs/common";
import { randomInt } from "crypto";
import { ErrorCode, Keys, maskSensitive, type DanmakuMessage } from "@starlive/shared";
import { cached } from "../common/cache";
import { BizException } from "../common/errors";
import { EVT, publishEvent } from "../common/event-bus";
import { pushModerationLog, setRoomMute } from "../common/room-mute";
import { redis, redisPipeline } from "../common/redis";
import { isRedirectRoom } from "../common/redirect-guard";
import { getRoom } from "../common/room-store";
import { runtimeConfig } from "../common/runtime-config";
import { getUserById } from "../common/user-store";

const MAX_LEN = 30;
const RATE_WINDOW_SEC = 5;
const RATE_MAX = 8;
const WINDOW_MS = 10 * 60 * 1000;
const MAX_KEEP = 150;

/**
 * 刷屏 / 违禁自动禁言（用户拍板，只在能发弹幕的直播间生效）：
 *   10 分钟内发言超过 60 条，或 1 分钟内超过 25 条，或 10 分钟内命中违禁词 5 次 → 本房间禁言；
 * 第一次 10 分钟，再犯翻倍（最长 12 小时）；24 小时内没再犯就从头算。
 */
export const SPAM_LIMITS = { per10m: 60, per1m: 25, hits10m: 5 } as const;
const AUTO_MUTE_BASE_SEC = 600;
const AUTO_MUTE_MAX_SEC = 12 * 3600;
const STRIKE_TTL_SEC = 24 * 3600;

/** 三个计数一次往返：10 分钟条数、1 分钟条数、10 分钟命中违禁词次数（最后那个只在 ARGV 是 1 时才加） */
const SPAM_SCRIPT =
  "local a = redis.call('INCR', KEYS[1]) if a == 1 then redis.call('EXPIRE', KEYS[1], 600) end " +
  "local b = redis.call('INCR', KEYS[2]) if b == 1 then redis.call('EXPIRE', KEYS[2], 60) end " +
  "local h = tonumber(redis.call('GET', KEYS[3]) or '0') " +
  "if ARGV[1] == '1' then h = redis.call('INCR', KEYS[3]) if h == 1 then redis.call('EXPIRE', KEYS[3], 600) end end " +
  "return {a, b, h}";

const COLORS = ["#ff6b6b", "#ffa94d", "#ffd43b", "#69db7c", "#4dabf7", "#9775fa", "#f783ac", "#38d9a9"];

function pickColor(seed: string): string {
  let h = 0;
  for (let i = 0; i < seed.length; i++) h = (h * 31 + seed.charCodeAt(i)) >>> 0;
  return COLORS[h % COLORS.length];
}

/** 自动禁言时长（秒）：第 1 次 10 分钟，之后每次翻倍，最长 12 小时 */
export function autoMuteDurationSec(strikes: number): number {
  const n = Math.max(1, Math.trunc(strikes) || 1);
  return Math.min(AUTO_MUTE_MAX_SEC, AUTO_MUTE_BASE_SEC * 2 ** (n - 1));
}

/** 发言次数有没有踩到刷屏线；踩到了返回原因 */
export function spamReason(
  counts: { per10m: number; per1m: number; hits10m: number },
  limits = SPAM_LIMITS,
): string | null {
  if (counts.per10m > limits.per10m) return `10 分钟内发言超过 ${limits.per10m} 条`;
  if (counts.per1m > limits.per1m) return `1 分钟内发言超过 ${limits.per1m} 条`;
  if (counts.hits10m >= limits.hits10m) return `10 分钟内 ${limits.hits10m} 次发送违禁内容`;
  return null;
}

@Injectable()
export class DanmakuService {
  /** 上一条弹幕的时间戳：同一毫秒内连发多条时用它 +1，保证 zset 分数严格递增 */
  private lastMsgTs = 0;

  /** 单调递增的消息时间戳：分数相同的话 zset 会退化成按 JSON 字符串排序，recent() 的顺序就乱了 */
  private nextMsgTs(): number {
    const now = Date.now();
    this.lastMsgTs = now > this.lastMsgTs ? now : this.lastMsgTs + 1;
    return this.lastMsgTs;
  }

  async send(input: {
    roomId: string;
    content: string;
    userId?: string;
    guestId?: string;
    name: string;
    avatar?: string;
  }) {
    const content = (input.content ?? "").trim();
    if (!content) throw new BizException(ErrorCode.INVALID_AMOUNT, "弹幕不能为空");
    if (content.length > MAX_LEN) {
      throw new BizException(ErrorCode.INVALID_AMOUNT, `弹幕最长 ${MAX_LEN} 字符`);
    }

    const identity = input.userId ?? input.guestId ?? "anon";

    // 全部前置校验并发执行（autoPipelining 合并为一次往返；原为 6+ 次串行）
    // global_mute 复用 runtimeConfig 的 10s 进程内缓存（后台保存配置时即时失效），
    // 免去每条弹幕一次 hget
    const [room, globalMute, user, roomMuted, rateOk, words] = await Promise.all([
      getRoom(input.roomId),
      runtimeConfig("global_mute"),
      input.userId ? getUserById(input.userId) : Promise.resolve(null),
      redis().exists(Keys.roomMuted(input.roomId, identity)),
      this.checkRate(identity),
      cached("sensitive_words", 60_000, () => redis().smembers(Keys.adminSensitiveWords)),
    ]);

    if (!room) throw new BizException(ErrorCode.NOT_FOUND, "房间不存在");
    if (room.banned) throw new BizException(ErrorCode.ROOM_BANNED, "房间已被封禁", 403);
    // 引流观看房全局封锁：仅可观看，弹幕直接拒绝（前端输入框也隐藏，这里是服务端强制）
    if (isRedirectRoom(room)) {
      throw new BizException(ErrorCode.FORBIDDEN, "该直播间仅可观看", 403);
    }
    if (globalMute === "true") throw new BizException(ErrorCode.MUTED, "全站禁言中");
    if (user?.banned === "true") throw new BizException(ErrorCode.BANNED, "账号已被封禁", 403);
    if (user?.muted === "true") throw new BizException(ErrorCode.MUTED, "你已被禁言");
    if (roomMuted) throw new BizException(ErrorCode.ROOM_MUTED, await this.mutedMessage(input.roomId, identity));
    if (!rateOk) throw new BizException(ErrorCode.RATE_LIMITED, "发送太频繁，请稍后再试");

    // 敏感词：命中的部分换成 ***，消息照发（不再整条拒绝）
    const masked = maskSensitive(content, words);
    const counts = await this.countSpam(input.roomId, identity, masked.hits > 0);
    const reason = spamReason(counts);
    if (reason) {
      const durationSec = await this.autoMute(input, identity, user ? user.name || user.username : input.name, reason);
      throw new BizException(ErrorCode.ROOM_MUTED, `${reason}，已被禁言 ${Math.round(durationSec / 60)} 分钟`);
    }

    const ts = this.nextMsgTs();
    const msg: DanmakuMessage = {
      id: `d_${Date.now().toString(36)}${randomInt(0, 1e6).toString(36)}`,
      roomId: input.roomId,
      userId: input.userId,
      guestId: input.guestId,
      // 已登录用户的昵称/头像以库为准：取客户端自报值的话，任何人都能冒充主播 /「官方」发言
      name: user ? user.name || user.username : input.name || "游客",
      avatar: user ? user.avatarUrl : input.avatar,
      color: pickColor(identity),
      content: masked.text,
      ts,
    };

    // 写入 + 截断 + 更新时间戳合并为一次 pipeline 往返
    // （zremrangebyrank 负 rank 无条件保留最新 MAX_KEEP 条，无需先 zcard）
    await redisPipeline((p) => {
      p.zadd(Keys.danmakuZset(input.roomId), msg.ts, JSON.stringify(msg));
      p.zremrangebyrank(Keys.danmakuZset(input.roomId), 0, -(MAX_KEEP + 1));
      p.set(Keys.danmakuLastUpdate(input.roomId), String(msg.ts));
    });

    publishEvent(EVT.DANMAKU, msg);
    return msg;
  }

  /** 被房间禁言时给出还剩多久（定时禁言）；永久 / 本场的只说被禁言了 */
  private async mutedMessage(roomId: string, identity: string): Promise<string> {
    const left = await redis().ttl(Keys.roomMuted(roomId, identity)).catch(() => -2);
    if (left > 0) {
      const min = Math.max(1, Math.ceil(left / 60));
      const h = Math.floor(min / 60);
      const m = min % 60;
      const leftText = h ? `${h} 小时${m ? ` ${m} 分钟` : ""}` : `${m} 分钟`;
      return `你已被房间禁言，${leftText}后恢复`;
    }
    return "你已被房间禁言";
  }

  private async countSpam(
    roomId: string,
    identity: string,
    hasHit: boolean,
  ): Promise<{ per10m: number; per1m: number; hits10m: number }> {
    const res = (await redis().eval(
      SPAM_SCRIPT,
      3,
      Keys.roomSpam10m(roomId, identity),
      Keys.roomSpam1m(roomId, identity),
      Keys.roomSpamHits(roomId, identity),
      hasHit ? "1" : "0",
    )) as number[];
    const [a, b, h] = Array.isArray(res) ? res : [0, 0, 0];
    return { per10m: Number(a) || 0, per1m: Number(b) || 0, hits10m: Number(h) || 0 };
  }

  /** 自动禁言：写禁言、记治理日志、通知本人；返回禁言了多少秒 */
  private async autoMute(
    input: { roomId: string; userId?: string; guestId?: string },
    identity: string,
    name: string,
    reason: string,
  ): Promise<number> {
    const r = redis();
    const strikeKey = Keys.roomAutoMuteCount(input.roomId, identity);
    const strikes = await r.incr(strikeKey).catch(() => 1);
    if (Number(strikes) === 1) await r.expire(strikeKey, STRIKE_TTL_SEC).catch(() => undefined);
    const durationSec = autoMuteDurationSec(Number(strikes));
    // 重新开始计：禁言结束以后不算旧账
    await Promise.all([
      r.del(Keys.roomSpam10m(input.roomId, identity)).catch(() => undefined),
      r.del(Keys.roomSpam1m(input.roomId, identity)).catch(() => undefined),
      r.del(Keys.roomSpamHits(input.roomId, identity)).catch(() => undefined),
      setRoomMute(input.roomId, identity, durationSec),
      pushModerationLog(input.roomId, "system", "auto_mute", { identity, name, durationSec, reason }),
    ]);
    publishEvent(EVT.MUTE, {
      roomId: input.roomId,
      userId: input.userId,
      guestId: input.guestId,
      durationSec,
      reason,
    });
    return durationSec;
  }

  async list(roomId: string, since?: number): Promise<DanmakuMessage[]> {
    const min = since ? since : Date.now() - WINDOW_MS;
    const members = await redis().zrangebyscore(Keys.danmakuZset(roomId), `(${min}`, "+inf");
    return members
      .map((m) => {
        try {
          return JSON.parse(m) as DanmakuMessage;
        } catch {
          return null;
        }
      })
      .filter((m): m is DanmakuMessage => m !== null);
  }

  async recent(roomId: string, limit = 150): Promise<DanmakuMessage[]> {
    const members = await redis().zrevrange(Keys.danmakuZset(roomId), 0, limit - 1);
    return members
      .map((m) => {
        try {
          return JSON.parse(m) as DanmakuMessage;
        } catch {
          return null;
        }
      })
      .filter((m): m is DanmakuMessage => m !== null)
      .reverse();
  }

  private async checkRate(identity: string): Promise<boolean> {
    const key = `rl:danmaku:${identity}`;
    // incr 与首次 expire 原子执行：避免首条命令后崩溃残留无 TTL 的计数键
    const script =
      "local c = redis.call('incr', KEYS[1]) " +
      "if c == 1 then redis.call('expire', KEYS[1], ARGV[1]) end " +
      "return c";
    const count = (await redis().eval(script, 1, key, String(RATE_WINDOW_SEC))) as number;
    return count <= RATE_MAX;
  }
}
