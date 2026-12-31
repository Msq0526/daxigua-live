import { HttpException, Injectable } from "@nestjs/common";
import { ErrorCode, Keys, type Room, type VipStatus, type WatchHeartbeat } from "@starlive/shared";
import { genId } from "../common/audit";
import { invalidateCache } from "../common/cache";
import { BizException } from "../common/errors";
import { acquireLock } from "../common/lock";
import { q, q1, tx } from "../common/mysql";
import { redis } from "../common/redis";
import { isRedirectRoom } from "../common/redirect-guard";
import { getRoom } from "../common/room-store";
import { userHasVipRole } from "../common/role-store";
import {
  getPlaySession,
  issueRoomPlaySession,
  PLAY_SESSION_TTL_MS,
  renewRoomPlaySession,
  revokePlaySession,
} from "../common/play-session";
import { PLATFORM_USER_ID, getBalance, transferCoins } from "../common/wallet-store";
import { SystemService } from "../system/system.service";

/** 观看心跳周期（秒）：前端每 10 秒调一次，每次 UPSERT 累加 10 */
const HEARTBEAT_SECONDS = 10;
/** 付费房计费周期（秒）：计数累计满 60 结算一次 */
const PAID_BILLING_CYCLE = 60;
/** 付费房计费计数器 Redis key 过期时间（秒） */
const PAID_COUNTER_TTL = 7200;

/** VIP/付费房配置（含默认值兜底） */
export interface VipSettings {
  vipEnabled: boolean;
  vipPriceCoins: number;
  vipDurationHours: number;
  freeTrialSeconds: number;
  /**
   * 试看额度的计算范围：
   * - site（默认）：全站累计——非会员的全部免费试看时间在所有直播间之间共用，
   *   换房间不会重新计时（此前按房间各算各的，换个房间又是满额度，等于没有限制）；
   * - room：每个直播间各自一段试看时间。
   */
  trialScope: "site" | "room";
  paidRoomEnabled: boolean;
  /** 会员档位列表（后台自定义；days=0 表示永久会员） */
  packages: { days: number; coins: number; permanent: boolean }[];
}

/** 永久会员哨兵到期时间：2100-01-01 */
const PERMANENT_EXPIRES_AT = 4102444800000;

/** 档位里的数字：只认数字和非空数字串；null / 空 / 布尔 / 乱码都算没写 */
function numOf(v: unknown): number {
  if (typeof v === "number") return v;
  if (typeof v === "string" && v.trim() !== "") return Number(v);
  return Number.NaN;
}

/**
 * 解析 vip_packages 配置（JSON 数组 [{days,coins}]，days=0 表示永久）。
 * 非法/缺省回退旧单档（vip_duration_hours/24 天 + vip_price_coins）。
 * 写得不对的档位（币数不是正数、天数是负数或空值）直接丢掉——不能把「0 币」凑成 1 币的档位卖出去。
 */
export function parsePackages(raw: string | undefined, fallbackDays: number, fallbackCoins: number) {
  const fallback = [
    { days: Math.max(1, Math.round(fallbackDays / 24)) || 1, coins: fallbackCoins, permanent: false },
  ];
  if (!raw) return fallback;
  try {
    const arr = JSON.parse(raw) as unknown;
    if (!Array.isArray(arr) || arr.length === 0) return fallback;
    const out = arr
      .filter((p): p is { days?: unknown; coins?: unknown } => {
        if (!p || typeof p !== "object") return false;
        const coins = numOf(p.coins);
        const days = numOf(p.days);
        return Number.isFinite(coins) && coins > 0 && Number.isFinite(days) && days >= 0;
      })
      .map((p) => {
        const days = Math.floor(numOf(p.days));
        return { days, coins: Math.floor(numOf(p.coins)), permanent: days === 0 };
      });
    return out.length > 0 ? out : fallback;
  } catch {
    return fallback;
  }
}

