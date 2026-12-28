import { beforeEach, describe, expect, it, vi } from "vitest";
import { createCipheriv, createHash, createHmac, createSign, generateKeyPairSync } from "node:crypto";

/**
 * 支付网关验签函数正确性（本地 RSA 密钥对自签自验，不依赖真实商户密钥）：
 *   epay：MD5(key 排序拼接) —— 正确签名过、错签拒、漏签拒、trade_status 非成功或缺状态都拒
 *   alipay：RSA2(SHA256) —— 正确签名过、篡改参数拒、app_id 不匹配拒、交易状态处理
 *   wechat：APIv3 密钥 AES-256-GCM 解密（解密成功即真实）+ 交易状态 / 商户号 / 应用核对
 *   stripe：HMAC-SHA256 签名 + 5 分钟时间窗 + 只有 payment_status = paid 才入账
 *   伪造 provider 名 → PaymentService.get 抛错（绝不能静默回退）
 *   下单前的通道校验：不存在 / 没启用 / 没配置 一律拒绝，对外不区分原因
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
  localpayApiBase: "http://127.0.0.1:3100",
  localpayMid: "",
  localpaySecret: "",
  localpayChannelCode: "",
  localpayApiKey: "",
  localpayNotifyUrl: "",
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

/** 后台保存的通道启用状态：payment:config:<通道> → enabled */
const redisState = vi.hoisted(() => ({ enabled: {} as Record<string, string | null> }));

vi.mock("../common/redis", () => ({
  redis: vi.fn(() => ({
    hget: vi.fn(async (key: string, field: string) => (field === "enabled" ? redisState.enabled[key] ?? null : null)),
    hgetall: vi.fn(async () => ({})),
  })),
}));

/** 站点业务配置（收款码图片存这里）：收款码通道「已配置」= 至少传过一张收款码 */
const biz = vi.hoisted(() => ({ cfg: {} as Record<string, string> }));
vi.mock("../common/config-store", () => ({
  getBizConfig: vi.fn(async () => biz.cfg),
}));

