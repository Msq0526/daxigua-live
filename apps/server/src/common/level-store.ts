import { getBizConfig } from "./config-store";
import { exec, q, q1 } from "./mysql";

/**
 * 充值等级 VIP1~10（与 24h 会员 memberships 是两套体系，不合并）
 *
 * 规则（见 README 与 008_recharge_levels.sql）：
 *   * 等级 = 由 wallets.total_recharged（累计充值）按配置阈值计算，只升不降
 *   * 标识归属自然月（period_key = 'YYYY-MM'）：
 *       - 当月有 ≥ 该级阈值的充值 → 标识当月有效（active）
 *       - 严格续费制：次月需当月累计充值 ≥ 该级阈值才重新激活（period_recharge 当月充值额）
 *       - 未续费则标识次月 1 日失效（isLevelActive=false，前端隐藏徽标）
 *   * 福利：每月 free_mic_total 次免费连麦（VIP1=5，每级 +10），先扣免费次数、不扣币、房主无收入
 *
 * 驱动模型：行只在「充值事件」(onRecharge) 或「读路径同步」(syncUserLevel) 时写入。
 *   - 充值是唯一能 roll 到新 natural month 的入口：新月份第一笔充值把 period_key 重置到当月，
 *     并把 period_recharge 重置为这笔充值额；若当月累计仍未达该级阈值，isLevelActive 仍为 false。
 *   - 读路径 (syncUserLevel) 只更新 level 字段（总充值决定的「已达标等级」），不 roll 周期、不发福利，
 *     避免「月初访问即白拿福利/标识」的漏洞。
 */

export interface RechargeLevel {
  level: number;
  threshold: number;
  freeMicPerMonth: number;
  badge: string;
  color: string;
  name: string;
  perks: string[];
}

export interface LevelStatusRow {
  user_id: string;
  level: number;
  achieved_at: number;
  period_key: string;
  period_recharge: number;
  free_mic_left: number;
  free_mic_total: number;
  updated_at: number;
}

/** 默认等级表：threshold 每级 ×10（VIP1=1000 … VIP10=10^12，10^12 为上限），免费连麦 5+10*(n-1) */
export const DEFAULT_LEVELS: RechargeLevel[] = [
  { level: 1, threshold: 1_000, freeMicPerMonth: 5, badge: "🍉", color: "#e6a23c", name: "西瓜仔", perks: ["每月 5 次免费连麦", "VIP 专属标识"] },
  { level: 2, threshold: 10_000, freeMicPerMonth: 15, badge: "🍊", color: "#f97316", name: "橙子达人", perks: ["每月 15 次免费连麦", "VIP 专属弹幕颜色"] },
  { level: 3, threshold: 100_000, freeMicPerMonth: 25, badge: "🍇", color: "#8b5cf6", name: "葡萄贵族", perks: ["每月 25 次免费连麦", "直播间入场专属进场特效"] },
  { level: 4, threshold: 1_000_000, freeMicPerMonth: 35, badge: "🍓", color: "#ef4444", name: "草莓明星", perks: ["每月 35 次免费连麦", "专属徽章展示"] },
  { level: 5, threshold: 10_000_000, freeMicPerMonth: 45, badge: "🍑", color: "#ec4899", name: "蜜桃先锋", perks: ["每月 45 次免费连麦", "VIP 专属弹幕颜色"] },
  { level: 6, threshold: 100_000_000, freeMicPerMonth: 55, badge: "🍍", color: "#facc15", name: "菠萝大亨", perks: ["每月 55 次免费连麦", "专属进场特效"] },
  { level: 7, threshold: 1_000_000_000, freeMicPerMonth: 65, badge: "🥭", color: "#f59e0b", name: "芒果宗师", perks: ["每月 65 次免费连麦", "专属徽章展示"] },
  { level: 8, threshold: 10_000_000_000, freeMicPerMonth: 75, badge: "🍈", color: "#84cc16", name: "甜瓜传奇", perks: ["每月 75 次免费连麦", "VIP 专属弹幕颜色"] },
  { level: 9, threshold: 100_000_000_000, freeMicPerMonth: 85, badge: "🍋", color: "#a3e635", name: "柠檬传说", perks: ["每月 85 次免费连麦", "专属进场特效"] },
  { level: 10, threshold: 1_000_000_000_000, freeMicPerMonth: 95, badge: "👑", color: "#f43f5e", name: "西瓜大帝", perks: ["每月 95 次免费连麦", "专属客服（敬请期待）"] },
];

