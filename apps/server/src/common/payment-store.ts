import { genId } from "./audit";
import { q, q1, exec } from "./mysql";

/**
 * 后台 / 用户看到的短订单号：YYYYMMDD-HHMMSS-XXX（东八区）。
 * 3 位校验码由订单 ID 稳定哈希得到：同一笔单永远同一个号、不同单基本不会重号；
 * 内部 ID（ord_…）仍用于网关 out_trade_no（微信/支付宝有长度限制），不对外展示。
 */
export function orderDisplayNo(createdAt: number, orderId: string): string {
  const d = new Date(createdAt + 8 * 3600_000);
  const p = (n: number) => String(n).padStart(2, "0");
  const ymd = `${d.getUTCFullYear()}${p(d.getUTCMonth() + 1)}${p(d.getUTCDate())}`;
  const hms = `${p(d.getUTCHours())}${p(d.getUTCMinutes())}${p(d.getUTCSeconds())}`;
  // FNV-1a：稳定、短
  let h = 2166136261;
  for (let i = 0; i < orderId.length; i += 1) {
    h = Math.imul(h ^ orderId.charCodeAt(i), 16777619) >>> 0;
  }
  return `${ymd}-${hms}-${String(h % 1000).padStart(3, "0")}`;
}

/**
 * 支付订单 / 提现申请 —— MySQL 实现（P1 迁移）
 * 金额一律存"分"（整数），避免浮点；对外仍返回元/币的语义由调用方换算。
 */
export type OrderStatus =
  | "pending"
  | "pending_review"
  | "paid"
  | "failed"
  | "refunded"
  | "expired";

export interface PaymentOrderRow {
  id: string;
  userId: string;
  amount: number;
  coins: number;
  rate: number;
  provider: string;
  status: OrderStatus;
  remarkCode: string;
  payerNote?: string;
  screenshotUrl?: string;
  reviewedBy?: string;
  reviewedAt?: number;
  createdAt: number;
  /** 网关交易号（入账时记）；收款码人工核账的记 admin_<管理员id> */
  tradeNo?: string;
  /** 入账时间 */
  paidAt?: number;
}

interface RawOrder {
  id: string;
  user_id: string;
  amount_fen: string | number;
  coins: string | number;
  rate: string | number;
  provider: string;
  status: OrderStatus;
  remark_code: string;
  payer_note: string | null;
  screenshot_url: string | null;
  reviewed_by: string | null;
  reviewed_at: string | number | null;
  created_at: string | number;
  trade_no?: string | null;
  paid_at?: string | number | null;
}

function mapOrder(r: RawOrder): PaymentOrderRow {
  return {
    id: r.id,
    userId: r.user_id,
    amount: Number(r.amount_fen) / 100,
    coins: Number(r.coins),
    rate: Number(r.rate),
    provider: r.provider,
    status: r.status,
    remarkCode: r.remark_code,
    payerNote: r.payer_note ?? undefined,
    screenshotUrl: r.screenshot_url ?? undefined,
    reviewedBy: r.reviewed_by ?? undefined,
    reviewedAt: r.reviewed_at ? Number(r.reviewed_at) : undefined,
    createdAt: Number(r.created_at),
    tradeNo: r.trade_no ?? undefined,
    paidAt: r.paid_at ? Number(r.paid_at) : undefined,
  };
}

/** 订单备注码：6 位大写字母数字（用户转账时填在备注里，用于人工匹配到账） */
function makeRemarkCode(): string {
  const alphabet = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789"; // 去掉易混字符 I/O/0/1
  let out = "";
  for (let i = 0; i < 6; i++) {
    out += alphabet[Math.floor(Math.random() * alphabet.length)];
  }
  return out;
}

