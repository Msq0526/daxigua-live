import { exec, q, q1 } from "./mysql";

/**
 * 注册邀请码 —— MySQL 实现
 *
 * 邀请码由后台生成（自定义或随机），注册时选填；填了必须是存在且没停用的码，记在 users.invite_code。
 * 只停用不删除：删了会让已经用它注册的账号失去归属。
 * 这里是不依赖 Nest 模块的普通函数，注册（AuthService）和后台（AdminService）直接调用。
 */

/** 邀请码：2–32 位，字母 / 数字 / 下划线 / 连字符，统一大写（不分大小写） */
export const INVITE_CODE_RE = /^[A-Z0-9_-]{2,32}$/;

export interface InviteCodeRecord {
  code: string;
  remark: string;
  createdBy: string | null;
  disabled: boolean;
  createdAt: number;
  updatedAt: number;
  /** 跳跳猫推广短链（没生成/已失效为 null） */
  shortUrl: string | null;
  shortUrlId: string | null;
}

/** 把填进来的邀请码规范化：去首尾空格、转大写；不是字符串返回 "" */
export function normalizeInviteCode(raw: unknown): string {
  return typeof raw === "string" ? raw.trim().toUpperCase() : "";
}

interface CodeRow {
  code: string;
  remark: string | null;
  created_by: string | null;
  disabled: number | string;
  created_at: string | number;
  updated_at: string | number;
  short_url?: string | null;
  short_url_id?: string | null;
}

const CODE_COLS = "code, remark, created_by, disabled, created_at, updated_at, short_url, short_url_id";

function toRecord(r: CodeRow): InviteCodeRecord {
  return {
    code: r.code,
    remark: r.remark ?? "",
    createdBy: r.created_by ?? null,
    disabled: Number(r.disabled) === 1,
    createdAt: Number(r.created_at),
    updatedAt: Number(r.updated_at),
    shortUrl: r.short_url ?? null,
    shortUrlId: r.short_url_id ?? null,
  };
}

export async function getInviteCode(code: string): Promise<InviteCodeRecord | null> {
  if (!code) return null;
  const row = await q1<CodeRow>(`SELECT ${CODE_COLS} FROM invite_codes WHERE code = ? LIMIT 1`, [code]);
  return row ? toRecord(row) : null;
}

export async function listInviteCodes(): Promise<InviteCodeRecord[]> {
  const rows = await q<CodeRow>(`SELECT ${CODE_COLS} FROM invite_codes ORDER BY created_at DESC, code`);
  return rows.map(toRecord);
}

export async function createInviteCode(input: {
  code: string;
  remark: string;
  createdBy: string;
  /** 超管豁免「一个创建者只能有一个邀请码」，可建多个；普通账号仍限 1 个 */
  unlimited?: boolean;
}): Promise<InviteCodeRecord> {
  const now = Date.now();
  // 普通账号只能有一个邀请码：用 INSERT ... SELECT ... WHERE NOT EXISTS 原子兜底，避免并发建出两个；
  // 超管不限数量，直接插（码本身仍由主键兜重复）。
  const r = input.unlimited
    ? await exec(
        `INSERT INTO invite_codes (code, remark, created_by, disabled, created_at, updated_at)
         VALUES (?, ?, ?, 0, ?, ?)`,
        [input.code, input.remark, input.createdBy, now, now],
      )
    : await exec(
        `INSERT INTO invite_codes (code, remark, created_by, disabled, created_at, updated_at)
         SELECT ?, ?, ?, 0, ?, ? FROM DUAL
         WHERE NOT EXISTS (SELECT 1 FROM invite_codes WHERE created_by = ?)`,
        [input.code, input.remark, input.createdBy, now, now, input.createdBy],
      );
  if (!input.unlimited && Number(r.affectedRows) === 0) {
    throw new Error("INVITE_CREATOR_HAS_CODE");
  }
  return {
    code: input.code,
    remark: input.remark,
    createdBy: input.createdBy,
    disabled: false,
    createdAt: now,
    updatedAt: now,
    shortUrl: null,
    shortUrlId: null,
  };
}

export async function setInviteShortUrl(
  code: string,
  shortUrl: string,
  shortUrlId: string,
): Promise<void> {
  await exec(
    "UPDATE invite_codes SET short_url = ?, short_url_id = ?, updated_at = ? WHERE code = ?",
    [shortUrl, shortUrlId || null, Date.now(), code],
  );
}

export async function clearInviteShortUrl(code: string): Promise<void> {
  await exec(
    "UPDATE invite_codes SET short_url = NULL, short_url_id = NULL, updated_at = ? WHERE code = ?",
    [Date.now(), code],
  );
}

