import { createHash, timingSafeEqual } from "crypto";
import type { PaymentOrderStatus, PaymentProvider, PayResult, VerifiedPayment } from "@starlive/shared";
import { BizException } from "../../common/errors";
import { getAppBaseUrl } from "../../common/runtime-config";
import { config } from "../../config/config";
import { ERR_CALLBACK_IGNORED, asCallback } from "../common";

const CREATE_PATH = "/api/pay/create";
const QUERY_PATH = "/api/pay/query";
const REQUEST_TIMEOUT_MS = 20_000;
const QUERY_TIMEOUT_MS = 8_000;

interface LocalPayConfig {
  apiBase: string;
  secret: string;
  channelCode: string;
  apiKey: string;
  notifyUrl: string;
}

/** 定长时间比较，不按字符提前返回 */
function safeEqual(a: string, b: string): boolean {
  const ba = Buffer.from(a, "utf8");
  const bb = Buffer.from(b, "utf8");
  return ba.length === bb.length && timingSafeEqual(ba, bb);
}

/**
 * 本地支付接口（pay-local-api）的签名规则，与上游文档一致：
 * 剔除 sign / 空值 → 参数名 ASCII 升序 → k=v&... 末尾 &商户密钥 → MD5 大写。
 * 注意：和 daxigua 现有彩虹易支付（epay）的签名规则不同，两套不能混用。
 */
function localPaySign(params: Record<string, unknown>, secret: string): string {
  const pairs = Object.entries(params)
    .filter(([key]) => key !== "sign")
    .filter(([, value]) => value !== undefined && value !== null && String(value) !== "")
    .map(([key, value]) => [key, String(value)] as const)
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  const raw = pairs.map(([key, value]) => `${key}=${value}`).join("&");
  const source = raw ? `${raw}&${secret}` : secret;
  return createHash("md5").update(source, "utf8").digest("hex").toUpperCase();
}

function isPrivateHost(hostname: string): boolean {
  const host = hostname.toLowerCase().replace(/^\[|\]$/g, "");
  return (
    host === "localhost" ||
    host.endsWith(".localhost") ||
    host === "0.0.0.0" ||
    host === "::" ||
    host === "::1" ||
    host.startsWith("127.") ||
    host.startsWith("10.") ||
    host.startsWith("192.168.") ||
    host.startsWith("169.254.") ||
    /^172\.(1[6-9]|2\d|3[01])\./.test(host)
  );
}

/** 回调地址必须是公网可达的 http(s) 地址；生产环境强制 https 且不能是本机 / 内网 */
function assertNotifyUrl(raw: string): string {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new BizException(5000, "本地支付回调地址不是合法 URL");
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    throw new BizException(5000, "本地支付回调地址只支持 http:// 或 https://");
  }
  if (url.username || url.password) {
    throw new BizException(5000, "本地支付回调地址不允许包含用户名或密码");
  }
  if (url.search || url.hash || raw.includes("?") || raw.includes("#")) {
    throw new BizException(5000, "本地支付回调地址不允许携带查询参数或锚点");
  }
  // Caddy / nginx 都只精确匹配 /api/pay/notify；配置里多写一个结尾 / 也能正常工作
  if (url.pathname.replace(/\/+$/, "") === "/api/pay/notify") {
    url.pathname = "/api/pay/notify";
  }
  if (process.env.NODE_ENV === "production") {
    if (url.protocol !== "https:") {
      throw new BizException(5000, "生产环境的本地支付回调地址必须使用 https://");
    }
    if (isPrivateHost(url.hostname)) {
      throw new BizException(5000, "本地支付回调地址必须是公网可访问的域名或 IP");
    }
  }
  return url.toString();
}

function responseMessage(data: Record<string, unknown>): string {
  for (const field of ["errMsg", "message", "error"]) {
    const value = data[field];
    if (typeof value === "string" && value.trim()) return value.trim();
  }
  return "";
}