/** 计费 402：HTTP {code:402,data:{ok:false,reason}}（全局过滤器对 HttpException 原样透传 body） */
function paymentRequired(reason: "trial_expired" | "insufficient_balance"): never {
  throw new HttpException({ code: 402, data: { ok: false, reason } }, 402);
}

/**
 * 会员(VIP) + 付费直播间：配置解析 / VIP 状态 / 开通 / 观看计费心跳。
 *
 * 试看计时（watch_trials）持久化在 MySQL，UPSERT 原子累计，
 * 重进/重登/Redis 重启都不会重置；试看过期是粘性的，VIP 购买是唯一出路。
 */
@Injectable()
export class VipService {
  constructor(private readonly system: SystemService) {}

  /** 会员/付费房配置（缺省用契约默认值，非法值忽略） */
  async settings(): Promise<VipSettings> {
    const cfg = await this.system.getConfig();
    const price = Number(cfg.vip_price_coins);
    const hours = Number(cfg.vip_duration_hours);
    const trial = Number(cfg.free_trial_seconds);
    const vipPriceCoins = Number.isFinite(price) && price > 0 ? Math.floor(price) : 500;
    const vipDurationHours = Number.isFinite(hours) && hours > 0 ? Math.floor(hours) : 24;
    return {
      vipEnabled: (cfg.vip_enabled ?? "true") !== "false",
      vipPriceCoins,
      vipDurationHours,
      freeTrialSeconds: Number.isFinite(trial) && trial >= 0 ? Math.floor(trial) : 180,
      trialScope: cfg.trial_scope === "room" ? "room" : "site",
      paidRoomEnabled: (cfg.paid_room_enabled ?? "true") !== "false",
      packages: parsePackages(cfg.vip_packages, vipDurationHours, vipPriceCoins),
    };
  }

  /** 会员是否生效中（status 与心跳共用判定）：充值会员或角色带的会员权益 */
  async isVipActive(userId: string): Promise<boolean> {
    const [row, roleVip] = await Promise.all([
      q1<{ n: string | number }>(
        "SELECT COUNT(*) AS n FROM memberships WHERE user_id = ? AND expires_at > ? LIMIT 1",
        [userId, Date.now()],
      ),
      userHasVipRole(userId),
    ]);
    return Number(row?.n ?? 0) > 0 || roleVip;
  }

  /** GET /vip/status */
  async status(userId: string): Promise<VipStatus> {
    const [s, row, roleVip] = await Promise.all([
      this.settings(),
      q1<{ expires_at: string | number }>(
        "SELECT expires_at FROM memberships WHERE user_id = ? AND expires_at > ? ORDER BY expires_at DESC LIMIT 1",
        [userId, Date.now()],
      ),
      userHasVipRole(userId),
    ]);
    const membershipActive = row != null;
    const active = membershipActive || roleVip;
    // 角色带的会员权益长期有效，按永久会员展示；充值会员仍显示自己的到期时间
    const expiresAt = roleVip ? PERMANENT_EXPIRES_AT : membershipActive ? Number(row.expires_at) : 0;
    return {
      active,
      expiresAt,
      priceCoins: s.vipPriceCoins,
      durationHours: s.vipDurationHours,
      enabled: s.vipEnabled,
      freeTrialSeconds: s.freeTrialSeconds,
      permanent: roleVip || (membershipActive && expiresAt >= PERMANENT_EXPIRES_AT),
      packages: s.packages,
    };
  }

