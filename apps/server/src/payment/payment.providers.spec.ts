import { describe, expect, it, vi } from "vitest";
import { createHash, createSign, generateKeyPairSync } from "node:crypto";

/**
 * 支付网关验签函数正确性（本地 RSA 密钥对自签自验，不依赖真实商户密钥）：
 *   epay：MD5(key 排序拼接) —— 正确签名过、错签拒、漏签拒、trade_status 非成功拒
 *   alipay：RSA2(SHA256) —— 正确签名过、篡改参数拒、app_id 不匹配拒、交易状态处理
 *   伪造 provider 名 → PaymentService.get 抛错（绝不能静默回退）
 *
 * config.ts 在模块加载时把 process.env 快照进 config 对象，测试中改 env 无效，
 * 因此 mock 掉 ./config/config（可变对象，用例内直接改字段），
 * 并 mock ./common/redis（gatewayConfig 的 Redis 优先层返回空 → 走 config 兜底）。
 */
const cfg = vi.hoisted(() => ({
  appBaseUrl: "http://localhost:3000",
  epayPid: "",
  epayKey: "",
  epayGateway: "",
  alipayAppId: "",
  alipayPrivateKey: "",
  alipayPublicKey: "",
  alipayGateway: "https://openapi.alipay.com/gateway.do",
  wechatAppId: "",
  wechatMchId: "",
  wechatApiV3Key: "",
  wechatSerialNo: "",
  wechatPrivateKey: "",
  stripeSecretKey: "",
  stripeWebhookSecret: "",
  stripeCurrency: "usd",
  paymentMockEnabled: false,
  oauthProviderName: "",
  oauthClientId: "",
  oauthClientSecret: "",
  oauthRedirectUri: "",
  oauthAuthUrl: "",
  oauthTokenUrl: "",
  oauthUserInfoUrl: "",
  streamProvider: "selfhosted",
  muxTokenId: "",
  muxTokenSecret: "",
}));

vi.mock("../config/config", () => ({ config: cfg }));

vi.mock("../common/redis", () => ({
  redis: vi.fn(() => ({
    hget: vi.fn(async () => null),
    hgetall: vi.fn(async () => ({})),
  })),
}));

import { EpayProvider } from "./providers/epay";
import { AlipayProvider } from "./providers/alipay";
import { PaymentService } from "./payment.service";

/** 生成一对本地 RSA 密钥（应用私钥 + 支付宝公钥的角色分配：同一对自签自验） */
const { privateKey, publicKey } = generateKeyPairSync("rsa", {
  modulusLength: 2048,
  publicKeyEncoding: { type: "spki", format: "pem" },
  privateKeyEncoding: { type: "pkcs8", format: "pem" },
});

/** 与易支付官方约定一致：剔除 sign/sign_type 后按 key 升序 k=v&...+key 再 MD5 */
function epaySignClient(params: Record<string, string>, key: string): string {
  const raw =
    Object.entries(params)
      .filter(([k]) => k !== "sign" && k !== "sign_type")
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([k, v]) => `${k}=${v}`)
      .join("&") + key;
  return createHash("md5").update(raw).digest("hex");
}

const EPAY = { pid: "20260001", key: "test_epay_key_secret", gateway: "https://epay.example.com" };

async function makeEpay(): Promise<EpayProvider> {
  cfg.epayPid = EPAY.pid;
  cfg.epayKey = EPAY.key;
  cfg.epayGateway = EPAY.gateway;
  return new EpayProvider();
}

async function makeAlipay(appId = "202611220001"): Promise<AlipayProvider> {
  cfg.alipayAppId = appId;
  cfg.alipayPrivateKey = privateKey;
  cfg.alipayPublicKey = publicKey; // 自签自验：验签公钥=签名私钥配对
  cfg.alipayGateway = "https://openapi.alipay.com/gateway.do";
  return new AlipayProvider();
}

