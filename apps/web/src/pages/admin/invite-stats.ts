/**
 * 「邀请统计」页的纯函数：口径换算、筛选、排序、汇总、导出（配单测 invite-stats.spec.ts）。
 * 数字都来自服务端 GET /api/admin/invites/users 和 /api/admin/invites/codes。
 */

export interface InviteUserRow {
  id: string;
  username: string;
  name: string;
  email: string;
  /** 注册时填的邀请码；没填是 null */
  inviteCode: string | null;
  createdAt: number;
  banned: boolean;
  /** 当前余额（币） */
  coins: number;
  /** 已核账的充值订单笔数 */
  orderCount: number;
  /** 充值金额，单位分（服务端按分给，汇总后再换成元，避免浮点误差） */
  paidFen: number;
  /** 充值得到的币 */
  paidCoins: number;
  /** 花出去的币（没减退款） */
  spend: number;
  /** 没花成退回来的币（红包 / 连麦 / 私密通话退款） */
  refund: number;
  /** 别人给的钱（收礼、抢红包等） */
  income: number;
  withdrawal: number;
  /** 管理员调整的净额（可正可负） */
  adminAdjust: number;
  /** 消费分类（花出去的币），键是流水类型 */
  spendByType: Record<string, number>;
  lastSpendAt: number | null;
}

export interface InviteCodeRow {
  code: string;
  remark: string;
  createdBy: string | null;
  creatorName?: string;
  creatorUsername?: string;
  shortUrl?: string | null;
  shortUrlId?: string | null;
  disabled: boolean;
  createdAt: number;
  updatedAt: number;
  users: number;
  payers: number;
  paidFen: number;
  paidCoins: number;
  spend: number;
  refund: number;
  income: number;
  balance: number;
}

/** 消费（净额）= 花出去的币 − 没花成退回来的 */
export function netSpend(r: { spend: number; refund: number }): number {
  return r.spend - r.refund;
}

/** 分 → 元，保留两位小数 */
export function yuan(fen: number): string {
  return (fen / 100).toFixed(2);
}

/** 消费分类的中文名，顺序即页面展开行里的显示顺序 */
export const SPEND_LABELS: [key: string, label: string][] = [
  ["gift_send", "送礼"],
  ["redpacket_send", "发红包"],
  ["mic_pay", "连麦"],
  ["pv_pay", "私密通话"],
  ["vip_pay", "开通会员"],
  ["room_fee", "付费房"],
  ["lottery_fee", "发起抽奖"],
];

export type SpendFilter = "all" | "spent" | "unspent" | "paid" | "unpaid";

export const SPEND_FILTERS: { value: SpendFilter; label: string }[] = [
  { value: "all", label: "全部" },
  { value: "spent", label: "有消费" },
  { value: "unspent", label: "无消费" },
  { value: "paid", label: "有充值" },
  { value: "unpaid", label: "无充值" },
];

export type InviteSortKey = "createdAt" | "paidFen" | "paidCoins" | "spend" | "income" | "coins";
export type SortDir = "asc" | "desc";

/** 按关键词（用户名 / 昵称 / 邮箱 / 邀请码 / ID）和消费情况筛选。「有 / 无消费」按净额算 */
export function filterInviteUsers(
  rows: InviteUserRow[],
  opts: { keyword?: string; spend?: SpendFilter },
): InviteUserRow[] {
  const kw = (opts.keyword ?? "").trim().toLowerCase();
  const f = opts.spend ?? "all";
  return rows.filter((r) => {
    if (f === "spent" && netSpend(r) <= 0) return false;
    if (f === "unspent" && netSpend(r) > 0) return false;
    if (f === "paid" && r.orderCount <= 0) return false;
    if (f === "unpaid" && r.orderCount > 0) return false;
    if (!kw) return true;
    return [r.username, r.name, r.email, r.inviteCode ?? "", r.id].some((s) => s.toLowerCase().includes(kw));
  });
}