export const KEEP_MODE = "calendar_month";

/** 从 system_config 读等级表（合并默认值兜底，非法项丢弃） */
export async function getRechargeLevels(): Promise<RechargeLevel[]> {
  const cfg = await getBizConfig();
  let raw: unknown;
  try {
    raw = typeof cfg.recharge_levels === "string" ? JSON.parse(cfg.recharge_levels) : cfg.recharge_levels;
  } catch {
    raw = null;
  }
  if (!Array.isArray(raw) || raw.length === 0) return DEFAULT_LEVELS;
  const clean: RechargeLevel[] = [];
  for (const it of raw as Array<Record<string, unknown>>) {
    const level = Number(it.level);
    const threshold = Number(it.threshold);
    const freeMicPerMonth = Number(it.freeMicPerMonth);
    if (!Number.isFinite(level) || level < 1 || level > 10) continue;
    if (!Number.isFinite(threshold) || threshold <= 0) continue;
    clean.push({
      level,
      threshold: Math.floor(threshold),
      freeMicPerMonth: Number.isFinite(freeMicPerMonth) && freeMicPerMonth >= 0 ? Math.floor(freeMicPerMonth) : 0,
      badge: typeof it.badge === "string" ? it.badge : "🎖️",
      color: typeof it.color === "string" ? it.color : "#e6a23c",
      name: typeof it.name === "string" ? it.name : `VIP${level}`,
      perks: Array.isArray(it.perks) ? (it.perks as string[]).map(String) : [],
    });
  }
  return clean.sort((a, b) => a.level - b.level);
}

export function levelFor(totalRecharged: number, levels: RechargeLevel[]): number {
  let lv = 0;
  for (const l of levels) {
    if (totalRecharged >= l.threshold) lv = l.level;
  }
  return lv;
}

export function levelConfig(level: number, levels: RechargeLevel[]): RechargeLevel | undefined {
  return levels.find((l) => l.level === level);
}

/** 自然月键 'YYYY-MM'（本地时区，服务器为 UTC+8） */
export function monthKey(now = Date.now()): string {
  const d = new Date(now);
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, "0");
  return `${y}-${m}`;
}

/**
 * 标识是否有效：
 *   - 超管（admin）短路恒 true（等级拉满 VIP10，比数据行更可靠：行过期/被清也不影响）
 *   - 无行 / level=0 / 周期不匹配 → 失效（月切换丢标识）
 *   - 本月达标（achieved_at 落在当前周期，即首达或升级）→ 有效，无需续费判定
 *   - 续费月（achieved_at 早于当前周期）→ 需当月累计充值 ≥ 该级阈值（严格续费制）
 *
 * 注意：超管判定需要查库（resolveAdmin），因此本函数为 async；
 * 传 skipAdminCheck=true（纯计算场景/单测）时跳过判定，保持同步语义。
 */
export async function isLevelActive(
  row: LevelStatusRow | null | undefined,
  levels: RechargeLevel[],
  now = Date.now(),
  skipAdminCheck = false,
): Promise<boolean> {
  if (!skipAdminCheck && row?.user_id) {
    const { resolveAdmin } = await import("./admin");
    const admin = await resolveAdmin(row.user_id);
    if (admin.isSuperAdmin) return true;
  }
  if (!row || row.level <= 0) return false;
  if (row.period_key !== monthKey(now)) return false;
  const lv = levelConfig(row.level, levels);
  if (!lv) return false;
  // 首达/升级发生在当前周期 → 当月标识直接有效
  if (monthKey(row.achieved_at) === row.period_key) return true;
  // 续费月：当月累计充值需达到该级阈值
  return row.period_recharge >= lv.threshold;
}

function toRow(r: Record<string, unknown> | null | undefined): LevelStatusRow | null {
  if (!r) return null;
  return {
    user_id: String(r.user_id),
    level: Number(r.level),
    achieved_at: Number(r.achieved_at),
    period_key: String(r.period_key),
    period_recharge: Number(r.period_recharge),
    free_mic_left: Number(r.free_mic_left),
    free_mic_total: Number(r.free_mic_total),
    updated_at: Number(r.updated_at),
  };
}