describe("epay MD5 验签", () => {
  it("正确签名的异步通知 → 通过并解析订单号/金额", async () => {
    const p = await makeEpay();
    const params: Record<string, string> = {
      pid: EPAY.pid,
      trade_no: "GW20261115001",
      out_trade_no: "ord_epay_ok",
      type: "alipay",
      name: "充值 100 星币",
      money: "10.00",
      trade_status: "TRADE_SUCCESS",
      sign_type: "MD5",
    };
    params.sign = epaySignClient(params, EPAY.key);

    const v = await p.verifyCallback({ body: params, rawBody: "", headers: {} });
    expect(v).toEqual({ orderId: "ord_epay_ok", amount: 10, providerTradeNo: "GW20261115001" });
  });

  it("错误签名（篡改金额后重用旧 sign）→ 拒绝", async () => {
    const p = await makeEpay();
    const params: Record<string, string> = {
      out_trade_no: "ord_epay_bad",
      money: "10.00",
      trade_status: "TRADE_SUCCESS",
      trade_no: "GW1",
      sign_type: "MD5",
    };
    params.sign = epaySignClient(params, EPAY.key);
    params.money = "0.01"; // 篡改

    await expect(p.verifyCallback({ body: params, rawBody: "", headers: {} })).rejects.toMatchObject({
      code: 5001,
    });
  });

  it("伪造签名（攻击者不知道 key）→ 拒绝", async () => {
    const p = await makeEpay();
    const params = { out_trade_no: "ord_x", money: "1.00", trade_status: "TRADE_SUCCESS", sign: "deadbeef" };
    await expect(p.verifyCallback({ body: params, rawBody: "", headers: {} })).rejects.toMatchObject({
      code: 5001,
    });
  });

  it("缺少 sign → 拒绝", async () => {
    const p = await makeEpay();
    const params = { out_trade_no: "ord_x", money: "1.00", trade_status: "TRADE_SUCCESS" };
    await expect(p.verifyCallback({ body: params, rawBody: "", headers: {} })).rejects.toMatchObject({
      code: 5001,
    });
  });

  it("trade_status 非 TRADE_SUCCESS → 拒绝", async () => {
    const p = await makeEpay();
    const params: Record<string, string> = {
      out_trade_no: "ord_refund",
      money: "10.00",
      trade_status: "TRADE_CLOSED",
      sign_type: "MD5",
    };
    params.sign = epaySignClient(params, EPAY.key);
    await expect(p.verifyCallback({ body: params, rawBody: "", headers: {} })).rejects.toMatchObject({
      code: 5001,
    });
  });

  it("下单参数含正确的 MD5 签名（客户端可用同 key 重算验证）", async () => {
    const p = await makeEpay();
    const r = await p.createOrder({ orderId: "ord_new", amount: 10, coins: 1000, subject: "充值" });
    expect(r.type).toBe("form");
    // 从表单 HTML 提取参数并重算签名
    const m = [...(r.payload as string).matchAll(/name="([^"]+)" value="([^"]*)"/g)];
    const form = Object.fromEntries(m.map(([_, k, v]) => [k, v])) as Record<string, string>;
    expect(form.out_trade_no).toBe("ord_new");
    expect(form.notify_url).toContain("/api/payment/callback/epay");
    expect(form.sign).toBe(epaySignClient(form, EPAY.key));
  });
});