/** 稳定排序：主键相同按注册时间倒序，再按 ID */
export function sortInviteUsers(rows: InviteUserRow[], key: InviteSortKey, dir: SortDir): InviteUserRow[] {
  const sign = dir === "asc" ? 1 : -1;
  return [...rows].sort((a, b) => {
    const d = a[key] - b[key];
    if (d !== 0) return d * sign;
    return b.createdAt - a.createdAt || a.id.localeCompare(b.id);
  });
}

export interface InviteSummary {
  users: number;
  payers: number;
  paidFen: number;
  spend: number;
  refund: number;
  income: number;
  coins: number;
}

/** 一批账号的合计（页面上「当前筛选」的汇总条） */
export function summarizeInviteUsers(rows: InviteUserRow[]): InviteSummary {
  const sum = rows.reduce(
    (acc, r) => ({
      paidFen: acc.paidFen + r.paidFen,
      spend: acc.spend + r.spend,
      refund: acc.refund + r.refund,
      income: acc.income + r.income,
      coins: acc.coins + r.coins,
    }),
    { paidFen: 0, spend: 0, refund: 0, income: 0, coins: 0 },
  );
  return {
    users: rows.length,
    payers: rows.filter((r) => r.orderCount > 0).length,
    ...sum,
  };
}

const time = (ts: number | null) => (ts ? new Date(ts).toLocaleString("zh-CN", { hour12: false }) : "");

/** 账号明细导出：每个账号一行，消费分类各占一列 */
export function inviteUsersCsv(rows: InviteUserRow[]): { headers: string[]; body: (string | number)[][] } {
  return {
    headers: [
      "ID",
      "用户名",
      "昵称",
      "邮箱",
      "邀请码",
      "注册时间",
      "充值笔数",
      "充值金额(元)",
      "充值得到(币)",
      "消费(币)",
      "退款退回(币)",
      "收入(币)",
      "提现(币)",
      "管理员调整(币)",
      "当前余额(币)",
      "最后消费时间",
      "封禁",
      ...SPEND_LABELS.map(([, label]) => `${label}(币)`),
    ],
    body: rows.map((r) => [
      r.id,
      r.username,
      r.name,
      r.email,
      r.inviteCode ?? "",
      time(r.createdAt),
      r.orderCount,
      yuan(r.paidFen),
      r.paidCoins,
      netSpend(r),
      r.refund,
      r.income,
      r.withdrawal,
      r.adminAdjust,
      r.coins,
      time(r.lastSpendAt),
      r.banned ? "是" : "否",
      ...SPEND_LABELS.map(([key]) => r.spendByType[key] ?? 0),
    ]),
  };
}

/** 邀请码列表导出 */
export function inviteCodesCsv(rows: InviteCodeRow[]): { headers: string[]; body: (string | number)[][] } {
  return {
    headers: [
      "邀请码",
      "备注",
      "状态",
      "注册人数",
      "充值人数",
      "充值金额(元)",
      "充值得到(币)",
      "消费(币)",
      "收入(币)",
      "余额合计(币)",
      "创建时间",
    ],
    body: rows.map((r) => [
      r.code,
      r.remark,
      r.disabled ? "已停用" : "启用",
      r.users,
      r.payers,
      yuan(r.paidFen),
      r.paidCoins,
      netSpend(r),
      r.income,
      r.balance,
      time(r.createdAt),
    ]),
  };
}

/** 邀请码的注册链接：/register?invite=码，打开后邀请码已经填好 */
export function registerLinkOf(code: string, origin: string): string {
  return `${origin.replace(/\/+$/, "")}/register?invite=${encodeURIComponent(code)}`;
}

const RANDOM_ALPHABET = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789"; // 去掉易混的 I / O / 0 / 1，和支付单备注码同一套

/** 「随机生成」一个邀请码（只是填进输入框给管理员看，保存时服务端照样查重） */
export function randomInviteCode(length = 8, rand: () => number = Math.random): string {
  let out = "";
  for (let i = 0; i < length; i++) out += RANDOM_ALPHABET[Math.floor(rand() * RANDOM_ALPHABET.length) % RANDOM_ALPHABET.length];
  return out;
}