export async function getLevelRow(userId: string): Promise<LevelStatusRow | null> {
  const r = await q1<Record<string, unknown>>(
    "SELECT * FROM recharge_level_status WHERE user_id = ? LIMIT 1",
    [userId],
  );
  return toRow(r);
}

function upsertRow(userId: string, row: Omit<LevelStatusRow, "user_id">): Promise<unknown> {
  return exec(
    `INSERT INTO recharge_level_status
       (user_id, level, achieved_at, period_key, period_recharge, free_mic_left, free_mic_total, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)
     ON DUPLICATE KEY UPDATE
       level = VALUES(level),
       achieved_at = VALUES(achieved_at),
       period_key = VALUES(period_key),
       period_recharge = VALUES(period_recharge),
       free_mic_left = VALUES(free_mic_left),
       free_mic_total = VALUES(free_mic_total),
       updated_at = VALUES(updated_at)`,
    [
      userId,
      row.level,
      row.achieved_at,
      row.period_key,
      row.period_recharge,
      row.free_mic_left,
      row.free_mic_total,
      row.updated_at,
    ],
  );
}

/**
 * 充值入账钩子（wallet 到账处调用）：唯一能 roll 自然月/重置免费次数的入口。
 *   - 当月已有行：period_recharge += amount（当月累计充值）
 *   - 新月份/无行：period_key 重置到当月，period_recharge = amount
 *   - 等级只升不降（由 total_recharged 决定）；升级时免费次数补差
 */
export async function onRecharge(userId: string, amount: number): Promise<LevelStatusRow | null> {
  const bal = await q1<{ total_recharged: number | string }>(
    "SELECT total_recharged FROM wallets WHERE user_id = ? LIMIT 1",
    [userId],
  );
  const total = Number(bal?.total_recharged ?? 0);
  const levels = await getRechargeLevels();
  const newLevel = levelFor(total, levels);
  const now = Date.now();
  const cur = monthKey(now);
  const prev = await getLevelRow(userId);

  if (newLevel === 0) {
    // 未达 VIP1：不写行（或保留旧行，前端按 period_key 判断失效），返回 null
    return prev;
  }

  const lv = levelConfig(newLevel, levels)!;
  const freshPeriod = !prev || prev.period_key !== cur;

  let periodRecharge: number;
  let achievedAt: number;
  if (freshPeriod) {
    periodRecharge = amount;
    // 新自然月首充：保留原达标时间（续费月由 period_recharge ≥ 阈值判定激活）；
    // 首次达标（无旧行）才记为当前
    achievedAt = prev?.achieved_at ?? now;
  } else {
    periodRecharge = (prev?.period_recharge ?? 0) + amount;
    achievedAt = prev?.achieved_at ?? now;
  }

  let freeMicTotal: number;
  let freeMicLeft: number;
  if (freshPeriod) {
    // 新自然月：重置免费次数为该级总次数
    freeMicTotal = lv.freeMicPerMonth;
    freeMicLeft = lv.freeMicPerMonth;
  } else {
    freeMicTotal = lv.freeMicPerMonth;
    const oldTotal = prev?.free_mic_total ?? 0;
    const oldLeft = prev?.free_mic_left ?? 0;
    if (newLevel > (prev?.level ?? 0)) {
      // 升级补差：免费次数 += 新等级总 - 旧等级总（不浪费已用额度）
      freeMicLeft = oldLeft + (lv.freeMicPerMonth - oldTotal);
      if (freeMicLeft > lv.freeMicPerMonth) freeMicLeft = lv.freeMicPerMonth;
    } else {
      freeMicLeft = oldLeft;
    }
  }

  const row: Omit<LevelStatusRow, "user_id"> = {
    level: newLevel,
    achieved_at: achievedAt,
    period_key: cur,
    period_recharge: periodRecharge,
    free_mic_left: freeMicLeft,
    free_mic_total: freeMicTotal,
    updated_at: now,
  };
  await upsertRow(userId, row);
  return { user_id: userId, ...row };
}

/**
 * 读路径同步（/level/me 或 /auth/me 调用）：只刷新「已达标等级」字段，不 roll 周期、不发福利。
 * 若总充值已达 VIP1 但无行（如功能上线前的存量用户），按当前周期建行但 period_recharge 置 0，
 * 此时 isLevelActive=false（严格续费制：当月充值未达阈值），充值后由 onRecharge 激活。
 */