import { EpayProvider } from "./providers/epay";
import { LocalPayProvider } from "./providers/localpay";
import { AlipayProvider } from "./providers/alipay";
import { WechatProvider } from "./providers/wechat";
import { StripeProvider } from "./providers/stripe";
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

  it("没写 trade_status（等待中 / 已签名的非成功通知）→ 同样拒绝：验签通过不代表付成功", async () => {
    const p = await makeEpay();
    const params: Record<string, string> = {
      pid: EPAY.pid,
      out_trade_no: "ord_epay_nostatus",
      money: "10.00",
      trade_no: "GW2",
      sign_type: "MD5",
    };
    params.sign = epaySignClient(params, EPAY.key);
    await expect(p.verifyCallback({ body: params, rawBody: "", headers: {} })).rejects.toMatchObject({
      code: 5001,
      message: "易支付交易未成功：(缺状态)",
    });
  });

  it("签名只认原值：大小写变了 / 多一个空格都不行", async () => {
    const p = await makeEpay();
    const params: Record<string, string> = {
      pid: EPAY.pid,
      out_trade_no: "ord_epay_case",
      money: "10.00",
      trade_status: "TRADE_SUCCESS",
      trade_no: "GW3",
      sign_type: "MD5",
    };
    params.sign = epaySignClient(params, EPAY.key);
    const upper = await p.verifyCallback({ body: { ...params, sign: params.sign.toUpperCase() }, rawBody: "", headers: {} }).catch(() => "rejected");
    expect(upper).toBe("rejected");
    const padded = await p.verifyCallback({ body: { ...params, sign: `${params.sign} ` }, rawBody: "", headers: {} }).catch(() => "rejected");
    expect(padded).toBe("rejected");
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

  it("通知里的商户号不是本站的（同一平台别的商户的通知）→ 拒绝", async () => {
    const p = await makeEpay();
    const params: Record<string, string> = {
      pid: "20269999",
      out_trade_no: "ord_x",
      money: "10.00",
      trade_status: "TRADE_SUCCESS",
      trade_no: "GW9",
      sign_type: "MD5",
    };
    params.sign = epaySignClient(params, EPAY.key);
    await expect(p.verifyCallback({ body: params, rawBody: "", headers: {} })).rejects.toMatchObject({
      code: 5001,
      message: "易支付商户号不匹配",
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

/** 本地支付接口（pay-local-api）签名：剔除 sign/空值 → ASCII 排序 → &密钥 → MD5 大写 */
function localpaySignClient(params: Record<string, unknown>, secret: string): string {
  const raw = Object.entries(params)
    .filter(([k]) => k !== "sign")
    .filter(([, v]) => v !== undefined && v !== null && String(v) !== "")
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .map(([k, v]) => `${k}=${String(v)}`)
    .join("&");
  return createHash("md5").update(raw ? `${raw}&${secret}` : secret).digest("hex").toUpperCase();
}

const LOCALPAY = {
  mid: "M2026001",
  secret: "local_pay_secret",
  channelCode: "3333",
  apiKey: "local-api-key",
  notifyUrl: "https://live.example.com/api/pay/notify",
};

async function makeLocalpay(): Promise<LocalPayProvider> {
  cfg.localpayApiBase = "http://127.0.0.1:3100";
  cfg.localpayMid = LOCALPAY.mid;
  cfg.localpaySecret = LOCALPAY.secret;
  cfg.localpayChannelCode = LOCALPAY.channelCode;
  cfg.localpayApiKey = LOCALPAY.apiKey;
  cfg.localpayNotifyUrl = LOCALPAY.notifyUrl;
  return new LocalPayProvider();
}

describe("localpay 本地支付接口验签与查单", () => {
  it("正确签名的异步通知 → 通过并解析订单号/金额/网关交易号", async () => {
    const p = await makeLocalpay();
    const params: Record<string, unknown> = {
      merOrderTid: "ord_localpay_ok",
      tid: "GW20261228001",
      money: "10.00",
      status: 1,
    };
    params.sign = localpaySignClient(params, LOCALPAY.secret);
    const v = await p.verifyCallback({ body: params, rawBody: "", headers: {} });
    expect(v).toEqual({ orderId: "ord_localpay_ok", amount: 10, providerTradeNo: "GW20261228001" });
  });

  it("篡改金额 / 错密钥 / 缺签名 → 拒绝", async () => {
    const p = await makeLocalpay();
    const params: Record<string, unknown> = {
      merOrderTid: "ord_localpay_bad",
      tid: "GW20261228002",
      money: "10.00",
      status: 1,
    };
    params.sign = localpaySignClient(params, LOCALPAY.secret);
    params.money = "999.00";
    await expect(p.verifyCallback({ body: params, rawBody: "", headers: {} })).rejects.toMatchObject({
      code: 5001,
    });
    await expect(
      p.verifyCallback({ body: { ...params, sign: "0".repeat(32) }, rawBody: "", headers: {} }),
    ).rejects.toMatchObject({ code: 5001 });
    await expect(
      p.verifyCallback({ body: { merOrderTid: "ord_x", status: 1, money: "1.00" }, rawBody: "", headers: {} }),
    ).rejects.toMatchObject({ code: 5001 });
  });

  it("签名正确但交易未成功 → 忽略（不入账，也不让上游反复重试）", async () => {
    const p = await makeLocalpay();
    const params: Record<string, unknown> = {
      merOrderTid: "ord_localpay_pending",
      tid: "GW20261228003",
      money: "10.00",
      status: 0,
    };
    params.sign = localpaySignClient(params, LOCALPAY.secret);
    await expect(
      p.verifyCallback({ body: params, rawBody: "", headers: {} }),
    ).rejects.toMatchObject({ code: 5102 });
  });

  it("下单：调用本机 /api/pay/create，带 API Key、金额、通道、HTTPS 回调地址，返回支付链接", async () => {
    const p = await makeLocalpay();
    const fetchMock = vi.fn(async () => ({
      ok: true,
      status: 200,
      text: async () =>
        JSON.stringify({
          status: 0,
          errMsg: null,
          result: { tid: "T123", payUrl: "https://pay.example.com/cashier", payOrderStatus: 0 },
        }),
    }));
    vi.stubGlobal("fetch", fetchMock);
    try {
      const r = await p.createOrder({
        orderId: "ord_localpay_1",
        amount: 10,
        coins: 1000,
        subject: "充值 1000 星币",
      });
      expect(r).toEqual({
        type: "url",
        payload: "https://pay.example.com/cashier",
        providerRef: "T123",
      });
      expect(fetchMock).toHaveBeenCalledTimes(1);
      const [url, init] = fetchMock.mock.calls[0] as unknown as [
        string,
        { method?: string; headers?: Record<string, string>; body?: string },
      ];
      expect(url).toBe("http://127.0.0.1:3100/api/pay/create");
      expect(init.method).toBe("POST");
      expect(init.headers?.["X-API-Key"]).toBe(LOCALPAY.apiKey);
      const body = JSON.parse(String(init.body)) as Record<string, string>;
      expect(body).toMatchObject({
        merOrderTid: "ord_localpay_1",
        money: "10.00",
        channelCode: LOCALPAY.channelCode,
        notifyUrl: LOCALPAY.notifyUrl,
      });
      expect(body.returnUrl).toContain("/recharge?order=ord_localpay_1");
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("生产环境强制 HTTPS 公网回调地址：http / localhost / 内网 IP 都拒绝", async () => {
    const p = await makeLocalpay();
    const previous = process.env.NODE_ENV;
    process.env.NODE_ENV = "production";
    try {
      for (const [notifyUrl, expected] of [
        ["http://live.example.com/api/pay/notify", "https://"],
        ["https://localhost/api/pay/notify", "公网"],
        ["https://127.0.0.1/api/pay/notify", "公网"],
        ["https://192.168.1.10/api/pay/notify", "公网"],
      ] as const) {
        cfg.localpayNotifyUrl = notifyUrl;
        await expect(
          p.createOrder({ orderId: "ord_localpay_https", amount: 10, coins: 1000, subject: "充值" }),
        ).rejects.toMatchObject({ code: 5000, message: expect.stringContaining(expected) });
      }
    } finally {
      if (previous === undefined) delete process.env.NODE_ENV;
      else process.env.NODE_ENV = previous;
      cfg.localpayNotifyUrl = LOCALPAY.notifyUrl;
    }
  });

  it("查单：payOrderStatus=1 → paid，其它保持 pending；接口失败也保守返回 pending", async () => {
    const p = await makeLocalpay();
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => ({
        ok: true,
        status: 200,
        text: async () => JSON.stringify({ status: 0, result: { payOrderStatus: 1 } }),
      })),
    );
    try {
      expect(await p.queryOrder("ord_localpay_1")).toBe("paid");
    } finally {
      vi.unstubAllGlobals();
    }
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => ({
        ok: true,
        status: 200,
        text: async () => JSON.stringify({ status: 0, result: { payOrderStatus: 0 } }),
      })),
    );
    try {
      expect(await p.queryOrder("ord_localpay_1")).toBe("pending");
    } finally {
      vi.unstubAllGlobals();
    }
    vi.stubGlobal("fetch", vi.fn(async () => Promise.reject(new Error("offline"))));
    try {
      expect(await p.queryOrder("ord_localpay_1")).toBe("pending");
    } finally {
      vi.unstubAllGlobals();
    }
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

/* ───────── 微信支付 v3 ───────── */
const WECHAT = {
  appId: "wxapp_0000000001",
  mchId: "1900000109",
  apiV3Key: "0123456789abcdef0123456789abcdef",
  serialNo: "3A3F0A1B2C4D5E6F778899AABBCCDDEEFF001122",
  privateKey,
};

function makeWechat(): WechatProvider {
  cfg.wechatAppId = WECHAT.appId;
  cfg.wechatMchId = WECHAT.mchId;
  cfg.wechatApiV3Key = WECHAT.apiV3Key;
  cfg.wechatSerialNo = WECHAT.serialNo;
  cfg.wechatPrivateKey = privateKey;
  return new WechatProvider();
}

/** 按微信支付 v3 的约定加密一份回调资源：APIv3 密钥 AES-256-GCM，nonce 12 字节，associated_data 是附加数据 */
function wechatResource(tx: object, key = WECHAT.apiV3Key, associatedData = "transaction") {
  const nonce = "nonce-123456";
  const cipher = createCipheriv("aes-256-gcm", Buffer.from(key, "utf8"), Buffer.from(nonce, "utf8"));
  cipher.setAAD(Buffer.from(associatedData, "utf8"));
  const sealed = Buffer.concat([cipher.update(JSON.stringify(tx), "utf8"), cipher.final(), cipher.getAuthTag()]);
  return { ciphertext: sealed.toString("base64"), nonce, associated_data: associatedData };
}

const WX_TX = {
  out_trade_no: "ord_wx_ok",
  transaction_id: "4200002026111500000001",
  trade_state: "SUCCESS",
  mchid: WECHAT.mchId,
  appid: WECHAT.appId,
  amount: { total: 1000, currency: "CNY" },
};
const wechatCallback = (resource: unknown, eventType = "TRANSACTION.SUCCESS") => ({
  body: { id: "evt-1", event_type: eventType, resource },
  rawBody: "",
  headers: {},
});

describe("微信支付 v3 回调", () => {
  it("五项配置齐全才算已配置；缺任何一项回调一律不认", async () => {
    expect(await makeWechat().isConfigured()).toBe(true);
    cfg.wechatApiV3Key = "";
    expect(await new WechatProvider().isConfigured()).toBe(false);
    await expect(new WechatProvider().verifyCallback({ body: {} })).rejects.toMatchObject({ code: 5000 });
  });

  it("支付成功的通知：用 APIv3 密钥解密，解析出订单号 / 金额（分 → 元）/ 微信交易号", async () => {
    const v = await makeWechat().verifyCallback(wechatCallback(wechatResource(WX_TX)));
    expect(v).toEqual({ orderId: "ord_wx_ok", amount: 10, providerTradeNo: "4200002026111500000001" });
  });

  it("不是用本站 APIv3 密钥加密的（伪造 / 别的商户的通知）→ 解密失败", async () => {
    const p = makeWechat();
    await expect(p.verifyCallback(wechatCallback(wechatResource(WX_TX, "f".repeat(32))))).rejects.toMatchObject({
      code: 5001,
      message: expect.stringContaining("解密失败"),
    });
    // 密文是按「transaction」这个附加数据加密的，回调里把它换成别的：解密失败
    const sealed = wechatResource(WX_TX);
    await expect(
      p.verifyCallback(wechatCallback({ ...sealed, associated_data: "other" })),
    ).rejects.toMatchObject({ code: 5001, message: expect.stringContaining("解密失败") });
  });

  it("交易状态不是 SUCCESS、或者根本没写 → 忽略，不入账", async () => {
    const p = makeWechat();
    for (const trade_state of ["PAYERROR", "NOTPAY", "CLOSED", undefined]) {
      await expect(
        p.verifyCallback(wechatCallback(wechatResource({ ...WX_TX, trade_state }))),
        String(trade_state),
      ).rejects.toMatchObject({ code: 5102 });
    }
  });

  it("商户号 / 应用不是本站的 → 拒绝", async () => {
    const p = makeWechat();
    await expect(
      p.verifyCallback(wechatCallback(wechatResource({ ...WX_TX, mchid: "1900009999" }))),
    ).rejects.toMatchObject({ code: 5001, message: "微信支付回调的商户号 / 应用不匹配" });
    await expect(
      p.verifyCallback(wechatCallback(wechatResource({ ...WX_TX, appid: "wx_other" }))),
    ).rejects.toMatchObject({ code: 5001 });
  });

  it("退款通知等别的事件类型 → 忽略；缺加密数据 → 拒绝", async () => {
    const p = makeWechat();
    await expect(
      p.verifyCallback(wechatCallback(wechatResource({ ...WX_TX, trade_state: "REFUND" }), "REFUND.SUCCESS")),
    ).rejects.toMatchObject({ code: 5102 });
    await expect(
      p.verifyCallback({ body: { event_type: "TRANSACTION.SUCCESS", resource: { ciphertext: "x" } }, rawBody: "", headers: {} }),
    ).rejects.toMatchObject({ code: 5001, message: "微信支付回调缺少加密数据" });
  });
});

/* ───────── Stripe ───────── */
const STRIPE = { secretKey: "sk_test_fake_key", webhookSecret: "whsec_fake_secret", currency: "usd" };

function makeStripe(): StripeProvider {
  cfg.stripeSecretKey = STRIPE.secretKey;
  cfg.stripeWebhookSecret = STRIPE.webhookSecret;
  cfg.stripeCurrency = STRIPE.currency;
  return new StripeProvider();
}

/** 按 Stripe 的约定做一个 Webhook：v1 = HMAC-SHA256(签名密钥, `${t}.${原始报文}`) */
function stripeCallback(
  object: Record<string, unknown>,
  opts: { type?: string; secret?: string; ageSec?: number } = {},
) {
  const rawBody = JSON.stringify({ type: opts.type ?? "checkout.session.completed", data: { object } });
  const t = String(Math.floor(Date.now() / 1000) - (opts.ageSec ?? 0));
  const v1 = createHmac("sha256", opts.secret ?? STRIPE.webhookSecret).update(`${t}.${rawBody}`).digest("hex");
  return { rawBody, body: {}, headers: { "stripe-signature": `t=${t},v1=${v1}` } };
}

const SESSION = {
  id: "cs_test_1",
  payment_intent: "pi_1",
  payment_status: "paid",
  amount_total: 1000,
  client_reference_id: "ord_stripe_ok",
  metadata: { orderId: "ord_stripe_ok" },
};

describe("Stripe Webhook 验签", () => {
  it("签名正确且已支付 → 解析订单号 / 金额（美分 → 元）/ payment_intent", async () => {
    const v = await makeStripe().verifyCallback(stripeCallback(SESSION));
    expect(v).toEqual({ orderId: "ord_stripe_ok", amount: 10, providerTradeNo: "pi_1" });
  });

  it("没写 payment_status / 还没付（延迟到账的付款方式）→ 忽略，不入账", async () => {
    const p = makeStripe();
    for (const payment_status of ["unpaid", "no_payment_required", undefined]) {
      await expect(
        p.verifyCallback(stripeCallback({ ...SESSION, payment_status })),
        String(payment_status),
      ).rejects.toMatchObject({ code: 5102 });
    }
  });

  it("签名密钥不对 / 报文被改过 / 没带签名 → 拒绝", async () => {
    const p = makeStripe();
    await expect(p.verifyCallback(stripeCallback(SESSION, { secret: "whsec_attacker" }))).rejects.toMatchObject({
      code: 5001,
      message: "Stripe 验签失败",
    });
    // 签名是按 10 元算的，报文里的金额却被改成了 0.01
    const honest = stripeCallback(SESSION);
    await expect(p.verifyCallback({ ...honest, rawBody: honest.rawBody.replace("1000", "1") })).rejects.toMatchObject({
      code: 5001,
      message: "Stripe 验签失败",
    });
    await expect(p.verifyCallback({ rawBody: "{}", body: {}, headers: {} })).rejects.toMatchObject({
      code: 5001,
      message: "Stripe 签名缺失",
    });
  });

  it("超过 5 分钟的旧签名 → 拒绝（挡住事后重放）", async () => {
    const p = makeStripe();
    await expect(p.verifyCallback(stripeCallback(SESSION, { ageSec: 301 }))).rejects.toMatchObject({
      code: 5001,
      message: "Stripe 签名已过期",
    });
    await expect(p.verifyCallback(stripeCallback(SESSION, { ageSec: 299 }))).resolves.toMatchObject({
      orderId: "ord_stripe_ok",
    });
  });

  it("别的事件类型 → 忽略；没配签名密钥 → 回调一律不认", async () => {
    const p = makeStripe();
    await expect(p.verifyCallback(stripeCallback(SESSION, { type: "checkout.session.expired" }))).rejects.toMatchObject({
      code: 5102,
    });
    cfg.stripeWebhookSecret = "";
    await expect(new StripeProvider().verifyCallback(stripeCallback(SESSION))).rejects.toMatchObject({ code: 5000 });
  });
});

/* ───────── 下单前的通道校验 / 对外的通道列表 ───────── */
describe("PaymentService：下单前的通道校验与对外的通道列表", () => {
  beforeEach(() => {
    cfg.paymentMockEnabled = false;
    Object.assign(cfg, {
      epayPid: "",
      epayKey: "",
      epayGateway: "",
      localpayApiBase: "http://127.0.0.1:3100",
      localpayMid: "",
      localpaySecret: "",
      localpayChannelCode: "",
      localpayApiKey: "",
      localpayNotifyUrl: "",
      alipayAppId: "",
      alipayPrivateKey: "",
      alipayPublicKey: "",
      wechatAppId: "",
      wechatMchId: "",
      wechatApiV3Key: "",
      wechatSerialNo: "",
      wechatPrivateKey: "",
      stripeSecretKey: "",
      stripeWebhookSecret: "",
    });
    redisState.enabled = {};
    biz.cfg = {};
  });

  it("没选通道 → 请选择支付方式", async () => {
    const svc = new PaymentService();
    for (const name of ["", "   "]) {
      await expect(svc.assertOrderable(name)).rejects.toMatchObject({ code: 5000, message: "请选择支付方式" });
    }
  });

  it("不存在的通道 / 没启用 / 没配置 → 同一句「该支付方式不可用」，不向外透露本站配了哪些通道", async () => {
    cfg.epayPid = EPAY.pid;
    cfg.epayKey = EPAY.key;
    cfg.epayGateway = EPAY.gateway;
    const svc = new PaymentService();
    const unavailable = { code: 5000, message: "该支付方式不可用，请选择其它支付方式" };

    await expect(svc.assertOrderable("nope")).rejects.toMatchObject(unavailable);
    await expect(svc.assertOrderable("mock")).rejects.toMatchObject(unavailable); // 生产环境没注册测试网关
    await expect(svc.assertOrderable("manual")).rejects.toMatchObject(unavailable); // 一张收款码都没传
    await expect(svc.assertOrderable("alipay")).rejects.toMatchObject(unavailable); // 没配
    redisState.enabled["payment:config:epay"] = "false"; // 后台把易支付停了
    await expect(svc.assertOrderable("epay")).rejects.toMatchObject(unavailable);
  });

  it("已配置且启用 → 通过；通道名两头的空格不算", async () => {
    cfg.epayPid = EPAY.pid;
    cfg.epayKey = EPAY.key;
    cfg.epayGateway = EPAY.gateway;
    const svc = new PaymentService();
    await expect(svc.assertOrderable(" epay ")).resolves.toBeUndefined();
    redisState.enabled["payment:config:epay"] = "true";
    await expect(svc.assertOrderable("epay")).resolves.toBeUndefined();
  });

  it("对外只列已配置且启用的通道；收款码通道传过图才算", async () => {
    cfg.epayPid = EPAY.pid;
    cfg.epayKey = EPAY.key;
    cfg.epayGateway = EPAY.gateway;
    const svc = new PaymentService();
    expect(await svc.listProviders()).toEqual(["epay"]);
    biz.cfg = { manual_qr_alipay: "/uploads/qr-ali.png" };
    expect(await svc.listProviders()).toEqual(["manual", "epay"]);
    redisState.enabled["payment:config:epay"] = "false";
    expect(await svc.listProviders()).toEqual(["manual"]);
  });

  it("测试网关只在显式开启时才注册（生产默认关）", async () => {
    await expect(new PaymentService().assertOrderable("mock")).rejects.toMatchObject({
      message: "该支付方式不可用，请选择其它支付方式",
    });
    cfg.paymentMockEnabled = true;
    await expect(new PaymentService().assertOrderable("mock")).resolves.toBeUndefined();
    expect(await new PaymentService().listProviders()).toContain("mock");
  });
});

describe("未知/伪造 provider", () => {
  it("伪造 provider 名回调 → 抛错而非静默入账", async () => {
    cfg.epayPid = EPAY.pid;
    cfg.epayKey = EPAY.key;
    cfg.epayGateway = EPAY.gateway;
    const svc = new PaymentService();
    // 未注册的名字（mock 未开启、stripe 未配置但已注册——用完全虚构的名字）
    expect(() => svc.get("attacker")).toThrow(/暂不可用/);
    expect(() => svc.get("../epay")).toThrow(/暂不可用/);
    // manual verifyCallback 必须拒绝（没有回调渠道）
    await expect(svc.verifyCallback("manual", { body: {} })).rejects.toThrow();
  });
});
