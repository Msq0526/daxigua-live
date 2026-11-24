import { HttpException, Injectable } from "@nestjs/common";
import { ErrorCode, Keys, type VipStatus, type WatchHeartbeat } from "@starlive/shared";
import { genId } from "../common/audit";
import { invalidateCache } from "../common/cache";
import { BizException } from "../common/errors";
import { acquireLock } from "../common/lock";
import { q, q1, tx } from "../common/mysql";
import { redis } from "../common/redis";
import { isRedirectRoom } from "../common/redirect-guard";
import { getRoom } from "../common/room-store";
import { getBalance, transferCoins } from "../common/wallet-store";
import { SystemService } from "../system/system.service";

/** 平台收款账户（VIP 开通费入账方；wallets 行按需自建） */
const PLATFORM_USER_ID = "platform";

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
  paidRoomEnabled: boolean;
  /** 会员档位列表（后台自定义；days=0 表示永久会员） */
  packages: { days: number; coins: number; permanent: boolean }[];
}

/** 永久会员哨兵到期时间：2100-01-01 */
const PERMANENT_EXPIRES_AT = 4102444800000;

/**
 * 解析 vip_packages 配置（JSON 数组 [{days,coins}]，days=0 表示永久）。
 * 非法/缺省回退旧单档（vip_duration_hours/24 天 + vip_price_coins）。
 */