describe("alipay RSA2 验签（本地密钥对自签自验）", () => {
  it("正确签名的异步通知 → 通过并解析（金额/app_id/订单号）", async () => {
    const p = await makeAlipay();
    const params: Record<string, string> = {
      app_id: "202611220001",
      trade_no: "202611152200140001",
      out_trade_no: "ord_ali_ok",
      total_amount: "10.00",
      trade_status: "TRADE_SUCCESS",
      sign_type: "RSA2",
      charset: "utf-8",
      notify_type: "trade_status_sync",
    };
    params.sign = createSign("RSA-SHA256")
      .update(
        Object.entries(params)
          .filter(([k, v]) => k !== "sign" && k !== "sign_type" && v !== "")
          .sort(([a], [b]) => a.localeCompare(b))
          .map(([k, v]) => `${k}=${v}`)
          .join("&"),
        "utf8",
      )
      .sign(privateKey, "base64");

    const v = await p.verifyCallback({ body: params, rawBody: "", headers: {} });
    expect(v).toEqual({ orderId: "ord_ali_ok", amount: 10, providerTradeNo: "202611152200140001" });
  });

  it("篡改参数（金额 10.00→0.01）→ 验签拒绝", async () => {
    const p = await makeAlipay();
    const params: Record<string, string> = {
      app_id: "202611220001",
      out_trade_no: "ord_ali_bad",
      total_amount: "10.00",
      trade_status: "TRADE_SUCCESS",
    };
    params.sign = createSign("RSA-SHA256")
      .update("app_id=202611220001&out_trade_no=ord_ali_bad&total_amount=10.00&trade_status=TRADE_SUCCESS", "utf8")
      .sign(privateKey, "base64");
    params.total_amount = "0.01";

    await expect(p.verifyCallback({ body: params, rawBody: "", headers: {} })).rejects.toMatchObject({
      code: 5001,
    });
  });

  it("app_id 不匹配（别的应用的通知重放）→ 拒绝", async () => {
    const p = await makeAlipay("202611220001");
    const params: Record<string, string> = {
      app_id: "9999999999999", // 与配置不符
      out_trade_no: "ord_ali_app",
      total_amount: "10.00",
      trade_status: "TRADE_SUCCESS",
    };
    params.sign = createSign("RSA-SHA256")
      .update("app_id=9999999999999&out_trade_no=ord_ali_app&total_amount=10.00&trade_status=TRADE_SUCCESS", "utf8")
      .sign(privateKey, "base64");

    await expect(p.verifyCallback({ body: params, rawBody: "", headers: {} })).rejects.toMatchObject({
      code: 5001,
    });
  });

  it("trade_status=TRADE_CLOSED → 5102（回调忽略，应答 success 防重试风暴）", async () => {
    const p = await makeAlipay();
    const params: Record<string, string> = {
      app_id: "202611220001",
      out_trade_no: "ord_closed",
      total_amount: "10.00",
      trade_status: "TRADE_CLOSED",
    };
    params.sign = createSign("RSA-SHA256")
      .update("app_id=202611220001&out_trade_no=ord_closed&total_amount=10.00&trade_status=TRADE_CLOSED", "utf8")
      .sign(privateKey, "base64");

    await expect(p.verifyCallback({ body: params, rawBody: "", headers: {} })).rejects.toMatchObject({
      code: 5102,
    });
  });

  it("RSA 私钥无效 → 下单抛业务错误（不 crash）", async () => {
    cfg.alipayAppId = "202611220001";
    cfg.alipayPrivateKey = "not-a-valid-key";
    cfg.alipayPublicKey = publicKey;
    const p = new AlipayProvider();
    await expect(p.createOrder({ orderId: "ord_k", amount: 1, coins: 100, subject: "s" })).rejects.toThrow(
      /私钥无效/,
    );
  });
});

describe("未知/伪造 provider", () => {
  it("伪造 provider 名回调 → 抛错而非静默入账", async () => {
    cfg.epayPid = EPAY.pid;
    cfg.epayKey = EPAY.key;
    cfg.epayGateway = EPAY.gateway;
    const svc = new PaymentService();
    // 未注册的名字（mock 未开启、stripe 未配置但已注册——用完全虚构的名字）
    expect(() => svc.get("attacker")).toThrow(/未知支付网关/);
    expect(() => svc.get("../epay")).toThrow(/未知支付网关/);
    // manual verifyCallback 必须拒绝（没有回调渠道）
    await expect(svc.verifyCallback("manual", { body: {} })).rejects.toThrow();
  });
});
