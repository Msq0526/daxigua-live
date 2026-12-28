import { api, serverNow } from "./client";

/* ---------------- 充值（对齐 Web Recharge：/payment/*） ---------------- */

/**
 * create-order 返回的渠道支付参数。
 * epay / alipay = form（自动提交的表单）、stripe / mock = url（跳转链接）、wechat = qrcode（微信 Native code_url）；
 * manual 也是 qrcode，但 payload 是一段 JSON（收款码信息，见 parseManualInfo）——所以分不清类型时要先看通道。
 */
export interface PayResult {
  type: string;
  payload: string;
}

/** POST /payment/create-order 的返回 */
export interface CreateOrderResult {
  orderId: string;
  /** 金额（元） */
  amount: number;
  coins: number;
  /** 转账备注码：收款码渠道转账时填在备注里，管理员按它核对到账 */
  remarkCode: string;
  payResult?: PayResult;
}

/** GET /payment/orders 的返回项（服务端 WalletService.myOrders，按下单时间倒序） */
export interface PaymentOrder {
  orderId: string;
  /** 金额（元） */
  amount: number;
  coins: number;
  /** 通道 id */
  provider: string;
  /** pending 待支付 / pending_review 待核对 / paid 已完成 / failed 已驳回 / refunded 已退款 / expired 已过期 */
  status: string;
  remarkCode: string;
  /** 下单时间（毫秒时间戳） */
  createdAt: number;
  reviewedAt?: number;
  paidAt?: number;
}

/** 收款码下单返回的 payResult.payload 解析后的内容（服务端 ManualProvider.createOrder） */
export interface ManualPayInfo {
  orderId: string;
  remarkCode: string;
  amount: number;
  coins: number;
  /** 支付宝 / 微信收款码图片地址（后台「收款码」里当前启用的那张，站内相对路径；没上传的是空串） */
  qrAlipay: string;
  qrWechat: string;
  /** 转账提示（后台配置） */
  tip: string;
  currencyName: string;
}

/**
 * 收款码面板用的信息：解析下单返回的 payload（一段 JSON 字符串）。
 * 订单号 / 备注码 / 金额 / 币数以下单返回的为准；payload 解析不出来（老版本服务端、格式变了）时
 * 收款码和提示留空，面板照样能凭订单号提交核对。
 */
export function parseManualInfo(r: CreateOrderResult): ManualPayInfo {
  let parsed: Partial<ManualPayInfo> = {};
  try {
    const v: unknown = JSON.parse(r.payResult?.payload ?? "");
    if (v && typeof v === "object") parsed = v as Partial<ManualPayInfo>;
  } catch {
    /* payload 不是 JSON：按没带收款码处理 */
  }
  const text = (s: unknown): string => (typeof s === "string" ? s : "");
  return {
    orderId: r.orderId,
    remarkCode: r.remarkCode || text(parsed.remarkCode),
    amount: r.amount,
    coins: r.coins,
    qrAlipay: text(parsed.qrAlipay),
    qrWechat: text(parsed.qrWechat),
    tip: text(parsed.tip),
    currencyName: text(parsed.currencyName),
  };
}

/**
 * 默认选哪个通道：当前选的还在可用列表里就保持不变；否则优先「收款码」，再否则取服务端给的第一个
 * （跟网页一致）。一个通道都没有时返回空串，界面据此禁用下单。
 */
export function pickProvider(available: string[], current: string): string {
  if (current && available.includes(current)) return current;
  return available.includes("manual") ? "manual" : (available[0] ?? "");
}

/** 通道显示名：/payment/providers 只返回 id，名字对照 Web Recharge 的 PROVIDER_META；没见过的 id 原样显示 */
const PROVIDER_LABEL: Record<string, string> = {
  epay: "易支付",
  localpay: "易支付（本地接口）",
  alipay: "支付宝",
  wechat: "微信支付",
  manual: "收款码",
  stripe: "Stripe",
  mock: "沙箱支付",
};

export function providerLabel(id: string): string {
  return PROVIDER_LABEL[id] ?? id;
}

/** 网关订单 / 收款码订单多久没付就作废：跟服务端 OrderExpireService 的两个值保持一致 */
const GATEWAY_TTL_MS = 30 * 60_000;
const MANUAL_TTL_MS = 120 * 60_000;

/**
 * 订单是不是已经过期。服务端每分钟才把超时的订单标成 expired 一次，刚过时限的订单还会以 pending 发下来，
 * 所以除了看状态，再按下单时间判一次（用服务器时间，设备时钟不准也不影响）——
 * 免得用户对着一张已经付不了的订单转账。只对「待支付」的订单生效，待核对 / 已完成的都不算过期。
 */
export function isOrderExpired(o: PaymentOrder, now: number = serverNow()): boolean {
  if (o.status === "expired") return true;
  if (o.status !== "pending" || !(o.createdAt > 0)) return false;
  const ttl = o.provider === "manual" ? MANUAL_TTL_MS : GATEWAY_TTL_MS;
  return now - o.createdAt > ttl;
}

/** 待转账订单：还没过期的「待支付」订单，新的在前；给了 provider 就只看这个通道的 */
export function pendingTransfers(list: PaymentOrder[], provider?: string): PaymentOrder[] {
  return list
    .filter((o) => o.status === "pending" && (provider === undefined || o.provider === provider) && !isOrderExpired(o))
    .sort((a, b) => b.createdAt - a.createdAt);
}

export const paymentApi = {
  /** 可用通道：服务端只返回「已配置且已启用」的，是 id 数组，顺序就是服务端注册通道的顺序 */
  providers: () => api.get<{ providers: string[] }>("/payment/providers"),
  /** 下单：coins 是币数（不是金额）；provider 是通道 id。通道不可用时服务端直接报错，不会留下订单 */
  createOrder: (coins: number, provider: string) =>
    api.post<CreateOrderResult>("/payment/create-order", { coins, provider }),
  /** 我的充值订单（按下单时间倒序，服务端默认给最近 20 条） */
  orders: () => api.get<PaymentOrder[]>("/payment/orders"),
  /** 收款码渠道「我已转账」：可带付款说明和截图地址，订单进入待核对，等管理员确认入账 */
  claim: (orderId: string, payerNote?: string, screenshotUrl?: string) =>
    api.post<{ status: string }>("/payment/claim", { orderId, payerNote, screenshotUrl }),
  /** 上传付款截图（收款码订单）：返回 { url }，提交核对时作为 screenshotUrl 带上 */
  uploadClaimShot: (uri: string, name: string, type: string) => {
    const form = new FormData();
    // RN 的 FormData 文件字段：{ uri, name, type }（TS 的 lib 类型没有 file 对象，按 any 传）
    form.append("file", { uri, name, type } as unknown as Blob);
    return api.postForm<{ url: string }>("/payment/claim-shot", form);
  },
  /** 网关渠道「我已支付」：向渠道查单，已支付则入账 */
  syncOrder: (orderId: string) => api.post<{ status: string; coins?: number }>("/payment/order-sync", { orderId }),
};