export async function createPaymentOrder(input: {
  userId: string;
  amountFen: number;
  coins: number;
  rate: number;
  provider: string;
  orderId?: string;
}): Promise<PaymentOrderRow> {
  const id = input.orderId ?? genId("ord_");
  const now = Date.now();

  // 备注码唯一：冲突就重试
  for (let attempt = 0; attempt < 5; attempt++) {
    const remarkCode = makeRemarkCode();
    try {
      await exec(
        `INSERT INTO payment_orders (id, user_id, amount_fen, coins, rate, provider, status,
                                     remark_code, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, 'pending', ?, ?, ?)`,
        [id, input.userId, input.amountFen, input.coins, input.rate, input.provider, remarkCode, now, now],
      );
      return {
        id,
        userId: input.userId,
        amount: input.amountFen / 100,
        coins: input.coins,
        rate: input.rate,
        provider: input.provider,
        status: "pending",
        remarkCode,
        createdAt: now,
      };
    } catch (e) {
      const code = (e as Error & { code?: string }).code;
      if (code !== "ER_DUP_ENTRY" || attempt === 4) throw e;
    }
  }
  throw new Error("createPaymentOrder: 生成备注码失败");
}

export async function getPaymentOrder(orderId: string): Promise<PaymentOrderRow | null> {
  const row = await q1<RawOrder>("SELECT * FROM payment_orders WHERE id = ? LIMIT 1", [orderId]);
  return row ? mapOrder(row) : null;
}

/** 用户提交"我已完成转账"（填备注/交易号，可选截图） */
export async function claimPaymentOrder(
  orderId: string,
  input: { payerNote?: string; screenshotUrl?: string },
): Promise<void> {
  await exec(
    `UPDATE payment_orders SET status = 'pending_review', payer_note = ?, screenshot_url = ?, updated_at = ?
      WHERE id = ? AND status IN ('pending','pending_review')`,
    [input.payerNote ?? null, input.screenshotUrl ?? null, Date.now(), orderId],
  );
}

export async function setPaymentOrderStatus(
  orderId: string,
  status: OrderStatus,
  opts: { reviewedBy?: string } = {},
): Promise<void> {
  await exec(
    `UPDATE payment_orders SET status = ?, reviewed_by = COALESCE(?, reviewed_by), reviewed_at = ?, updated_at = ?
      WHERE id = ?`,
    [status, opts.reviewedBy ?? null, Date.now(), Date.now(), orderId],
  );
}

/** 入账：状态置为已支付，同时记下网关交易号和支付时间（核账时对网关流水用） */
export async function markPaymentOrderPaid(orderId: string, tradeNo: string): Promise<void> {
  const now = Date.now();
  await exec(
    `UPDATE payment_orders SET status = 'paid', trade_no = ?, paid_at = ?, updated_at = ? WHERE id = ?`,
    [tradeNo.slice(0, 80), now, now, orderId],
  );
}

/**
 * 把长时间没完成的订单置为已过期，返回关闭了几笔。
 * 网关订单（易支付 / 支付宝 / 微信 / Stripe）半小时没付就作废——支付页面早失效了；
 * 收款码订单留两小时，用户转账可能慢。待核对的订单（用户已说「我转了」）不动，等管理员处理。
 */
export async function expireStalePaymentOrders(opts: {
  gatewayTtlMs: number;
  manualTtlMs: number;
  now?: number;
}): Promise<number> {
  const now = opts.now ?? Date.now();
  const gateway = await exec(
    `UPDATE payment_orders SET status = 'expired', updated_at = ?
      WHERE status = 'pending' AND provider <> 'manual' AND created_at < ?`,
    [now, now - opts.gatewayTtlMs],
  );
  const manual = await exec(
    `UPDATE payment_orders SET status = 'expired', updated_at = ?
      WHERE status = 'pending' AND provider = 'manual' AND created_at < ?`,
    [now, now - opts.manualTtlMs],
  );
  return Number(gateway.affectedRows ?? 0) + Number(manual.affectedRows ?? 0);
}

export async function listPaymentOrders(opts: {
  status?: OrderStatus;
  provider?: string;
  userId?: string;
  limit?: number;
}): Promise<PaymentOrderRow[]> {
  const where: string[] = [];
  const params: unknown[] = [];
  if (opts.status) {
    where.push("status = ?");
    params.push(opts.status);
  }
  if (opts.provider) {
    where.push("provider = ?");
    params.push(opts.provider);
  }
  if (opts.userId) {
    where.push("user_id = ?");
    params.push(opts.userId);
  }
  params.push(opts.limit ?? 100);
  const rows = await q<RawOrder>(
    `SELECT * FROM payment_orders
      ${where.length ? "WHERE " + where.join(" AND ") : ""}
      ORDER BY created_at DESC LIMIT ?`,
    params,
  );
  return rows.map(mapOrder);
}