export class LocalPayProvider implements PaymentProvider {
  readonly name = "localpay";

  async isConfigured(): Promise<boolean> {
    return Boolean(
      (config.localpayApiBase || "").trim() &&
        (config.localpayMid || "").trim() &&
        (config.localpaySecret || "").trim() &&
        (config.localpayChannelCode || "").trim() &&
        (config.localpayApiKey || "").trim(),
    );
  }

  private loadConfig(): LocalPayConfig {
    const apiBase = (config.localpayApiBase || "").trim().replace(/\/+$/, "");
    const secret = (config.localpaySecret || "").trim();
    const channelCode = (config.localpayChannelCode || "").trim();
    const apiKey = (config.localpayApiKey || "").trim();
    const mid = (config.localpayMid || "").trim();
    if (!apiBase || !mid || !secret || !channelCode || !apiKey) {
      throw new BizException(
        5000,
        "本地支付接口暂未开通，请先在 .env 配置 LOCALPAY_MID / LOCALPAY_SECRET / LOCALPAY_CHANNEL_CODE / LOCALPAY_API_KEY",
      );
    }
    let parsed: URL;
    try {
      parsed = new URL(apiBase);
    } catch {
      throw new BizException(5000, "LOCALPAY_API_BASE 不是合法 URL");
    }
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
      throw new BizException(5000, "LOCALPAY_API_BASE 只支持 http:// 或 https://");
    }
    return { apiBase, secret, channelCode, apiKey, notifyUrl: (config.localpayNotifyUrl || "").trim() };
  }

  /** 上游异步回调地址：显式配置优先，否则用站点对外地址生成；必须 HTTPS 且公网可达 */
  private async resolveNotifyUrl(cfg: LocalPayConfig): Promise<string> {
    if (cfg.notifyUrl) return assertNotifyUrl(cfg.notifyUrl);
    const base = (await getAppBaseUrl()).trim().replace(/\/+$/, "");
    if (!base) {
      throw new BizException(
        5000,
        "无法生成支付回调地址：请配置 LOCALPAY_NOTIFY_URL，或在后台「站点与 OAuth 登录」填写站点对外地址",
      );
    }
    return assertNotifyUrl(`${base}/api/pay/notify`);
  }

  private async request(
    cfg: LocalPayConfig,
    pathname: string,
    body: Record<string, string>,
    timeoutMs: number,
  ): Promise<Record<string, unknown>> {
    let response: { ok: boolean; status: number; text(): Promise<string> };
    try {
      response = await fetch(`${cfg.apiBase}${pathname}`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json; charset=utf-8",
          Accept: "application/json",
          "X-API-Key": cfg.apiKey,
        },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(timeoutMs),
      });
    } catch (error) {
      const name = error instanceof Error ? error.name : "";
      if (name === "AbortError" || name === "TimeoutError") {
        throw new BizException(5000, "本地支付接口请求超时");
      }
      throw new BizException(5000, "无法连接本地支付接口，请确认 pay-local-api 已启动");
    }

    const text = await response.text();
    let payload: unknown;
    try {
      payload = JSON.parse(text);
    } catch {
      throw new BizException(5000, `本地支付接口返回了非 JSON 内容（HTTP ${response.status}）`);
    }
    if (!payload || typeof payload !== "object" || Array.isArray(payload)) {
      throw new BizException(5000, "本地支付接口返回格式不正确");
    }
    const data = payload as Record<string, unknown>;
    if (!response.ok) {
      const message = responseMessage(data);
      throw new BizException(
        5000,
        `本地支付接口返回异常（HTTP ${response.status}）${message ? `：${message}` : ""}`,
      );
    }
    return data;
  }

  async createOrder(order: {
    orderId: string;
    amount: number;
    coins: number;
    subject: string;
  }): Promise<PayResult> {
    const cfg = this.loadConfig();
    const notifyUrl = await this.resolveNotifyUrl(cfg);
    const base = (await getAppBaseUrl()).trim().replace(/\/+$/, "");

    const body: Record<string, string> = {
      merOrderTid: order.orderId,
      money: order.amount.toFixed(2),
      channelCode: cfg.channelCode,
      notifyUrl,
    };
    if (base) {
      body.returnUrl = `${base}/recharge?order=${encodeURIComponent(order.orderId)}`;
    }

    const data = await this.request(cfg, CREATE_PATH, body, REQUEST_TIMEOUT_MS);
    if (Number(data.status) !== 0) {
      const message = responseMessage(data);
      throw new BizException(5000, `本地支付下单失败${message ? `：${message}` : ""}`);
    }
    const result =
      data.result && typeof data.result === "object" && !Array.isArray(data.result)
        ? (data.result as Record<string, unknown>)
        : {};
    const payUrl = typeof result.payUrl === "string" ? result.payUrl.trim() : "";
    if (!payUrl) {
      throw new BizException(5000, "本地支付接口未返回支付链接 payUrl");
    }
    try {
      const parsed = new URL(payUrl);
      if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
        throw new Error("protocol");
      }
    } catch {
      throw new BizException(5000, "本地支付接口返回的支付链接不合法");
    }
    return {
      type: "url",
      payload: payUrl,
      providerRef: typeof result.tid === "string" ? result.tid : "",
    };
  }

  async verifyCallback(payload: unknown): Promise<VerifiedPayment> {
    const cfg = this.loadConfig();
    const { body } = asCallback(payload);

    const receivedSign = typeof body.sign === "string" ? body.sign.trim().toUpperCase() : "";
    if (!/^[0-9A-F]{32}$/.test(receivedSign)) {
      throw new BizException(5001, "本地支付回调签名缺失或格式错误");
    }
    const expected = localPaySign(body, cfg.secret);
    if (!safeEqual(receivedSign, expected)) {
      throw new BizException(5001, "本地支付回调验签失败");
    }
    if (body.mid !== undefined && String(body.mid) !== (config.localpayMid || "").trim()) {
      throw new BizException(5001, "本地支付回调商户号不匹配");
    }
    const status = Number(body.status);
    if (status !== 1) {
      // 非成功状态不入账，但按网关约定应答已收到，避免上游无意义重试
      throw new BizException(ERR_CALLBACK_IGNORED, `本地支付交易未成功：${String(body.status ?? "(缺状态)")}`);
    }
    const orderId = typeof body.merOrderTid === "string" ? body.merOrderTid.trim() : "";
    if (!orderId) throw new BizException(5001, "本地支付回调缺少订单号");
    const amount = Number(body.money);
    if (!Number.isFinite(amount)) throw new BizException(5001, "本地支付回调金额无效");
    const providerTradeNo = typeof body.tid === "string" ? body.tid.trim() : "";
    if (!providerTradeNo) throw new BizException(5001, "本地支付回调缺少网关交易号");
    return { orderId, amount, providerTradeNo };
  }

  /** 主动查单：pay-local-api 的 QueryPayOrder 透传上游结果，失败时保守返回 pending */
  async queryOrder(orderId: string): Promise<PaymentOrderStatus> {
    try {
      const cfg = this.loadConfig();
      const data = await this.request(cfg, QUERY_PATH, { merOrderTid: orderId }, QUERY_TIMEOUT_MS);
      if (Number(data.status) !== 0) return "pending";
      const result =
        data.result && typeof data.result === "object" && !Array.isArray(data.result)
          ? (data.result as Record<string, unknown>)
          : {};
      return Number(result.payOrderStatus) === 1 ? "paid" : "pending";
    } catch {
      return "pending";
    }
  }

  async refund(): Promise<void> {
    throw new BizException(5000, "本地支付接口不支持接口退款，请在支付平台后台操作");
  }
}