export async function syncUserLevel(userId: string): Promise<LevelStatusRow | null> {
  const bal = await q1<{ total_recharged: number | string }>(
    "SELECT total_recharged FROM wallets WHERE user_id = ? LIMIT 1",
    [userId],
  );
  const total = Number(bal?.total_recharged ?? 0);
  const levels = await getRechargeLevels();
  const newLevel = levelFor(total, levels);
  const prev = await getLevelRow(userId);

  if (newLevel === 0) return prev;
  if (!prev) {
    // 存量达标用户首次同步：建当前周期行，period_recharge=0（未激活，需本月充值）
    const lv = levelConfig(newLevel, levels)!;
    const now = Date.now();
    const row: Omit<LevelStatusRow, "user_id"> = {
      level: newLevel,
      achieved_at: now,
      period_key: monthKey(now),
      period_recharge: 0,
      free_mic_left: lv.freeMicPerMonth,
      free_mic_total: lv.freeMicPerMonth,
      updated_at: now,
    };
    await upsertRow(userId, row);
    return { user_id: userId, ...row };
  }
  if (prev.level !== newLevel) {
    // 仅刷新 level 字段（不触碰周期/免费次数）
    const lv = levelConfig(newLevel, levels)!;
    const row: Omit<LevelStatusRow, "user_id"> = {
      ...prev,
      level: newLevel,
      free_mic_total: lv.freeMicPerMonth,
      free_mic_left: Math.min(prev.free_mic_left + (lv.freeMicPerMonth - prev.free_mic_total), lv.freeMicPerMonth),
      updated_at: Date.now(),
    };
    await upsertRow(userId, row);
    return { user_id: userId, ...row };
  }
  return prev;
}

/** 免费连麦扣减：仅标识有效且剩余次数>0 时扣 1，返回是否成功（原子 UPDATE） */
export async function consumeFreeMic(userId: string): Promise<boolean> {
  const levels = await getRechargeLevels();
  const row = await getLevelRow(userId);
  if (!row || !(await isLevelActive(row, levels))) return false;
  const res = await exec(
    `UPDATE recharge_level_status
        SET free_mic_left = free_mic_left - 1, updated_at = ?
      WHERE user_id = ? AND period_key = ? AND free_mic_left > 0`,
    [Date.now(), userId, row.period_key],
  );
  return res.affectedRows > 0;
}

/**
 * 给用户加免费连麦次数（抽奖中奖奖励）：存在当前周期行则加次数；
 * 无行或行过期则补一行（level 沿用该用户最近等级，无则 1）。
 */
export async function grantFreeMic(userId: string, n = 1): Promise<void> {
  if (n <= 0) return;
  const levels = await getRechargeLevels();
  const row = await getLevelRow(userId);
  const now = Date.now();
  if (row && (await isLevelActive(row, levels))) {
    await exec(
      `UPDATE recharge_level_status
          SET free_mic_left = LEAST(free_mic_left + ?, free_mic_total), updated_at = ?
        WHERE user_id = ? AND period_key = ?`,
      [n, now, userId, row.period_key],
    );
  } else {
    // 无有效行：补一行（level 取该用户历史最高或 1，total 对齐该级）
    const hist = await q1<{ level: number; free_mic_total: number }>(
      `SELECT level, free_mic_total FROM recharge_level_status WHERE user_id = ? ORDER BY level DESC LIMIT 1`,
      [userId],
    );
    const lv = hist?.level ?? 1;
    const cfg = levelConfig(lv, levels);
    const total = cfg?.freeMicPerMonth ?? 95;
    await exec(
      `INSERT INTO recharge_level_status
        (user_id, level, achieved_at, period_key, period_recharge, free_mic_left, free_mic_total, updated_at)
       VALUES (?, ?, ?, ?, 0, ?, ?, ?)
       ON DUPLICATE KEY UPDATE
        free_mic_left = LEAST(free_mic_left + ?, free_mic_total), updated_at = ?`,
      [userId, lv, now, monthKey(now), Math.min(n, total), total, now, n, now],
    );
  }
}

export interface LevelMe {
  level: number;
  active: boolean;
  badge: string;
  color: string;
  freeMicLeft: number;
  freeMicTotal: number;
  periodKey: string;
  totalRecharged: number;
  periodRecharge: number;
  nextLevel: { level: number; threshold: number; need: number } | null;
}

