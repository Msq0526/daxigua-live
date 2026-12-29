import { useCallback, useEffect, useRef, useState, type ChangeEvent } from "react";
import { useSearchParams } from "react-router-dom";
import { get, post, postForm } from "../lib/api";
import Modal from "../components/Modal";

/** 币种单位（西瓜币 XG，1 元 = 1 币，具体倍率以系统配置为准） */
const CURRENCY_UNIT = "XG";

type MsgKind = "success" | "warn" | "error";
interface Msg {
  kind: MsgKind;
  text: string;
}

/** 渠道选择卡文案（与品牌：大西瓜直播 / 西瓜币） */
const PROVIDER_META: Record<string, { icon: string; label: string; desc: string }> = {
  epay: { icon: "💳", label: "易支付", desc: "快捷支付，秒到账" },
  localpay: { icon: "💳", label: "易支付", desc: "快捷支付，自动到账" },
  alipay: { icon: "🅰️", label: "支付宝", desc: "官方扫码 / 跳转支付" },
  wechat: { icon: "🟢", label: "微信支付", desc: "官方扫码支付" },
  manual: { icon: "🧾", label: "收款码", desc: "手动转账备注，人工确认" },
  mock: { icon: "🧪", label: "在线支付", desc: "快捷支付，自动到账" },
  stripe: { icon: "🌍", label: "Stripe", desc: "国际信用卡支付" },
};

/** 网关收银台名称（表单/跳转面板标题用） */
const GATEWAY_NAMES: Record<string, string> = {
  epay: "易支付收银台",
  localpay: "易支付收银台",
  alipay: "支付宝收银台",
  stripe: "Stripe 收银台",
  mock: "在线支付",
};

const STATUS_TEXT: Record<string, string> = {
  pending: "待支付",
  pending_review: "待核对",
  paid: "已到账",
  failed: "已驳回",
  expired: "已过期",
  refunded: "已退款",
};

interface Balance {
  coins: number;
  totalRecharged: number;
  totalWithdrawn: number;
}

interface ManualInfo {
  orderId: string;
  remarkCode: string;
  amount: number;
  coins: number;
  qrAlipay: string;
  qrWechat: string;
  tip: string;
  currencyName: string;
}

interface GatewayOrder {
  orderId: string;
  amount: number;
  coins: number;
}

interface MyOrder {
  orderId: string;
  amount: number;
  coins: number;
  provider: string;
  status: string;
  remarkCode: string;
  createdAt: number;
}

/** 还没完结的订单（待支付 / 待核对）：排在列表最前面 */
const isPendingOrder = (o: MyOrder) => o.status === "pending" || o.status === "pending_review";
const sortOrders = (list: MyOrder[]) =>
  [...list].sort((a, b) => Number(isPendingOrder(b)) - Number(isPendingOrder(a)) || b.createdAt - a.createdAt);
const fmtTime = (ms: number) =>
  Number(ms) > 0 ? new Date(Number(ms)).toLocaleString("zh-CN", { hour12: false }) : "";