/* ---------------- 提现 ---------------- */

export type WithdrawalStatus = "pending" | "processing" | "completed" | "rejected";

export async function createWithdrawal(input: {
  userId: string;
  amountFen: number;
  feeFen: number;
  netFen: number;
  /** 冻结并提现的币数（余额、解冻、退回都按它算） */
  coins: number;
  /** 申请时的充值比例（1 元 = N 币） */
  coinRate: number;
  accountInfo?: string;
}): Promise<string> {
  const id = genId("wd_");
  const now = Date.now();
  await exec(
    `INSERT INTO withdrawals (id, user_id, amount_fen, fee_fen, net_fen, coins, coin_rate, status, account_info, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, 'pending', ?, ?, ?)`,
    [
      id,
      input.userId,
      input.amountFen,
      input.feeFen,
      input.netFen,
      input.coins,
      input.coinRate,
      input.accountInfo ?? null,
      now,
      now,
    ],
  );
  return id;
}

export async function getWithdrawal(id: string) {
  return q1<{
    id: string;
    user_id: string;
    amount_fen: string | number;
    fee_fen: string | number;
    net_fen: string | number;
    /** 旧行为 0（迁移前按 1 币 = 1 元记账），调用方用 withdrawalCoins() 统一回退 */
    coins: string | number | null;
    coin_rate: string | number | null;
    status: WithdrawalStatus;
    created_at: string | number;
  }>("SELECT * FROM withdrawals WHERE id = ? LIMIT 1", [id]);
}

/**
 * 这笔申请冻结的币数。迁移前的旧行 coins = 0：当时按 1 币 = 1 元写 amount_fen，
 * 所以币数 = amount_fen / 100 —— 审核解冻 / 退回必须用币数，用「元」会吞掉用户的币。
 */
export function withdrawalCoins(wd: { coins?: string | number | null; amount_fen: string | number }): number {
  const coins = Number(wd.coins ?? 0);
  return coins > 0 ? coins : Math.round(Number(wd.amount_fen) / 100);
}

export async function setWithdrawalStatus(
  id: string,
  status: WithdrawalStatus,
  reviewedBy?: string,
): Promise<void> {
  await exec(
    `UPDATE withdrawals SET status = ?, reviewed_by = COALESCE(?, reviewed_by), reviewed_at = ?, updated_at = ?
      WHERE id = ?`,
    [status, reviewedBy ?? null, Date.now(), Date.now(), id],
  );
}

export async function listWithdrawals(status?: WithdrawalStatus, limit = 100) {
  const rows = await q<{
    id: string;
    user_id: string;
    amount_fen: string | number;
    fee_fen: string | number;
    net_fen: string | number;
    coins: string | number | null;
    coin_rate: string | number | null;
    status: WithdrawalStatus;
    account_info: string | null;
    created_at: string | number;
    reviewed_at: string | number | null;
  }>(
    `SELECT * FROM withdrawals ${status ? "WHERE status = ?" : ""} ORDER BY created_at DESC LIMIT ?`,
    status ? [status, limit] : [limit],
  );
  return rows.map((r) => ({
    id: r.id,
    userId: r.user_id,
    /** 法币口径（元）：申请金额 / 手续费 / 实付 */
    amount: Number(r.amount_fen) / 100,
    fee: Number(r.fee_fen) / 100,
    net: Number(r.net_fen) / 100,
    /** 币数与申请时的充值比例（后台据此核对打款金额） */
    coins: withdrawalCoins(r),
    coinRate: Number(r.coin_rate ?? 0),
    status: r.status,
    accountInfo: r.account_info ?? undefined,
    createdAt: Number(r.created_at),
    reviewedAt: r.reviewed_at ? Number(r.reviewed_at) : undefined,
  }));
}