/** 改备注 / 停用或启用；返回是否改到了 */
export async function updateInviteCode(
  code: string,
  patch: { remark?: string; disabled?: boolean },
): Promise<boolean> {
  const sets: string[] = [];
  const params: unknown[] = [];
  if (patch.remark !== undefined) {
    sets.push("remark = ?");
    params.push(patch.remark);
  }
  if (patch.disabled !== undefined) {
    sets.push("disabled = ?");
    params.push(patch.disabled ? 1 : 0);
  }
  if (sets.length === 0) return false;
  sets.push("updated_at = ?");
  params.push(Date.now(), code);
  const r = await exec(`UPDATE invite_codes SET ${sets.join(", ")} WHERE code = ?`, params);
  return Number(r.affectedRows) > 0;
}

/** 没填邀请码的账号数 */
export async function countUsersWithoutInviteCode(): Promise<number> {
  const row = await q1<{ n: string | number }>("SELECT COUNT(*) AS n FROM users WHERE invite_code IS NULL");
  return Number(row?.n ?? 0);
}

/* ---------------- 统计口径（后台「邀请统计」） ---------------- */

/**
 * 流水金额带符号：花出去是负数、进来的是正数。
 *   消费   = 花出去的币（送礼、发红包、连麦、私密通话、会员、付费房、抽奖），没花成退回来的（退款）从消费里扣掉；
 *   收入   = 别人给的钱（收礼、抢红包、连麦 / 通话 / 抽奖收入、付费房房主的所得）；
 *   充值   = 已核账的充值订单（金额是真实的钱；流水里的 recharge 只有币数）；
 *   提现、管理员调整单列，都不算消费。
 */
export const SPEND_TYPES = [
  "gift_send",
  "redpacket_send",
  "mic_pay",
  "pv_pay",
  "vip_pay",
  "room_fee",
  "lottery_fee",
] as const;
export const REFUND_TYPES = ["redpacket_refund", "mic_refund", "pv_refund"] as const;
export const INCOME_TYPES = [
  "gift_receive",
  "redpacket_receive",
  "mic_income",
  "pv_income",
  "lottery_income",
] as const;

const inList = (types: readonly string[]) => types.map((t) => `'${t}'`).join(", ");
const IS_SPEND = `type IN (${inList(SPEND_TYPES)}) AND amount < 0`;

/** 每个用户的充值汇总（已核账的订单） */
const ORDERS_AGG = `
  SELECT user_id, COUNT(*) AS order_cnt, SUM(amount_fen) AS paid_fen, SUM(coins) AS paid_coins
  FROM payment_orders WHERE status = 'paid' GROUP BY user_id`;

/**
 * 每个用户花出去多少、收进来多少（按用户汇总的流水）。
 * scope 是 users 表上的条件，只汇总这些用户的流水；scopeSql / scopeParams 必须来自代码里的常量，不能拼请求数据。
 */
function ledgerAgg(scopeSql: string): string {
  const spent = (t: string) => `SUM(CASE WHEN type = '${t}' AND amount < 0 THEN -amount ELSE 0 END)`;
  return `
    SELECT user_id,
           SUM(CASE WHEN ${IS_SPEND} THEN -amount ELSE 0 END) AS spend,
           SUM(CASE WHEN type IN (${inList(REFUND_TYPES)}) AND amount > 0 THEN amount ELSE 0 END) AS refund,
           SUM(CASE WHEN (type IN (${inList(INCOME_TYPES)}) OR type = 'room_fee') AND amount > 0 THEN amount ELSE 0 END) AS income,
           SUM(CASE WHEN type = 'withdrawal' THEN ABS(amount) ELSE 0 END) AS withdrawal,
           SUM(CASE WHEN type = 'admin_adjust' THEN amount ELSE 0 END) AS admin_adjust,
           ${spent("gift_send")} AS gift,
           ${spent("redpacket_send")} AS redpacket,
           ${spent("mic_pay")} AS mic,
           ${spent("pv_pay")} AS pv,
           ${spent("vip_pay")} AS vip,
           ${spent("room_fee")} AS room,
           ${spent("lottery_fee")} AS lottery,
           MAX(CASE WHEN ${IS_SPEND} THEN created_at END) AS last_spend_at
    FROM wallet_transactions
    WHERE user_id IN (SELECT id FROM users WHERE ${scopeSql})
    GROUP BY user_id`;
}

export interface InviteUserStats {
  id: string;
  username: string;
  name: string;
  email: string;
  inviteCode: string | null;
  createdAt: number;
  banned: boolean;
  /** 当前余额（币） */
  coins: number;
  /** 已核账的充值订单笔数、金额（分）、得到的币 */
  orderCount: number;
  paidFen: number;
  paidCoins: number;
  /** 花出去的币（没减退款） */
  spend: number;
  /** 没花成退回来的币（红包 / 连麦 / 私密通话退款） */
  refund: number;
  income: number;
  withdrawal: number;
  /** 管理员调整的净额（可正可负） */
  adminAdjust: number;
  /** 消费分类（花出去的币） */
  spendByType: Record<(typeof SPEND_TYPES)[number], number>;
  lastSpendAt: number | null;
}