function parsePackages(raw: string | undefined, fallbackDays: number, fallbackCoins: number) {
  const fallback = [
    { days: Math.max(1, Math.round(fallbackDays / 24)) || 1, coins: fallbackCoins, permanent: false },
  ];
  if (!raw) return fallback;
  try {
    const arr = JSON.parse(raw) as { days?: unknown; coins?: unknown; label?: unknown }[];
    if (!Array.isArray(arr) || arr.length === 0) return fallback;
    const out = arr
      .map((p) => ({
        days: Math.max(0, Math.floor(Number(p.days) || 0)),
        coins: Math.max(1, Math.floor(Number(p.coins) || 0)),
        permanent: Math.floor(Number(p.days) || 0) <= 0,
      }))
      .filter((p) => p.coins > 0);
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
      paidRoomEnabled: (cfg.paid_room_enabled ?? "true") !== "false",
      packages: parsePackages(cfg.vip_packages, vipDurationHours, vipPriceCoins),
    };
  }

  /** 会员是否生效中（status 与心跳共用判定） */
  async isVipActive(userId: string): Promise<boolean> {
    const row = await q1<{ n: string | number }>(
      "SELECT COUNT(*) AS n FROM memberships WHERE user_id = ? AND expires_at > ? LIMIT 1",
      [userId, Date.now()],
    );
    return Number(row?.n ?? 0) > 0;
  }

  /** GET /vip/status */
  async status(userId: string): Promise<VipStatus> {
    const [s, row] = await Promise.all([
      this.settings(),
      q1<{ expires_at: string | number }>(
        "SELECT expires_at FROM memberships WHERE user_id = ? AND expires_at > ? ORDER BY expires_at DESC LIMIT 1",
        [userId, Date.now()],
      ),
    ]);
    const active = row != null;
    return {
      active,
      expiresAt: active ? Number(row.expires_at) : 0,
      priceCoins: s.vipPriceCoins,
      durationHours: s.vipDurationHours,
      enabled: s.vipEnabled,
      freeTrialSeconds: s.freeTrialSeconds,
      permanent: active && Number(row.expires_at) >= PERMANENT_EXPIRES_AT,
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
    if (!pkg) throw new BizException(ErrorCode.INTERNAL, "会员档位未配置");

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
    // 现有未过期会员的到期时间（无则 0）
    const cur = await q1<{ expires_at: string | number }>(
      "SELECT expires_at FROM memberships WHERE user_id = ? AND expires_at > ? ORDER BY expires_at DESC LIMIT 1",
      [userId, now],
    );
    const curExpiresAt = cur ? Number(cur.expires_at) : 0;

    // 资金安全守卫：已是永久会员再购任意档 = 白花钱——直接拒绝。
    // 注意判定的是「当前已是永久」（curExpiresAt），不能拿本次算出的 expiresAt 比，
    // 否则首次购买永久档（expiresAt 恰为哨兵值）会被误拦成「已是永久会员」。
    if (curExpiresAt >= PERMANENT_EXPIRES_AT) {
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

  /** 心跳身份判定：房主/admin/场控 → owner（不计费不试看） */
  private async resolveRole(roomId: string, userId: string): Promise<"owner" | "viewer"> {
    const room = await getRoom(roomId);
    if (!room) throw new BizException(ErrorCode.NOT_FOUND, "房间不存在");
    if (room.ownerId === userId) return "owner";
    const { resolveAdmin } = await import("../common/admin");
    const a = await resolveAdmin(userId);
    if (a.isSuperAdmin || a.permissions.includes("moderation.*") || a.permissions.includes("*")) {
      return "owner";
    }
    const isMod = await redis().sismember(Keys.roomModerators(roomId), userId);
    if (isMod) return "owner";
    return "viewer";
  }

  /**
   * 免费房试看：唯一事实源是 watch_trials（MySQL）。
   * 同一事务内「原子 UPSERT（单语句累计，无两步写法）+ SELECT 读回最新累计值」；
   * 事务内的读能看到本事务 UPSERT 后的值，判定用累计值含本 tick 贡献，并发心跳不双计/丢计。
   * UPSERT 或读回失败 → 事务回滚 → 异常上抛 500，绝不假装 ok 放行。
   */
  private async bumpTrial(
    userId: string,
    roomId: string,
  ): Promise<{ watchedSeconds: number }> {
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
      return { watchedSeconds: Number(list[0]?.watched_seconds ?? HEARTBEAT_SECONDS) };
    });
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

    // 先回退本 tick 的 10 秒：结算成功再减整周期，失败则下个心跳重试（不丢不重）
    await redis().incrby(key, -HEARTBEAT_SECONDS);
    try {
      await transferCoins(userId, ownerId, pricePerMin, "room_fee", "room_fee", roomId);
    } catch (e) {
      const code = (e as Error & { code?: string }).code;
      if (code === "INSUFFICIENT_BALANCE") {
        paymentRequired("insufficient_balance");
      }
      // 其他错误上抛 → 500（本周期计数仍在，稍后重试结算）
      throw e;
    }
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
    const { resolveAdmin } = await import("../common/admin");
    const a = await resolveAdmin(userId);
    const isAdmin = a.isSuperAdmin || a.permissions.includes("*");
    if (room.ownerId !== userId && !isAdmin) {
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

  /** POST /watch/heartbeat */
  async heartbeat(roomId: string, userId: string): Promise<WatchHeartbeat> {
    const role = await this.resolveRole(roomId, userId);
    if (role === "owner") {
      return { ok: true, mode: "owner" };
    }

    const room = await getRoom(roomId);
    if (!room) throw new BizException(ErrorCode.NOT_FOUND, "房间不存在");

    // redirect 房（推拉流导入频道）参与全站试看计时：watch_trials 粘性累计，
    // 退出重进不重置；viewer 超时同样 402 trial_expired（必须充值/开通 VIP）。
    // 房主/管理豁免在下方 resolveRole 统一处理，此处不再提前放行。

    // admin 观看豁免：付费房免票、免费房免试看（巡查不产生计费与试看记录）
    const { resolveAdmin } = await import("../common/admin");
    const a = await resolveAdmin(userId);
    if (a.isSuperAdmin || a.permissions.includes("rooms.*") || a.permissions.includes("*")) {
      return { ok: true, mode: "owner" };
    }

    const [s, vipActive] = await Promise.all([this.settings(), this.isVipActive(userId)]);

    // 付费房：VIP 不豁免，按分钟计费
    if (room.isPaid) {
      const price = room.pricePerMinCoins ?? 0;
      if (price <= 0) return { ok: true, mode: "paid" }; // 无价格不扣费（toggle 已保证 1..1000）
      return this.billPaidRoom(userId, roomId, room.ownerId, price);
    }

    // 免费房 + 会员生效：免试看
    if (vipActive) {
      return { ok: true, mode: "vip" };
    }

    // 免费房试看：watch_trials 粘性累计，跨重进/重登/Redis 重启
    const t = await this.bumpTrial(userId, roomId);
    if (t.watchedSeconds >= s.freeTrialSeconds) {
      paymentRequired("trial_expired");
    }
    return {
      ok: true,
      mode: "trial",
      remainingSeconds: Math.max(s.freeTrialSeconds - t.watchedSeconds, 0),
    };
  }
}