  /**
   * POST /vip/purchase：扣费（transferCoins 事务，type=vip_pay）+ 写 memberships。
   * 已有未过期会员：expires_at = 现有到期时间 + duration；否则从现在起算。
   */
  async purchase(
    userId: string,
    packageIndex = 0,
  ): Promise<{ expiresAt: number; priceCoins: number; permanent: boolean; days: number }> {
    const s = await this.settings();
    if (!s.vipEnabled) {
      throw new BizException(ErrorCode.FORBIDDEN, "会员功能未开启", 403);
    }

    // 档位选择（越界回退默认档）
    const pkg = s.packages[packageIndex] ?? s.packages[0];
    if (!pkg) throw new BizException(ErrorCode.INTERNAL, "会员功能暂未开放");

    // 并发防护：双击/双端同时购买会双重扣费——全程持有用户余额锁，
    // 锁内重读余额与已有会员状态（永久守卫在并发下也可靠）。
    // try/finally 保证任何路径（余额不足/守卫拦截/系统错误）都释放锁，
    // 否则一次失败会让该用户的钱包被占住 15 秒（送礼/连麦/私密通话都会「系统繁忙」）。
    const release = await acquireLock(`balance:${userId}`, 15000);
    if (!release) throw new BizException(ErrorCode.INTERNAL, "系统繁忙");
    try {
      return await this.purchaseLocked(userId, pkg);
    } finally {
      await release();
    }
  }

