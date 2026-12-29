import { Injectable } from "@nestjs/common";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { ErrorCode, Keys } from "@starlive/shared";
import { genId } from "../common/audit";
import { acquireLock } from "../common/lock";
import { BizException } from "../common/errors";
import { rechargePolicy } from "../common/recharge-policy";
import { q, tx } from "../common/mysql";
import { redis } from "../common/redis";
import {
  claimPaymentOrder,
  createPaymentOrder,
  getPaymentOrder,
  getWithdrawal,
  listPaymentOrders,
  listWithdrawals,
  markPaymentOrderPaid,
  setPaymentOrderStatus,
  setWithdrawalStatus,
  withdrawalCoins,
  type OrderStatus,
  type WithdrawalStatus,
} from "../common/payment-store";
import { addTransaction, applyBalanceDelta, getBalance } from "../common/wallet-store";
import { PaymentService } from "../payment/payment.service";
import { SystemService } from "../system/system.service";
import { validateBuffer } from "../upload/qr.service";

/** 单笔充值币数上限（按 1 元 = 100 币算是一万元） */
export const MAX_ORDER_COINS = 1_000_000;
/** 用户提交的付款说明 / 截图地址长度上限（列宽 255 / 512） */
const PAYER_NOTE_MAX = 100;
const SCREENSHOT_URL_MAX = 500;
/** 用户上传的付款截图存放目录（/uploads-shot 静态托管，和收款码分开） */
export const CLAIM_SHOT_DIR = path.resolve(process.cwd(), "apps/server/uploads/claims");

/**
 * 付款截图地址只认两种：本站上传目录下的相对路径，或完整的 http(s) 地址。
 * 拒绝 javascript: / data: 这类——后台点开用户提交的内容不能变成执行脚本。
 */