/** GET /level/me */
export async function getLevelMe(userId: string): Promise<LevelMe> {
  const { resolveAdmin } = await import("./admin");
  const admin = await resolveAdmin(userId);
  // 超管短路：等级恒 VIP10 满血展示（与数据行解耦，行过期/清空不影响）
  if (admin.isSuperAdmin) {
    const levels = await getRechargeLevels();
    const lv10 = levelConfig(10, levels);
    return {
      level: 10,
      active: true,
      badge: lv10?.badge ?? "👑",
      color: lv10?.color ?? "#f43f5e",
      freeMicLeft: lv10?.freeMicPerMonth ?? 95,
      freeMicTotal: lv10?.freeMicPerMonth ?? 95,
      periodKey: monthKey(),
      totalRecharged: 0,
      periodRecharge: 0,
      nextLevel: null,
    };
  }
  const [bal, levels] = await Promise.all([
    q1<{ total_recharged: number | string }>("SELECT total_recharged FROM wallets WHERE user_id = ? LIMIT 1", [userId]),
    getRechargeLevels(),
  ]);
  const total = Number(bal?.total_recharged ?? 0);
  const row = await syncUserLevel(userId);
  const computed = levelFor(total, levels);
  const active = await isLevelActive(row, levels);
  const cur = levelConfig(computed, levels);
  const next = levels.find((l) => l.level === computed + 1) ?? null;

  return {
    level: computed,
    active,
    badge: active ? (cur?.badge ?? "") : "",
    color: cur?.color ?? "",
    freeMicLeft: active ? (row?.free_mic_left ?? 0) : 0,
    freeMicTotal: active ? (row?.free_mic_total ?? 0) : 0,
    periodKey: monthKey(),
    totalRecharged: total,
    periodRecharge: active ? (row?.period_recharge ?? 0) : 0,
    nextLevel: next ? { level: next.level, threshold: next.threshold, need: Math.max(0, next.threshold - total) } : null,
  };
}

/** 激活等级徽标（/auth/me 用）：未激活返回空串；超管恒 VIP10 徽标 */
export async function getActiveBadge(userId: string): Promise<string> {
  const { resolveAdmin } = await import("./admin");
  const admin = await resolveAdmin(userId);
  const levels = await getRechargeLevels();
  if (admin.isSuperAdmin) {
    return levelConfig(10, levels)?.badge ?? "👑";
  }
  const row = await getLevelRow(userId);
  if (!(await isLevelActive(row, levels, Date.now(), true))) return "";
  const lv = levelConfig(row!.level, levels);
  return lv?.badge ?? "";
}

/**
 * 进场特效档位映射（room.entry.effectTier）：
 *   0 = 普通（VIP1~2 / 未达标）  1 = 银色字幕条（VIP3~5）
 *   2 = 金色字幕条 + 动画（VIP6~8）  3 = 全屏横幅 + 专属动画（VIP9~10）
 */
export function entryEffectTier(level: number): 0 | 1 | 2 | 3 {
  if (level >= 9) return 3;
  if (level >= 6) return 2;
  if (level >= 3) return 1;
  return 0;
}

/**
 * 进场消息体（RealtimeGateway join 处调用）：
 * admin（超管）恒按 VIP10 / 最高档渲染；普通用户按「已达标等级」取档位与徽标。
 */
export async function buildEntryEffect(
  userId: string | undefined,
): Promise<{ level: number; levelBadge: string; effectTier: 0 | 1 | 2 | 3 }> {
  if (userId) {
    const { resolveAdmin } = await import("./admin");
    const admin = await resolveAdmin(userId);
    if (admin.isSuperAdmin) {
      const levels = await getRechargeLevels();
      const lv10 = levelConfig(10, levels);
      return { level: 10, levelBadge: lv10?.badge ?? "👑", effectTier: 3 };
    }
  }
  const levels = await getRechargeLevels();
  const row = userId ? await getLevelRow(userId) : null;
  // 徽标只在标识有效时展示（与 getActiveBadge 同一判定）；档位按等级保留（失效只藏徽标不降特效）
  const active = await isLevelActive(row, levels);
  const level = row?.level ?? 0;
  const badge = active ? (levelConfig(level, levels)?.badge ?? "") : "";
  return { level, levelBadge: badge, effectTier: entryEffectTier(level) };
}

/** GET /level/config */
export async function getLevelConfig(): Promise<{ levels: RechargeLevel[]; keepMode: string }> {
  const levels = await getRechargeLevels();
  return { levels, keepMode: KEEP_MODE };
}