  /** purchase 的锁内主体：余额校验 → 到期计算 → 扣费 → 写 memberships */
  private async purchaseLocked(
    userId: string,
    pkg: { days: number; coins: number; permanent: boolean },
  ): Promise<{ expiresAt: number; priceCoins: number; permanent: boolean; days: number }> {
    const balance = await getBalance(userId);
    if (balance.coins < pkg.coins) {
      throw new BizException(
        ErrorCode.INSUFFICIENT_BALANCE,
        `开通会员需要 ${pkg.coins} 币，当前余额 ${balance.coins} 币`,
      );
    }

    const now = Date.now();
    // 现有未过期会员的到期时间（无则 0）；角色带会员权益 = 已是永久会员
    const [cur, roleVip] = await Promise.all([
      q1<{ expires_at: string | number }>(
        "SELECT expires_at FROM memberships WHERE user_id = ? AND expires_at > ? ORDER BY expires_at DESC LIMIT 1",
        [userId, now],
      ),
      userHasVipRole(userId),
    ]);
    const curExpiresAt = cur ? Number(cur.expires_at) : 0;

    // 资金安全守卫：已是永久会员再购任意档 = 白花钱——直接拒绝。
    // 注意判定的是「当前已是永久」（curExpiresAt），不能拿本次算出的 expiresAt 比，
    // 否则首次购买永久档（expiresAt 恰为哨兵值）会被误拦成「已是永久会员」。
    if (roleVip || curExpiresAt >= PERMANENT_EXPIRES_AT) {
      throw new BizException(ErrorCode.FORBIDDEN, "您已是永久会员，无需重复开通", 403);
    }

    // 会员期起点：续费从现有到期时间顺延；首次购买/永久档从购买时间起算
    const startsAt = curExpiresAt > now ? curExpiresAt : now;
    const expiresAt = pkg.permanent ? PERMANENT_EXPIRES_AT : startsAt + pkg.days * 86400 * 1000;

    try {
      // 双边流水（vip_pay 扣款 + platform 入账）在 transferCoins 事务内完成
      await transferCoins(
        userId,
        PLATFORM_USER_ID,
        pkg.coins,
        "vip_pay",
        "vip_pay",
        `vip:${genId("m_")}`,
      );
      // memberships 行写入；若失败由下层 catch 转业务错误（扣费已入事务流水，靠对账补偿；
      // 实际顺序是先转账后写行，失败概率极低且流水可审计）
      await q(
        `INSERT INTO memberships (id, user_id, source, price_coins, starts_at, expires_at, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
        [genId("m_"), userId, "purchase", pkg.coins, startsAt, expiresAt, Date.now()],
      );
    } catch (e) {
      if (e instanceof BizException) throw e;
      const code = (e as Error & { code?: string }).code;
      if (code === "INSUFFICIENT_BALANCE") {
        throw new BizException(ErrorCode.INSUFFICIENT_BALANCE, "余额不足，无法开通会员");
      }
      throw new BizException(ErrorCode.INTERNAL, "开通失败，请稍后重试");
    }

    return {
      expiresAt,
      priceCoins: pkg.coins,
      permanent: expiresAt >= PERMANENT_EXPIRES_AT,
      days: pkg.days,
    };
  }

  /** 心跳身份判定：房主/admin/场控 → owner（不计费不试看）。room 由调用方查好传入（一次心跳只查一次房间） */
  private async resolveRole(userId: string, room: Room): Promise<"owner" | "viewer"> {
    if (room.ownerId === userId) return "owner";
    const { resolveAdmin } = await import("../common/admin");
    const a = await resolveAdmin(userId);
    if (a.isSuperAdmin || a.permissions.includes("moderation.*") || a.permissions.includes("*")) {
      return "owner";
    }
    const isMod = await redis().sismember(Keys.roomModerators(room.id), userId);
    if (isMod) return "owner";
    return "viewer";
  }

  /**
   * 免费房试看：唯一事实源是 watch_trials（MySQL）。
   * 同一事务内「原子 UPSERT（单语句累计，无两步写法）+ SELECT 读回最新累计值」；
   * 事务内的读能看到本事务 UPSERT 后的值，判定用累计值含本 tick 贡献，并发心跳不双计/丢计。
   * UPSERT 或读回失败 → 事务回滚 → 异常上抛 500，绝不假装 ok 放行。
   *
   * 记账仍按「身份 + 房间」一行一行地累加（保留每个房间的观看数据），
   * 同时读回该身份在全部房间的合计：试看额度按合计判定（全站累计），换房间不会重新计时。
   * 同一身份在两个房间同时开着（两个标签页）时，两个事务各自的合计可能少算对方正在写的这 10 秒，
   * 下一次心跳（10 秒后）读到的合计就补齐了——最多多看一个心跳周期。
   */
  private async bumpTrial(
    userId: string,
    roomId: string,
  ): Promise<{ watchedSeconds: number; totalSeconds: number }> {
    const now = Date.now();
    return tx(async (conn) => {
      await conn.execute(
        `INSERT INTO watch_trials (user_id, room_id, watched_seconds, updated_at)
         VALUES (?, ?, ${HEARTBEAT_SECONDS}, ?)
         ON DUPLICATE KEY UPDATE watched_seconds = watched_seconds + ${HEARTBEAT_SECONDS},
           updated_at = VALUES(updated_at)`,
        [userId, roomId, now],
      );
      const [rows] = await conn.query(
        "SELECT watched_seconds FROM watch_trials WHERE user_id = ? AND room_id = ? LIMIT 1",
        [userId, roomId],
      );
      const list = rows as Array<{ watched_seconds: string | number }>;
      const [totals] = await conn.query(
        "SELECT COALESCE(SUM(watched_seconds), 0) AS total FROM watch_trials WHERE user_id = ?",
        [userId],
      );
      const totalRows = totals as Array<{ total: string | number }>;
      return {
        watchedSeconds: Number(list[0]?.watched_seconds ?? HEARTBEAT_SECONDS),
        totalSeconds: Number(totalRows[0]?.total ?? HEARTBEAT_SECONDS),
      };
    });
  }

  /** 按试看范围取「已经用掉多少秒」 */
  private usedTrial(t: { watchedSeconds: number; totalSeconds: number }, scope: VipSettings["trialScope"]): number {
    return scope === "room" ? t.watchedSeconds : t.totalSeconds;
  }

  /**
   * 付费房按分钟计费：计数器在 Redis（最坏故障少扣 <60 秒，可接受），
   * 结算走 transferCoins 事务（观众→房主，type=room_fee），余额不足整体回滚。
   */
  private async billPaidRoom(
    userId: string,
    roomId: string,
    ownerId: string,
    pricePerMin: number,
  ): Promise<WatchHeartbeat> {
    const key = `paid:${userId}:${roomId}`;
    const after = Number((await redis().incrby(key, HEARTBEAT_SECONDS)) ?? 0);
    await redis().expire(key, PAID_COUNTER_TTL);

    // 未满一个周期：只计数不结算
    if (after < PAID_BILLING_CYCLE) {
      return { ok: true, mode: "paid" };
    }

    try {
      await transferCoins(userId, ownerId, pricePerMin, "room_fee", "room_fee", roomId);
    } catch (e) {
      // 没扣成（余额不足 / 数据库出错）：回退本次心跳的 10 秒，下个心跳再试，本周期的计数还在
      await redis().incrby(key, -HEARTBEAT_SECONDS);
      const code = (e as Error & { code?: string }).code;
      if (code === "INSUFFICIENT_BALANCE") {
        paymentRequired("insufficient_balance");
      }
      // 其他错误上抛 → 500（本周期计数仍在，稍后重试结算）
      throw e;
    }
    // 扣成了：从「含本次心跳」的计数里减掉一个周期，本次心跳的 10 秒算进下一个周期，计数正好回到 0。
    // 不能先回退 10 秒再减 60：那样每次结算后计数落在 -10，观众实际每 70 秒才扣一次钱
    await redis().incrby(key, -PAID_BILLING_CYCLE);
    return { ok: true, mode: "paid" };
  }

  /**
   * POST /room/:roomId/paid-toggle：房主/admin 设置付费房开关与每分钟价格。
   * 校验 paid_room_enabled 与价格 1..1000，成功返回更新后字段。
   */
  async paidToggle(
    roomId: string,
    userId: string,
    input: { enabled: boolean; pricePerMinCoins: number },
  ): Promise<{ roomId: string; isPaid: boolean; pricePerMinCoins: number }> {
    const s = await this.settings();
    if (!s.paidRoomEnabled) {
      throw new BizException(ErrorCode.FORBIDDEN, "付费直播间功能未开启", 403);
    }

    const room = await getRoom(roomId);
    if (!room) throw new BizException(ErrorCode.NOT_FOUND, "房间不存在");
    // 引流观看房不参与付费房体系：不允许开关付费
    if (isRedirectRoom(room)) {
      throw new BizException(ErrorCode.FORBIDDEN, "该直播间不支持付费观看设置", 403);
    }
    // 房主自己，或者有「编辑直播间」权限的管理员（后台「房间管理」里也能设）
    const { adminHasAnyPerm } = await import("../common/admin");
    if (room.ownerId !== userId && !(await adminHasAnyPerm(userId, ["rooms.write"]))) {
      throw new BizException(ErrorCode.FORBIDDEN, "仅房主或管理员可设置付费直播间", 403);
    }

    const enabled = input.enabled === true;
    let price = Math.floor(Number(input.pricePerMinCoins));
    if (enabled) {
      if (!Number.isFinite(price) || price < 1 || price > 1000) {
        throw new BizException(ErrorCode.INVALID_AMOUNT, "每分钟价格需在 1..1000 币之间");
      }
    } else {
      price = 0; // 关闭付费时价格清零
    }

    await q(
      "UPDATE rooms SET is_paid = ?, price_per_min_coins = ?, updated_at = ? WHERE id = ?",
      [enabled ? 1 : 0, price, Date.now(), roomId],
    );
    invalidateCache("rooms:list:");
    return { roomId, isPaid: enabled, pricePerMinCoins: price };
  }

  /**
   * POST /watch/heartbeat —— 每次心跳既是「计费 / 试看结算」，也是「播放凭据的续期」。
   * 返回的 playSid 用于拉流鉴权（/hls 反代与 WHEP 都校验它）：服务端在这里拒绝谁，
   * 谁的流就会在几秒内断掉——试看到期、余额不足不再只靠客户端自觉停播。
   */
  async heartbeat(roomId: string, userIdOrSubject: string, sid?: string): Promise<WatchHeartbeat> {
    const room = await getRoom(roomId);
    if (!room) throw new BizException(ErrorCode.NOT_FOUND, "房间不存在");
    // 第二个参数既可以是用户 ID（u_ 开头等），也可以是直接给好的身份（g:<游客> / u:<用户>）
    const isGuest = userIdOrSubject.startsWith("g:");
    const userId = isGuest ? "" : userIdOrSubject.replace(/^u:/, "");
    const subject = isGuest ? userIdOrSubject : `u:${userId}`;
    // watch_trials 的键：登录用户一直是裸用户 ID（存量数据，不能改，否则升级后所有人白得一轮试看）；游客带 g: 前缀
    const trialKey = isGuest ? subject : userId;

    // 被踢出 / 拉黑的人：心跳不续期，手里的凭据也作废（流几秒内断掉）
    const { roomEntryDenial } = await import("../common/room-authority");
    const denied = isGuest
      ? await roomEntryDenial(roomId, { guestId: userIdOrSubject.slice(2) }).catch(() => null)
      : await roomEntryDenial(roomId, { userId }).catch(() => null);
    if (denied) {
      if (sid) await revokePlaySession(sid);
      throw new BizException(
        denied === "blacklisted" ? ErrorCode.ROOM_BLACKLISTED : ErrorCode.ROOM_KICKED,
        denied === "blacklisted" ? "你已被房主拉黑，无法观看这个直播间" : "你已被踢出直播间",
        403,
      );
    }

    const exempt = async (): Promise<WatchHeartbeat> => ({
      ok: true,
      mode: "owner",
      playSid: await this.playSessionFor(subject, roomId, sid, PLAY_SESSION_TTL_MS),
    });
    // 房主 / 房管 / 有巡查豁免权的管理员：不计费、不试看
    // （付费房免票、免费房免试看——巡查不产生计费与试看记录）。游客不可能是这些身份。
    if (!isGuest && (await this.resolveRole(userId, room)) === "owner") return exempt();

    // 密码房：必须持有进房时（已验过密码）签发的播放会话才能续期——
    // 否则知道 roomId 的人不发密码也能靠心跳白拿一个凭据
    if (room.passwordHash) {
      const s = sid ? await getPlaySession(sid) : null;
      if (!s || s.subject !== subject || s.roomId !== roomId || s.callId) {
        throw new BizException(ErrorCode.ROOM_PASSWORD_REQUIRED, "需要密码");
      }
    }

    // redirect 房（推拉流导入频道）参与全站试看计时：watch_trials 粘性累计，
    // 退出重进不重置；viewer 超时同样 402 trial_expired（必须充值/开通 VIP）。
    // 游客同样按签名身份累计（游客没有会员）：清缓存 / 重进 / 重启 App 都不会重新给试看时间。
    const [s, vipActive] = await Promise.all([this.settings(), isGuest ? false : this.isVipActive(userId)]);

    // 付费房：VIP 不豁免，按分钟计费；游客没有钱包，付费房必须登录后才能看
    if (room.isPaid) {
      const price = room.pricePerMinCoins ?? 0;
      if (isGuest && price > 0) {
        if (sid) await revokePlaySession(sid);
        paymentRequired("insufficient_balance");
      }
      if (price <= 0) {
        // 无价格不扣费（toggle 已保证 1..1000）
        return { ok: true, mode: "paid", playSid: await this.playSessionFor(subject, roomId, sid, PLAY_SESSION_TTL_MS) };
      }
      try {
        const billed = await this.billPaidRoom(userId, roomId, room.ownerId, price);
        return { ...billed, playSid: await this.playSessionFor(subject, roomId, sid, PLAY_SESSION_TTL_MS) };
      } catch (e) {
        // 扣费失败（余额不足）：凭据立即作废，流在缓存过期后（≤2 秒）断掉
        if (sid) await revokePlaySession(sid);
        throw e;
      }
    }

    // 免费房 + 会员生效：免试看
    if (vipActive) {
      return { ok: true, mode: "vip", playSid: await this.playSessionFor(subject, roomId, sid, PLAY_SESSION_TTL_MS) };
    }

    // 免费房试看：watch_trials 粘性累计，跨重进/重登/Redis 重启（游客按签名身份，同一张表）。
    // 默认按全站合计判定：所有直播间共用一段试看额度。
    const t = await this.bumpTrial(trialKey, roomId);
    const used = this.usedTrial(t, s.trialScope);
    if (used >= s.freeTrialSeconds) {
      // 试看到期：吊销凭据 → 即使客户端无视 402 继续拉流，也会在 2 秒内被拒
      if (sid) await revokePlaySession(sid);
      paymentRequired("trial_expired");
    }
    // 凭据寿命跟随试看剩余时间：到期后最多再活 15 秒（防止客户端停止上报心跳来拖时间）
    const ttl = Math.min(PLAY_SESSION_TTL_MS, (s.freeTrialSeconds - used) * 1000 + 15_000);
    return {
      ok: true,
      mode: "trial",
      remainingSeconds: Math.max(s.freeTrialSeconds - used, 0),
      playSid: await this.playSessionFor(subject, roomId, sid, ttl),
    };
  }

  /** 续期调用方手里的播放会话；没有可续的（首次心跳 / 页面刷新弄丢了）就新签一个 */
  private async playSessionFor(subject: string, roomId: string, sid: string | undefined, ttlMs: number): Promise<string> {
    if (sid && (await renewRoomPlaySession(sid, subject, roomId, ttlMs))) return sid;
    return issueRoomPlaySession({ subject, roomId, ttlMs });
  }

  /** 该身份已经用掉多少秒试看（watch_trials）；范围是全站时取其在全部房间的合计 */
  private async usedTrialOf(subject: string, roomId: string, scope: VipSettings["trialScope"]): Promise<number> {
    const sql =
      scope === "room"
        ? "SELECT watched_seconds AS used FROM watch_trials WHERE user_id = ? AND room_id = ? LIMIT 1"
        : "SELECT COALESCE(SUM(watched_seconds), 0) AS used FROM watch_trials WHERE user_id = ?";
    const row = await q1(sql, scope === "room" ? [subject, roomId] : [subject]).catch(() => null);
    return Number((row as { used?: string | number } | null)?.used ?? 0);
  }

  /**
   * 游客进房时签发播放凭据（游客不发心跳的旧实现是「每次进房送一段固定时长的试看」，
   * 于是刷新 / 重进就能无限白看）。现在与登录用户同一套记账：按签名游客身份在 watch_trials 里累计，
   * 凭据寿命 = 试看剩余时间（之后由 /watch/heartbeat 续期，游客同样要发心跳）。
   * - 付费房：游客没有钱包 → 不给凭据，回 insufficient_balance（登录并充值后才能看）
   * - 免费房试看已用完 → 不给凭据，回 trial_expired（注册并开通会员后才能继续看）
   */
  async guestEntry(
    guestSubject: string,
    roomId: string,
  ): Promise<{ playSid?: string; reason?: "trial_expired" | "insufficient_balance" }> {
    const room = await getRoom(roomId);
    if (!room) throw new BizException(ErrorCode.NOT_FOUND, "房间不存在", 404);
    if (room.isPaid && (room.pricePerMinCoins ?? 0) > 0) return { reason: "insufficient_balance" };

    // 被踢出（时限内）/ 拉黑的游客拿不到播放凭据：进房接口会拒，这里是绕开进房接口直接调它的情况
    const { roomEntryDenial } = await import("../common/room-authority");
    const denied = await roomEntryDenial(roomId, { guestId: guestSubject.slice(2) }).catch(() => null);
    if (denied) {
      throw new BizException(
        denied === "blacklisted" ? ErrorCode.ROOM_BLACKLISTED : ErrorCode.ROOM_KICKED,
        denied === "blacklisted" ? "你已被房主拉黑，无法观看这个直播间" : "你已被踢出直播间",
        403,
      );
    }

    const s = await this.settings();
    const used = await this.usedTrialOf(guestSubject, roomId, s.trialScope);
    if (used >= s.freeTrialSeconds) return { reason: "trial_expired" };

    // 与心跳同一个公式：凭据寿命跟随试看剩余时间，到期后最多再活 15 秒
    const ttl = Math.min(PLAY_SESSION_TTL_MS, (s.freeTrialSeconds - used) * 1000 + 15_000);
    return { playSid: await issueRoomPlaySession({ subject: guestSubject, roomId, ttlMs: ttl }) };
  }
}