export function validScreenshotUrl(raw: unknown): string | undefined {
  if (raw === undefined || raw === null || raw === "") return undefined;
  if (typeof raw !== "string") throw new BizException(ErrorCode.INVALID_AMOUNT, "截图地址无效");
  const url = raw.trim();
  if (!url) return undefined;
  if (url.length > SCREENSHOT_URL_MAX) throw new BizException(ErrorCode.INVALID_AMOUNT, "截图地址过长");
  const ok =
    (/^\/uploads(-[a-z]+)?\/[\w./-]+\.(png|jpe?g|webp)$/i.test(url) && !url.includes("..")) ||
    (/^https?:\/\/[^\s"'<>]+$/i.test(url) && !/["'<>\\\s]/.test(url));
  if (!ok) throw new BizException(ErrorCode.INVALID_AMOUNT, "截图地址无效");
  return url;
}

@Injectable()
export class WalletService {
  constructor(
    private readonly payment: PaymentService,
    private readonly system: SystemService,
  ) {}

  async balance(userId: string) {
    const b = await getBalance(userId);
    return { coins: b.coins, totalRecharged: b.totalRecharged, totalWithdrawn: b.totalWithdrawn };
  }

  async transactions(userId: string, limit = 50) {
    const { listTransactions } = await import("../common/wallet-store");
    return listTransactions(userId, Math.min(Math.max(limit, 1), 100));
  }

  async getDistribute(userId: string) {
    const raw = await redis().hgetall(Keys.userDistribute(userId));
    return raw ?? {};
  }

  async setDistribute(userId: string, input: { payeeId: string; payeeName: string }) {
    if (!input.payeeId) throw new BizException(ErrorCode.INVALID_AMOUNT, "收款人不能为空");
    await redis().hset(Keys.userDistribute(userId), {
      payeeId: input.payeeId,
      payeeName: input.payeeName ?? "",
    });
    return { ok: true };
  }

  /** 下单：先校验通道，订单落 MySQL，再由渠道生成支付参数（收款码 / 表单 / 跳转链接） */
  async createOrder(userId: string, coins: number, provider: string) {
    const coinCount = Number(coins);
    // 币数必须是正整数：小数会记出「半个币」的订单，也挡住 NaN / Infinity / 科学计数法字符串
    if (!Number.isInteger(coinCount) || coinCount <= 0) {
      throw new BizException(ErrorCode.INVALID_AMOUNT, "充值金额无效");
    }
    if (coinCount > MAX_ORDER_COINS) {
      throw new BizException(ErrorCode.INVALID_AMOUNT, `单笔最多充值 ${MAX_ORDER_COINS} 币`);
    }
    const cfg = await this.system.getConfig();
    const { minRechargeCoins } = rechargePolicy(cfg);
    if (coinCount < minRechargeCoins) {
      throw new BizException(
        ErrorCode.INVALID_AMOUNT,
        `最低充值 ${minRechargeCoins} ${cfg.currency_name ?? "星币"}`,
      );
    }
    const rate = Number(cfg.gift_coin_ratio ?? 100) || 100; // 1 元 = rate 币
    const amount = Math.round((coinCount / rate) * 100) / 100; // 元
    if (amount < 0.01) throw new BizException(ErrorCode.INVALID_AMOUNT, "充值金额过小");

    // 通道不可用（没启用 / 没配置 / 不存在）要在写订单之前拦住。
    // 通道名先去掉两头的空格再用：校验时去了、落库和下单时没去的话，会先写下一张订单再报「未知网关」
    const name = String(provider ?? "").trim();
    await this.payment.assertOrderable(name);

    const order = await createPaymentOrder({
      userId,
      amountFen: Math.round(amount * 100),
      coins: coinCount,
      rate,
      provider: name,
    });

    const payResult = await this.payment.createOrder(name, {
      orderId: order.id,
      amount: order.amount,
      coins: coinCount,
      subject: `充值 ${coinCount} ${cfg.currency_name ?? "星币"}`,
    });

    return {
      orderId: order.id,
      amount: order.amount,
      coins: coinCount,
      remarkCode: order.remarkCode,
      payResult,
    };
  }

  /** 我的充值订单；provider 给了就只看这个通道的（App 的「待转账订单」只列当前所选通道） */
  async myOrders(userId: string, limit = 20, provider?: string) {
    const rows = await listPaymentOrders({
      userId,
      limit,
      ...(provider ? { provider: String(provider).slice(0, 32) } : {}),
    });
    return rows.map((o) => ({
      orderId: o.id,
      amount: o.amount,
      coins: o.coins,
      provider: o.provider,
      status: o.status,
      remarkCode: o.remarkCode,
      createdAt: o.createdAt,
      reviewedAt: o.reviewedAt,
      paidAt: o.paidAt,
    }));
  }

  /** 用户声明"我已转账"：订单进入待人工核对 */
  async claimOrder(
    userId: string,
    orderId: string,
    input: { payerNote?: string; screenshotUrl?: string },
  ) {
    const order = await getPaymentOrder(orderId);
    if (!order) throw new BizException(ErrorCode.NOT_FOUND, "订单不存在", 404);
    if (order.userId !== userId) throw new BizException(ErrorCode.FORBIDDEN, "无权操作该订单", 403);
    if (order.status === "paid") return { status: "paid" as const };
    if (order.status === "expired" || order.status === "failed") {
      throw new BizException(ErrorCode.INVALID_AMOUNT, "订单已关闭，请重新下单");
    }
    // 用户提交的内容先过长度和格式：这些会原样显示在后台核账页面
    const payerNote =
      input.payerNote === undefined || input.payerNote === null ? undefined : String(input.payerNote).trim();
    if (payerNote !== undefined && payerNote.length > PAYER_NOTE_MAX) {
      throw new BizException(ErrorCode.INVALID_AMOUNT, `付款说明最多 ${PAYER_NOTE_MAX} 字`);
    }
    await claimPaymentOrder(orderId, { payerNote: payerNote || undefined, screenshotUrl: validScreenshotUrl(input.screenshotUrl) });
    return { status: "pending_review" as const };
  }

  /** 用户上传付款截图（收款码订单）：MIME + 魔数校验后存到 uploads/claims，返回后台展示用的地址 */
  saveClaimScreenshot(file: { mimetype?: string; size?: number; buffer?: Buffer } | undefined) {
    const ext = validateBuffer(file, 5 * 1024 * 1024); // 类型不对 / 魔数不符 / 超过 5MB 都会在这里抛 400
    fs.mkdirSync(CLAIM_SHOT_DIR, { recursive: true });
    const name = `clm_${Date.now().toString(36)}_${randomUUID().slice(0, 8)}.${ext}`;
    fs.writeFileSync(path.join(CLAIM_SHOT_DIR, name), file!.buffer!);
    return { url: `/uploads-shot/${name}` };
  }

  /** 管理员：按状态 / 通道查订单（收款码核账、对网关流水用） */
  async adminListOrders(status?: OrderStatus, limit = 100, provider?: string) {
    const rows = await listPaymentOrders({ status, provider, limit });
    return rows.map((o) => ({
      orderId: o.id,
      userId: o.userId,
      amount: o.amount,
      coins: o.coins,
      provider: o.provider,
      status: o.status,
      remarkCode: o.remarkCode,
      payerNote: o.payerNote,
      screenshotUrl: o.screenshotUrl,
      reviewedBy: o.reviewedBy,
      reviewedAt: o.reviewedAt,
      tradeNo: o.tradeNo,
      paidAt: o.paidAt,
      createdAt: o.createdAt,
    }));
  }

  /** 幂等入账（网关回调 / 手动补单 / 后台核账共用） */
  private async creditOrder(orderId: string, tradeNo: string, expectAmount?: number) {
    const release = await acquireLock(`payment:${orderId}`, 15000);
    if (!release) throw new BizException(ErrorCode.INTERNAL, "系统繁忙");
    try {
      const order = await getPaymentOrder(orderId);
      if (!order) throw new BizException(ErrorCode.NOT_FOUND, "订单不存在", 404);
      if (order.status === "paid") {
        return { alreadyPaid: true as const, coins: order.coins };
      }
      // 已关闭订单（超时过期 / 人工驳回 / 已退款）不得再入账：
      // 网关迟到通知、重放旧通知都到这里挡住，防止"关闭单复活"造成资金损失
      if (order.status === "expired" || order.status === "failed" || order.status === "refunded") {
        throw new BizException(ErrorCode.PAYMENT_VERIFY_FAILED, `订单已关闭（${order.status}），拒绝入账`);
      }
      // 金额不一致一律拒绝：写成「不满足一致」而不是「满足不一致」，回调里带了算不出数字的金额（NaN）也落在拒绝这边
      if (expectAmount !== undefined && !(Math.abs(order.amount - expectAmount) <= 0.001)) {
        throw new BizException(ErrorCode.PAYMENT_VERIFY_FAILED, "金额不一致");
      }

      await applyBalanceDelta(order.userId, { coins: order.coins, totalRecharged: order.coins });
      const b = await getBalance(order.userId);
      await addTransaction(order.userId, "recharge", order.coins, b.coins, `${orderId}@${tradeNo}`);
      // 状态和交易号、支付时间一起写：核账时能直接对网关流水
      await markPaymentOrderPaid(orderId, tradeNo);
      // 充值等级：累计充值定级 + 当月累计充值额（严格续费制），同步免费连麦次数
      const { onRecharge } = await import("../common/level-store");
      await onRecharge(order.userId, order.coins).catch(() => undefined);
      return { alreadyPaid: false as const, coins: order.coins };
    } finally {
      await release();
    }
  }

  async paymentCallback(provider: string, payload: unknown) {
    const verified = await this.payment.verifyCallback(provider, payload);
    const orderId = verified.orderId;
    if (!orderId) throw new BizException(ErrorCode.PAYMENT_VERIFY_FAILED, "订单号缺失");
    // 回调的通道必须和下单的通道一致：用 A 通道的签名给 B 通道的订单入账，一律不认
    const order = await getPaymentOrder(orderId);
    if (!order) throw new BizException(ErrorCode.NOT_FOUND, "订单不存在", 404);
    if (order.status !== "paid" && order.provider !== provider) {
      throw new BizException(ErrorCode.PAYMENT_VERIFY_FAILED, "订单与支付通道不一致");
    }

    const r = await this.creditOrder(orderId, verified.providerTradeNo, verified.amount);
    if (r.alreadyPaid) {
      return { code: ErrorCode.ORDER_ALREADY_PAID, message: "already paid" };
    }
    return { ok: true };
  }

  /** 用户主动同步订单：向渠道查单，已支付则入账 */
  async syncOrder(userId: string, orderId: string) {
    const order = await getPaymentOrder(orderId);
    if (!order) throw new BizException(ErrorCode.NOT_FOUND, "订单不存在", 404);
    if (order.userId !== userId) throw new BizException(ErrorCode.FORBIDDEN, "无权操作该订单", 403);
    if (order.status === "paid") return { status: "paid", coins: order.coins };

    const status = await this.payment.queryOrder(order.provider, orderId);
    if (status !== "paid") return { status: order.status };

    const r = await this.creditOrder(orderId, `sync_${order.provider}`);
    return { status: "paid", coins: r.coins };
  }

  /** 管理员手动补单 / 收款码核账通过：跳过网关验签直接入账 */
  async adminCompleteOrder(orderId: string, adminId?: string) {
    const r = await this.creditOrder(orderId, adminId ? `admin_${adminId}` : "admin_manual");
    if (r.alreadyPaid) {
      throw new BizException(ErrorCode.ORDER_ALREADY_PAID, "订单已是已支付状态");
    }
    // 记下审核人 / 审核时间（后台订单页要显示是谁补的单；网关回调入账没有人工审核，不写）
    if (adminId) await setPaymentOrderStatus(orderId, "paid", { reviewedBy: adminId });
    return { ok: true, coins: r.coins };
  }

  /** 管理员驳回（收款码核对不通过 / 未收到款） */
  async adminRejectOrder(orderId: string, adminId: string) {
    const order = await getPaymentOrder(orderId);
    if (!order) throw new BizException(ErrorCode.NOT_FOUND, "订单不存在", 404);
    if (order.status === "paid") {
      throw new BizException(ErrorCode.ORDER_ALREADY_PAID, "订单已入账，无法驳回");
    }
    await setPaymentOrderStatus(orderId, "failed", { reviewedBy: adminId });
    return { ok: true };
  }

  /**
   * 提现申请。amount 是「币」；法币金额按当前充值比例（1 元 = rate 币）换算后随申请留存，
   * 之后改比例不影响已有申请的审核与打款。
   * 可选风控（后台配置，默认关闭）：
   *   - withdraw_recharge_cooldown_hours：最近 N 小时充值的币不可提现（防「盗刷充值 → 立即提现」）
   *   - withdraw_daily_limit：24 小时内累计提现上限（币）
   */
  async requestWithdrawal(userId: string, amount: number) {
    const cfg = await this.system.getConfig();
    const min = Number(cfg.min_withdrawal ?? 10);
    const feeRate = Number(cfg.withdrawal_fee ?? 20);
    const rate = Math.floor(Number(cfg.gift_coin_ratio ?? 100));
    if (!Number.isFinite(amount) || amount < min) {
      throw new BizException(
        ErrorCode.WITHDRAW_BELOW_MIN,
        `最低提现 ${min} ${cfg.currency_name ?? "星币"}`,
      );
    }
    if (!Number.isInteger(amount)) {
      // 币为整数账本（BIGINT）：小数金额在冻结/退款换算时会丢分，入口直接拒绝
      throw new BizException(ErrorCode.INVALID_AMOUNT, "提现金额需为整数");
    }
    if (!Number.isFinite(rate) || rate <= 0) {
      throw new BizException(ErrorCode.INVALID_AMOUNT, "提现暂不可用，请稍后再试");
    }
    // 整数运算后向下取整：既不会因浮点误差多付，也保证「币 → 分」不出现半个分
    const amountFen = Math.floor((amount * 100) / rate);
    if (amountFen <= 0) {
      throw new BizException(
        ErrorCode.INVALID_AMOUNT,
        `提现金额过小：按 1 元 = ${rate} 币折算后不足 0.01 元`,
      );
    }
    const feeFen = Math.round((amountFen * feeRate) / 100);
    const netFen = amountFen - feeFen;
    const cooldownHours = Math.max(0, Number(cfg.withdraw_recharge_cooldown_hours ?? 0) || 0);
    const dailyLimit = Math.max(0, Number(cfg.withdraw_daily_limit ?? 0) || 0);

    // 钱包行预建在事务外（幂等 UPSERT）
    await q(
      `INSERT INTO wallets (user_id, coins, frozen_coins, total_recharged, total_withdrawn, total_received, updated_at)
       VALUES (?, 0, 0, 0, 0, 0, ?) ON DUPLICATE KEY UPDATE user_id = user_id`,
      [userId, Date.now()],
    );

    // L2：同一事务内 SELECT ... FOR UPDATE 锁钱包行再校验+扣款+冻结+写申请，
    // 并发双提现不再依赖 CHECK 约束抛 500，而是干净地拒绝第二笔（余额不足）。
    const id = await tx(async (conn) => {
      const now = Date.now();
      const rows = (await conn.query("SELECT coins FROM wallets WHERE user_id = ? LIMIT 1 FOR UPDATE", [
        userId,
      ])) as unknown as [{ coins: string | number }[]];
      const balance = Number(rows[0][0]?.coins ?? 0);
      if (balance < amount) {
        throw new BizException(ErrorCode.INSUFFICIENT_BALANCE, "余额不足");
      }
      if (cooldownHours > 0) {
        const [recent] = (await conn.query(
          `SELECT COALESCE(SUM(amount), 0) AS s FROM wallet_transactions
            WHERE user_id = ? AND type = 'recharge' AND amount > 0 AND created_at >= ?`,
          [userId, now - cooldownHours * 3_600_000],
        )) as unknown as [{ s: string | number }[]];
        const recentCoins = Number(recent[0]?.s ?? 0);
        if (amount > balance - recentCoins) {
          throw new BizException(
            ErrorCode.INVALID_AMOUNT,
            `最近 ${cooldownHours} 小时内充值的币暂不可提现（当前可提 ${Math.max(0, balance - recentCoins)}）`,
          );
        }
      }
      if (dailyLimit > 0) {
        const [used] = (await conn.query(
          `SELECT COALESCE(SUM(coins), 0) AS s FROM withdrawals
            WHERE user_id = ? AND status IN ('pending','processing','completed') AND created_at >= ?`,
          [userId, now - 86_400_000],
        )) as unknown as [{ s: string | number }[]];
        const usedCoins = Number(used[0]?.s ?? 0);
        if (usedCoins + amount > dailyLimit) {
          throw new BizException(
            ErrorCode.INVALID_AMOUNT,
            `已超过 24 小时提现上限 ${dailyLimit}（已申请 ${usedCoins}）`,
          );
        }
      }
      await conn.execute(
        `UPDATE wallets SET coins = coins - ?, frozen_coins = frozen_coins + ?, updated_at = ? WHERE user_id = ?`,
        [amount, amount, now, userId],
      );
      const wdId = genId("wd_");
      await conn.execute(
        `INSERT INTO withdrawals (id, user_id, amount_fen, fee_fen, net_fen, coins, coin_rate, status, account_info, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, 'pending', NULL, ?, ?)`,
        [wdId, userId, amountFen, feeFen, netFen, amount, rate, now, now],
      );
      return wdId;
    });
    return { id };
  }

  /**
   * 审核提现。通过 → 解冻并计入累计提现、记一笔流水、（接入支付通道后）打款；
   * 拒绝 → 把冻结的币退回可用余额。
   * 钱包变动、流水、申请状态在同一个事务里完成，中途失败整体回滚（旧实现分三步非原子）。
   * 解冻 / 退回按申请时冻结的「币数」算，而不是法币金额——旧实现用元去解冻币，
   * 充值比例 ≠ 1 时被拒绝的用户会被吞币。
   */
  async adminProcessWithdrawal(id: string, action: "approve" | "reject", adminId: string) {
    const release = await acquireLock(`withdrawal:${id}`, 15000);
    if (!release) throw new BizException(ErrorCode.INTERNAL, "系统繁忙");
    let paidUserId: string | null = null;
    let paidYuan = 0;
    try {
      await tx(async (conn) => {
        const [rows] = (await conn.query("SELECT * FROM withdrawals WHERE id = ? LIMIT 1 FOR UPDATE", [
          id,
        ])) as unknown as [
          {
            id: string;
            user_id: string;
            amount_fen: string | number;
            net_fen: string | number;
            coins: string | number | null;
            status: string;
          }[],
        ];
        const wd = rows[0];
        if (!wd) throw new BizException(ErrorCode.NOT_FOUND, "提现申请不存在");
        if (wd.status !== "pending") throw new BizException(ErrorCode.INVALID_AMOUNT, "该申请已处理");
        const coins = withdrawalCoins(wd);
        const now = Date.now();
        const status: WithdrawalStatus = action === "approve" ? "completed" : "rejected";

        await conn.execute(
          `INSERT INTO wallets (user_id, coins, frozen_coins, total_recharged, total_withdrawn, total_received, updated_at)
           VALUES (?, 0, 0, 0, 0, 0, ?) ON DUPLICATE KEY UPDATE user_id = user_id`,
          [wd.user_id, now],
        );
        const [bal] = (await conn.query("SELECT coins FROM wallets WHERE user_id = ? LIMIT 1 FOR UPDATE", [
          wd.user_id,
        ])) as unknown as [{ coins: string | number }[]];
        const coinsNow = Number(bal[0]?.coins ?? 0);

        if (action === "approve") {
          await conn.execute(
            `UPDATE wallets SET frozen_coins = frozen_coins - ?, total_withdrawn = total_withdrawn + ?, updated_at = ?
              WHERE user_id = ?`,
            [coins, coins, now, wd.user_id],
          );
          await conn.execute(
            `INSERT INTO wallet_transactions (id, user_id, type, amount, balance_after, ref_id, meta, created_at)
             VALUES (?, ?, 'withdrawal', ?, ?, ?, ?, ?)`,
            [genId("tx_"), wd.user_id, coins, coinsNow, id, `提现 ${id}`, now],
          );
          paidUserId = wd.user_id;
          paidYuan = Number(wd.net_fen) / 100;
        } else {
          await conn.execute(
            `UPDATE wallets SET frozen_coins = frozen_coins - ?, coins = coins + ?, updated_at = ?
              WHERE user_id = ?`,
            [coins, coins, now, wd.user_id],
          );
        }
        await conn.execute(
          `UPDATE withdrawals SET status = ?, reviewed_by = ?, reviewed_at = ?, updated_at = ? WHERE id = ?`,
          [status, adminId, now, now, id],
        );
      });
      // 状态落定后再打款：打款通道失败时申请已是「已完成」，由财务通道侧对账，不会重复放款
      if (paidUserId) await this.callDistributeApi(paidUserId, paidYuan);
      return { ok: true, status: action === "approve" ? "completed" : "rejected" };
    } finally {
      await release();
    }
  }

  async listWithdrawalsByStatus(status: string) {
    return listWithdrawals(status as WithdrawalStatus, 100);
  }

  private async callDistributeApi(userId: string, amount: number): Promise<void> {
    // LPay 提现分发（P3 接入真实接口）
    void userId;
    void amount;
  }
}