export default function Recharge() {
  const [balance, setBalance] = useState<Balance | null>(null);
  const [coins, setCoins] = useState(0);
  const [minCoins, setMinCoins] = useState(1);
  const [vipOneDay, setVipOneDay] = useState(0);
  const [presets, setPresets] = useState<number[]>([1, 50, 100, 1000]);
  const [rate, setRate] = useState(100);
  const [currencyName, setCurrencyName] = useState("西瓜币");
  const [provider, setProvider] = useState("");
  const [providers, setProviders] = useState<string[]>([]);
  const [payResult, setPayResult] = useState<{ type: string; payload: string } | null>(null);
  const [gatewayOrder, setGatewayOrder] = useState<GatewayOrder | null>(null);
  const [manual, setManual] = useState<ManualInfo | null>(null);
  const [qrDataUrl, setQrDataUrl] = useState("");
  const [payerNote, setPayerNote] = useState("");
  /** 用户选的付款截图：选中后在提交核对时先上传，再把地址一起提交 */
  /** 用户选的付款截图：选中后在提交核对时先上传，再把地址一起提交 */
  const [shotFile, setShotFile] = useState<File | null>(null);
  const [shotPreview, setShotPreview] = useState("");
  /** 从订单列表里补交转账信息（页面刷新后也能提交备注 / 截图） */
  const [claimTarget, setClaimTarget] = useState<MyOrder | null>(null);
  const [orders, setOrders] = useState<MyOrder[]>([]);
  const [onlyPending, setOnlyPending] = useState(false);
  /** 正在放大看的收款码 */
  const [zoomQr, setZoomQr] = useState<{ url: string; label: string } | null>(null);
  const [msg, setMsg] = useState<Msg | null>(null);
  const [error, setError] = useState("");
  const [syncing, setSyncing] = useState(false);
  /** type==="form" 时的挂载容器：innerHTML 注入表单后程序化 submit（注入的 <script> 不会执行） */
  const formBoxRef = useRef<HTMLDivElement | null>(null);
  const [searchParams, setSearchParams] = useSearchParams();

  const loadBalance = useCallback(() => {
    get<Balance>("/balance").then(setBalance).catch(() => undefined);
  }, []);
  const loadOrders = useCallback(() => {
    get<MyOrder[]>("/payment/orders")
      .then((r) => setOrders(sortOrders(Array.isArray(r) ? r : [])))
      .catch(() => undefined);
  }, []);

  useEffect(() => {
    loadBalance();
    loadOrders();
    get<{
      coinRatio: number;
      currencyName: string;
      minRechargeCoins?: number;
      vipOneDayCoins?: number;
      rechargePresets?: number[];
    }>("/system/config")
      .then((c) => {
        if (c?.coinRatio) setRate(c.coinRatio);
        if (c?.currencyName) setCurrencyName(c.currencyName);
        const min = Number(c?.minRechargeCoins ?? 0);
        const vip = Number(c?.vipOneDayCoins ?? 0);
        if (Number.isFinite(min) && min > 0) {
          setMinCoins(min);
          setCoins((cur) => (cur > 0 && cur >= min ? cur : (vip > 0 ? vip : min)));
        }
        if (Array.isArray(c?.rechargePresets) && c.rechargePresets.length > 0) {
          setPresets(c.rechargePresets.filter((n) => Number.isFinite(n) && n > 0));
        }
        if (Number.isFinite(vip) && vip > 0) setVipOneDay(vip);
      })
      .catch(() => undefined);
    get<{ providers: string[] }>("/payment/providers")
      .then((r) => {
        setProviders(r.providers);
        // 自动到账渠道优先（易支付/本地支付接口），收款码人工核对放最后
        const preferred = ["epay", "localpay", "alipay", "wechat", "stripe", "mock"];
        setProvider((cur) =>
          r.providers.includes(cur)
            ? cur
            : (preferred.find((p) => r.providers.includes(p)) ??
              r.providers.find((p) => p !== "manual") ??
              r.providers[0] ??
              ""),
        );
      })
      .catch(() => undefined);
  }, [loadOrders, loadBalance]);

  /** 对账：向渠道查单，已支付则入账；未支付时给出黄色提示 */
  const syncOrder = useCallback(
    async (orderId: string, opts?: { silent?: boolean }) => {
      const silent = opts?.silent ?? false;
      if (!silent) {
        setSyncing(true);
        setError("");
        setMsg(null);
      }
      try {
        const r = await post<{ status: string; coins?: number }>("/payment/order-sync", { orderId });
        if (r.status === "paid") {
          const base = `✅ 充值成功，已到账 ${r.coins ?? ""} ${currencyName}`;
          setPayResult(null);
          setGatewayOrder(null);
          loadBalance();
          loadOrders();
          // 充值等级：累计充值达 VIP 后追加横幅提示（复用 /level/me）
          try {
            const lv = await get<{ level: number; badge: string }>("/level/me");
            setMsg(
              lv.level > 0
                ? { kind: "success", text: `${base}，累计充值已达 VIP${lv.level} 🎉` }
                : { kind: "success", text: base },
            );
          } catch {
            setMsg({ kind: "success", text: base });
          }
        } else if (!silent) {
          setMsg({
            kind: "warn",
            text: "⚠️ 未检测到支付，若已完成请稍后再试（到账可能有几分钟延迟）",
          });
        }
      } catch (e) {
        if (!silent) setError((e as Error).message);
      } finally {
        if (!silent) setSyncing(false);
      }
    },
    [currencyName, loadBalance, loadOrders],
  );

  // 支付跳转返回：携带 ?order= 时主动对账（网关类渠道用）
  useEffect(() => {
    const orderId = searchParams.get("order");
    if (!orderId) return;
    setSearchParams({}, { replace: true });
    void syncOrder(orderId);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // 非人工渠道的扫码（微信 Native code_url 等）本地生成二维码
  useEffect(() => {
    if (manual || payResult?.type !== "qrcode") {
      setQrDataUrl("");
      return;
    }
    import("qrcode")
      .then((QR) => QR.toDataURL(payResult.payload, { width: 220, margin: 1 }))
      .then(setQrDataUrl)
      .catch(() => setQrDataUrl(""));
  }, [payResult, manual]);

  // 网关订单（易支付/本地支付/扫码/表单）：5 秒静默查单；回调到账和主动查单任一成功即入账
  useEffect(() => {
    if (manual || !gatewayOrder) return;
    const timer = setInterval(() => {
      void syncOrder(gatewayOrder.orderId, { silent: true });
    }, 5000);
    return () => clearInterval(timer);
  }, [manual, gatewayOrder, syncOrder]);

  /** 表单类网关（易支付/支付宝）：注入 HTML 后程序化提交跳转 */
  const submitGatewayForm = useCallback(() => {
    const box = formBoxRef.current;
    if (!box || !payResult || payResult.type !== "form") return;
    if (!box.querySelector("form")) box.innerHTML = payResult.payload;
    const form = box.querySelector("form");
    if (form) form.submit();
  }, [payResult]);

  // 表单面板挂载后延迟约 1.2s 自动提交，保证"支付完成后将自动返回"提示先被看到
  useEffect(() => {
    if (manual || payResult?.type !== "form") return;
    const timer = setTimeout(() => submitGatewayForm(), 1200);
    return () => clearTimeout(timer);
  }, [payResult, manual, submitGatewayForm]);

  const onCreate = async () => {
    setError("");
    setMsg(null);
    if (!Number.isInteger(coins) || coins < minCoins) {
      setError("最低充值 1 元");
      return;
    }
    setPayResult(null);
    setGatewayOrder(null);
    setManual(null);
    setPayerNote("");
    clearShot();
    try {
      const r = await post<{
        orderId: string;
        amount: number;
        coins: number;
        remarkCode: string;
        payResult: { type: string; payload: string };
      }>("/payment/create-order", { coins, provider });

      if (provider === "manual") {
        try {
          const parsed = JSON.parse(r.payResult.payload) as ManualInfo;
          setManual({ ...parsed, orderId: r.orderId, remarkCode: r.remarkCode || parsed.remarkCode });
        } catch {
          setManual({
            orderId: r.orderId,
            remarkCode: r.remarkCode,
            amount: r.amount,
            coins: r.coins,
            qrAlipay: "",
            qrWechat: "",
            tip: "",
            currencyName: "西瓜币",
          });
        }
      } else {
        setPayResult(r.payResult);
        setGatewayOrder({ orderId: r.orderId, amount: r.amount, coins: r.coins });
      }
      loadOrders();
    } catch (e) {
      setError((e as Error).message);
    }
  };

  const onClaim = async () => {
    if (!manual) return;
    setError("");
    try {
      // 选了截图就先上传（≤5MB，png/jpeg/webp），拿到地址再随核对一起提交
      let screenshotUrl: string | undefined;
      if (shotFile) {
        const form = new FormData();
        form.append("file", shotFile);
        const up = await postForm<{ url: string }>("/payment/claim-shot", form);
        screenshotUrl = up.url;
      }
      await post("/payment/claim", { orderId: manual.orderId, payerNote, screenshotUrl });
      setMsg({ kind: "success", text: "✅ 已提交，等待管理员核对到账（通常几分钟内）" });
      setManual(null);
      setPayerNote("");
      clearShot();
      loadOrders();
    } catch (e) {
      setError((e as Error).message);
    }
  };

  /** 选付款截图：本地预览，提交时再上传 */
  const onPickShot = (e: ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0] ?? null;
    if (shotPreview) URL.revokeObjectURL(shotPreview);
    setShotFile(file);
    setShotPreview(file ? URL.createObjectURL(file) : "");
    e.target.value = "";
  };
  const clearShot = () => {
    if (shotPreview) URL.revokeObjectURL(shotPreview);
    setShotFile(null);
    setShotPreview("");
  };

  /** 订单列表里补交转账信息：打开弹窗前清掉上一次的备注 / 截图 */
  const openClaim = (o: MyOrder) => {
    setPayerNote("");
    clearShot();
    setClaimTarget(o);
  };
  const submitClaim = async () => {
    if (!claimTarget) return;
    setError("");
    try {
      let screenshotUrl: string | undefined;
      if (shotFile) {
        const form = new FormData();
        form.append("file", shotFile);
        const up = await postForm<{ url: string }>("/payment/claim-shot", form);
        screenshotUrl = up.url;
      }
      await post("/payment/claim", { orderId: claimTarget.orderId, payerNote, screenshotUrl });
      setMsg({ kind: "success", text: "✅ 已提交，等待管理员核对到账（通常几分钟内）" });
      setClaimTarget(null);
      setPayerNote("");
      clearShot();
      loadOrders();
    } catch (e) {
      setError((e as Error).message);
    }
  };

  const gatewayName = GATEWAY_NAMES[provider] ?? "收银台";
  const shownOrders = onlyPending ? orders.filter(isPendingOrder) : orders;

  return (
    <div className="container">
      <div style={{ maxWidth: 560, margin: "24px auto 0" }}>
        <div className="balance-card">
          <span className="small" style={{ opacity: 0.85 }}>
            当前余额
          </span>
          <div className="balance-num">
            ⭐ {balance?.coins ?? 0}
            <span className="balance-unit">{CURRENCY_UNIT}</span>
          </div>
        </div>

        <div className="card" style={{ marginTop: 16 }}>
          <h2 style={{ fontSize: 20 }}>🍉 充值</h2>
          {msg && (
            <div className={`alert${msg.kind === "error" ? " alert-error" : msg.kind === "warn" ? " alert-warn" : " alert-success"}`}>
              {msg.text}
            </div>
          )}
          {error && <div className="alert alert-error">{error}</div>}

          <div className="field">
            <label>选择金额</label>
            <div className="grid" style={{ gridTemplateColumns: `repeat(${Math.min(presets.length, 5)}, 1fr)`, gap: 8 }}>
              {presets.map((p) => (
                <button
                  key={p}
                  type="button"
                  className={`gift-tile${coins === p ? " selected" : ""}`}
                  aria-pressed={coins === p}
                  onClick={() => setCoins(p)}
                >
                  <div style={{ fontWeight: 600 }}>{p}</div>
                  <div className="small muted">
                    {vipOneDay > 0 && p === vipOneDay ? "1天VIP" : CURRENCY_UNIT}
                  </div>
                </button>
              ))}
            </div>
            <input
              className="input"
              style={{ marginTop: 10 }}
              type="number"
              min={minCoins}
              placeholder="自定义金额（元）"
              value={coins}
              onChange={(e) => setCoins(Number(e.target.value))}
            />
            <div className="small muted" style={{ marginTop: 6 }}>
              快捷金额首项为 1 天 VIP 价格（随会员价格自动变化）；自定义可输入 1 元及以上
            </div>
            <div className="small muted" style={{ marginTop: 6 }}>
              按 1 元 = {rate} {currencyName} 结算，本次应付 ¥{(coins / rate).toFixed(2)}
            </div>
          </div>

          <div className="field">
            <label>支付方式</label>
            <div className="pay-channels">
              {providers.map((p) => {
                const meta = PROVIDER_META[p] ?? { icon: "💰", label: "在线支付", desc: "快捷支付，自动到账" };
                return (
                  <button
                    key={p}
                    type="button"
                    className={`pay-channel${provider === p ? " selected" : ""}`}
                    aria-pressed={provider === p}
                    onClick={() => setProvider(p)}
                  >
                    <span className="pay-channel-icon" aria-hidden>
                      {meta.icon}
                    </span>
                    <span className="pay-channel-name">{meta.label}</span>
                    <span className="pay-channel-desc">{meta.desc}</span>
                  </button>
                );
              })}
              {providers.length === 0 && (
                <span className="small muted">支付方式加载中，请稍候</span>
              )}
            </div>
          </div>

          <button
            className="btn btn-primary"
            style={{ width: "100%" }}
            onClick={onCreate}
            disabled={!provider}
          >
            创建订单
          </button>

          {/* 收款码（人工核对） */}
          {manual && (
            <div className="card" style={{ marginTop: 16, background: "rgba(0,0,0,.02)" }}>
              <div style={{ textAlign: "center" }}>
                <p style={{ marginBottom: 6 }}>
                  应付 <strong>¥{manual.amount.toFixed(2)}</strong> · 到账{" "}
                  <strong>
                    {manual.coins} {manual.currencyName}
                  </strong>
                </p>
                <p className="small muted">转账时请备注下面这串备注码，以便尽快确认到账</p>
                <div
                  style={{
                    fontSize: 26,
                    letterSpacing: 6,
                    fontWeight: 700,
                    margin: "8px 0 14px",
                    fontFamily: "ui-monospace, monospace",
                  }}
                >
                  {manual.remarkCode}
                </div>

                {/* 按图片真实比例显示（只限宽度）；点开放大，方便另一台设备扫 */}
                <div className="flex" style={{ justifyContent: "center", gap: 24 }}>
                  {manual.qrAlipay ? (
                    <div>
                      <button
                        type="button"
                        className="qr-btn"
                        aria-label="放大支付宝收款码"
                        onClick={() => setZoomQr({ url: manual.qrAlipay, label: "支付宝收款码" })}
                      >
                        <img src={manual.qrAlipay} alt="支付宝收款码" width={180} />
                      </button>
                      <div className="small muted">支付宝 · 点开放大</div>
                    </div>
                  ) : null}
                  {manual.qrWechat ? (
                    <div>
                      <button
                        type="button"
                        className="qr-btn"
                        aria-label="放大微信收款码"
                        onClick={() => setZoomQr({ url: manual.qrWechat, label: "微信收款码" })}
                      >
                        <img src={manual.qrWechat} alt="微信收款码" width={180} />
                      </button>
                      <div className="small muted">微信 · 点开放大</div>
                    </div>
                  ) : null}
                  {!manual.qrAlipay && !manual.qrWechat && (
                    <div className="alert alert-error" style={{ textAlign: "left" }}>
                      收款码暂未配置，请稍后再试或联系客服
                    </div>
                  )}
                </div>

                {manual.tip && (
                  <p className="small muted" style={{ marginTop: 12 }}>
                    {manual.tip}
                  </p>
                )}

                <input
                  className="input"
                  style={{ marginTop: 12 }}
                  placeholder="付款说明 / 交易号（可选，便于核对）"
                  value={payerNote}
                  onChange={(e) => setPayerNote(e.target.value)}
                />
                <div className="field" style={{ marginTop: 10 }}>
                  <label>付款截图（上传后审核速度更快哟~，png/jpg/webp，最大 5MB）</label>
                  <input
                    className="input"
                    type="file"
                    accept="image/png,image/jpeg,image/webp"
                    onChange={onPickShot}
                  />
                </div>
                {shotPreview && (
                  <div style={{ marginTop: 8 }}>
                    <img
                      src={shotPreview}
                      alt="付款截图预览"
                      style={{ maxWidth: "100%", maxHeight: 160, borderRadius: 6 }}
                    />
                    <button className="btn btn-sm" style={{ marginLeft: 8 }} onClick={clearShot}>
                      移除截图
                    </button>
                  </div>
                )}
                <button
                  className="btn btn-primary"
                  style={{ width: "100%", marginTop: 10 }}
                  onClick={onClaim}
                >
                  我已完成转账
                </button>
              </div>
            </div>
          )}

          {/* 网关-表单型（易支付/支付宝）：注入表单自动提交跳转 */}
          {!manual && payResult?.type === "form" && (
            <div className="gateway-panel" style={{ marginTop: 16 }}>
              <p style={{ margin: 0 }}>
                🍉 正在跳转至 <strong>{gatewayName}</strong>…
                <br />
                <span className="small muted">支付完成后将自动返回本页并自动到账</span>
              </p>
              <div ref={formBoxRef} style={{ display: "none" }} />
              <button className="btn btn-sm" style={{ marginTop: 10 }} onClick={submitGatewayForm}>
                未自动跳转？手动前往支付
              </button>
              {gatewayOrder && (
                <p className="small muted" style={{ marginTop: 8 }}>
                  订单号 {gatewayOrder.orderId} · 应付 ¥{gatewayOrder.amount.toFixed(2)}
                </p>
              )}
            </div>
          )}

          {/* 网关-跳转型（payurl）：新窗口打开或当前页跳转 */}
          {!manual && payResult?.type === "url" && (
            <div className="gateway-panel" style={{ marginTop: 16 }}>
              <p style={{ margin: 0 }}>
                🍉 请在下方完成支付，<strong>支付完成后将自动返回本页</strong>并自动对账到账
              </p>
              <div className="flex" style={{ justifyContent: "center", gap: 10, marginTop: 12 }}>
                <button
                  className="btn btn-primary"
                  onClick={() => window.open(payResult.payload, "_blank")}
                >
                  新窗口打开并支付
                </button>
                <button className="btn" onClick={() => (window.location.href = payResult.payload)}>
                  当前页跳转
                </button>
              </div>
              {gatewayOrder && (
                <p className="small muted" style={{ marginTop: 8 }}>
                  订单号 {gatewayOrder.orderId} · 应付 ¥{gatewayOrder.amount.toFixed(2)}
                </p>
              )}
            </div>
          )}

          {/* 网关-扫码型（微信 Native）：二维码 + 手动对账 + 10s 轮询 */}
          {!manual && payResult?.type === "qrcode" && gatewayOrder && (
            <div className="gateway-panel" style={{ marginTop: 16 }}>
              <p style={{ margin: "0 0 10px" }}>
                请使用 <strong>{PROVIDER_META[provider]?.label ?? "微信"}</strong> 扫码支付，应付{" "}
                <strong>¥{gatewayOrder.amount.toFixed(2)}</strong>
              </p>
              {qrDataUrl ? (
                <img src={qrDataUrl} alt="支付二维码" width={220} height={220} />
              ) : (
                <p className="small muted">二维码生成中…</p>
              )}
              <p className="small muted" style={{ margin: "10px 0 0" }}>
                订单号 {gatewayOrder.orderId} · 支付完成后会自动到账，也可点击下方按钮立即查询
              </p>
              <button
                className="btn btn-primary"
                style={{ width: "100%", marginTop: 12 }}
                disabled={syncing}
                onClick={() => void syncOrder(gatewayOrder.orderId)}
              >
                {syncing ? "对账中…" : "✅ 我已支付成功，立即对账"}
              </button>
            </div>
          )}

          {/* 网关-未知类型兜底：链接跳转 */}
          {!manual &&
            payResult &&
            !["form", "url", "qrcode"].includes(payResult.type) && (
              <div className="gateway-panel" style={{ marginTop: 16 }}>
                <p>点击下方完成支付：</p>
                <a href={payResult.payload} className="btn btn-primary">
                  去支付
                </a>
              </div>
            )}
        </div>

        {/* 我的订单：没完结的（待支付 / 待核对）排前面，其余按下单时间倒序 */}
        <div className="card" style={{ marginTop: 16 }}>
          <div className="flex between" style={{ marginBottom: 10 }}>
            <h3 style={{ margin: 0, fontSize: 16 }}>我的充值订单</h3>
            <div className="flex" style={{ gap: 8 }}>
              {orders.some(isPendingOrder) && (
                <label className="small muted flex" style={{ gap: 4, cursor: "pointer" }}>
                  <input
                    type="checkbox"
                    checked={onlyPending}
                    onChange={(e) => setOnlyPending(e.target.checked)}
                  />
                  只看待处理
                </label>
              )}
              <button className="btn btn-sm" onClick={loadOrders}>
                刷新
              </button>
            </div>
          </div>
          {orders.length === 0 ? (
            <p className="small muted">还没有订单</p>
          ) : shownOrders.length === 0 ? (
            <p className="small muted">没有待处理的订单</p>
          ) : (
            <div className="table-wrap">
              <table className="table">
                <thead>
                  <tr>
                    <th>下单时间</th>
                    <th>金额</th>
                    <th>币数</th>
                    <th>通道</th>
                    <th>备注码</th>
                    <th>状态</th>
                    <th>操作</th>
                  </tr>
                </thead>
                <tbody>
                  {shownOrders.map((o) => (
                    <tr key={o.orderId}>
                      <td className="muted small">{fmtTime(o.createdAt)}</td>
                      <td>¥{o.amount}</td>
                      <td>{o.coins}</td>
                      <td>{PROVIDER_META[o.provider]?.label ?? o.provider}</td>
                      <td className="muted small">{o.remarkCode}</td>
                      <td>
                        <span
                          className={`badge ${
                            o.status === "paid"
                              ? "badge-ok"
                              : o.status === "failed"
                                ? "badge-danger"
                                : "badge-warn"
                          }`}
                        >
                          {STATUS_TEXT[o.status] ?? o.status}
                        </span>
                      </td>
                      <td>
                        {o.status === "pending" && o.provider === "manual" ? (
                          <button className="btn btn-sm" onClick={() => openClaim(o)}>
                            我已转账
                          </button>
                        ) : null}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </div>
      </div>

      {zoomQr && (
        <Modal title={zoomQr.label} onClose={() => setZoomQr(null)} width={420}>
          <img src={zoomQr.url} alt={zoomQr.label} style={{ display: "block", width: "100%", height: "auto" }} />
        </Modal>
      )}

      {claimTarget && (
        <Modal title="提交转账信息" onClose={() => setClaimTarget(null)} width={460}>
          <p className="small muted" style={{ marginTop: 0 }}>
            备注码 <b>{claimTarget.remarkCode}</b> · ¥{claimTarget.amount} → {claimTarget.coins} 币
          </p>
          <div className="field">
            <label>付款说明 / 交易号（可选）</label>
            <input
              className="input"
              placeholder="例如：尾号 1234 转账 5 元"
              value={payerNote}
              onChange={(e) => setPayerNote(e.target.value)}
            />
          </div>
          <div className="field">
            <label>付款截图（上传后审核速度更快哟~，png/jpg/webp，最大 5MB）</label>
            <input
              className="input"
              type="file"
              accept="image/png,image/jpeg,image/webp"
              onChange={onPickShot}
            />
          </div>
          {shotPreview && (
            <div style={{ marginTop: 8 }}>
              <img
                src={shotPreview}
                alt="付款截图预览"
                style={{ maxWidth: "100%", maxHeight: 160, borderRadius: 6 }}
              />
              <button className="btn btn-sm" style={{ marginLeft: 8 }} onClick={clearShot}>
                移除截图
              </button>
            </div>
          )}
          <button className="btn btn-primary" style={{ width: "100%", marginTop: 12 }} onClick={submitClaim}>
            提交核对
          </button>
        </Modal>
      )}
    </div>
  );
}