interface UserStatsRow {
  id: string;
  username: string;
  name: string | null;
  email: string | null;
  invite_code: string | null;
  banned: number | string;
  created_at: string | number;
  coins: string | number | null;
  order_cnt: string | number | null;
  paid_fen: string | number | null;
  paid_coins: string | number | null;
  spend: string | number | null;
  refund: string | number | null;
  income: string | number | null;
  withdrawal: string | number | null;
  admin_adjust: string | number | null;
  gift: string | number | null;
  redpacket: string | number | null;
  mic: string | number | null;
  pv: string | number | null;
  vip: string | number | null;
  room: string | number | null;
  lottery: string | number | null;
  last_spend_at: string | number | null;
}

const num = (v: unknown): number => Number(v ?? 0) || 0;

export function toInviteUserStats(r: UserStatsRow): InviteUserStats {
  return {
    id: r.id,
    username: r.username,
    name: r.name ?? r.username,
    email: r.email ?? "",
    inviteCode: r.invite_code ?? null,
    createdAt: Number(r.created_at ?? 0),
    banned: Number(r.banned) === 1,
    coins: num(r.coins),
    orderCount: num(r.order_cnt),
    paidFen: num(r.paid_fen),
    paidCoins: num(r.paid_coins),
    spend: num(r.spend),
    refund: num(r.refund),
    income: num(r.income),
    withdrawal: num(r.withdrawal),
    adminAdjust: num(r.admin_adjust),
    spendByType: {
      gift_send: num(r.gift),
      redpacket_send: num(r.redpacket),
      mic_pay: num(r.mic),
      pv_pay: num(r.pv),
      vip_pay: num(r.vip),
      room_fee: num(r.room),
      lottery_fee: num(r.lottery),
    },
    lastSpendAt: r.last_spend_at == null ? null : Number(r.last_spend_at),
  };
}

/** 「邀请统计」的账号明细：某个邀请码注册的账号（不传 = 全部账号），每个带充值 / 消费 / 收入汇总 */
export async function listInviteUsers(code?: string): Promise<InviteUserStats[]> {
  const scoped = Boolean(code);
  const rows = await q<UserStatsRow>(
    `SELECT u.id, u.username, u.name, u.email, u.invite_code, u.banned, u.created_at,
            COALESCE(w.coins, 0) AS coins,
            COALESCE(p.order_cnt, 0) AS order_cnt, COALESCE(p.paid_fen, 0) AS paid_fen, COALESCE(p.paid_coins, 0) AS paid_coins,
            COALESCE(t.spend, 0) AS spend, COALESCE(t.refund, 0) AS refund, COALESCE(t.income, 0) AS income,
            COALESCE(t.withdrawal, 0) AS withdrawal, COALESCE(t.admin_adjust, 0) AS admin_adjust,
            COALESCE(t.gift, 0) AS gift, COALESCE(t.redpacket, 0) AS redpacket, COALESCE(t.mic, 0) AS mic,
            COALESCE(t.pv, 0) AS pv, COALESCE(t.vip, 0) AS vip, COALESCE(t.room, 0) AS room,
            COALESCE(t.lottery, 0) AS lottery, t.last_spend_at AS last_spend_at
     FROM users u
     LEFT JOIN wallets w ON w.user_id = u.id
     LEFT JOIN (${ORDERS_AGG}) p ON p.user_id = u.id
     LEFT JOIN (${ledgerAgg(scoped ? "invite_code = ?" : "1 = 1")}) t ON t.user_id = u.id
     ${scoped ? "WHERE u.invite_code = ?" : ""}
     ORDER BY u.created_at DESC`,
    scoped ? [code, code] : [],
  );
  return rows.map(toInviteUserStats);
}

export interface InviteCodeStatsRow {
  code: string;
  users: string | number;
  payers: string | number | null;
  paid_fen: string | number | null;
  paid_coins: string | number | null;
  spend: string | number | null;
  refund: string | number | null;
  income: string | number | null;
  balance: string | number | null;
}

/** 每个邀请码的汇总：注册人数、充值人数 / 金额 / 币数、消费、收入、当前余额合计 */
export async function inviteCodeStats(): Promise<InviteCodeStatsRow[]> {
  return q<InviteCodeStatsRow>(
    `SELECT u.invite_code AS code, COUNT(*) AS users,
            COALESCE(SUM(CASE WHEN p.order_cnt > 0 THEN 1 ELSE 0 END), 0) AS payers,
            COALESCE(SUM(p.paid_fen), 0) AS paid_fen,
            COALESCE(SUM(p.paid_coins), 0) AS paid_coins,
            COALESCE(SUM(t.spend), 0) AS spend,
            COALESCE(SUM(t.refund), 0) AS refund,
            COALESCE(SUM(t.income), 0) AS income,
            COALESCE(SUM(w.coins), 0) AS balance
     FROM users u
     LEFT JOIN wallets w ON w.user_id = u.id
     LEFT JOIN (${ORDERS_AGG}) p ON p.user_id = u.id
     LEFT JOIN (${ledgerAgg("invite_code IS NOT NULL")}) t ON t.user_id = u.id
     WHERE u.invite_code IS NOT NULL
     GROUP BY u.invite_code`,
  );
}
