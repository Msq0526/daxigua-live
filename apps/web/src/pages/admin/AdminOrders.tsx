import { useEffect, useState } from "react";
import Pagination, { pageCountOf, paginate } from "../../components/Pagination";
import { API_BASE, get, post } from "../../lib/api";
import { downloadCsv } from "../../lib/csv";

interface Order {
  id: string;
  /** 后台展示用的可读订单号：申请时间戳_申请日期_订单ID */
  displayNo?: string;
  userId: string;
  userName?: string;
  username?: string;
  inviteCode?: string;
  hasInviter?: boolean;
  inviterId?: string;
  inviterName?: string;
  inviterUsername?: string;
  amount: number;
  coins: number;
  provider: string;
  status: string;
  remarkCode?: string;
  payerNote?: string;
  screenshotUrl?: string;
  reviewedBy?: string;
  reviewerName?: string;
  reviewerUsername?: string;
  reviewedAt?: number;
  tradeNo?: string;
  paidAt?: number;
  createdAt: number;
}

const STATUS_TABS = [
  { label: "全部", value: "" },
  { label: "🧾 待核对", value: "pending_review" },
  { label: "⏳ 待支付", value: "pending" },
  { label: "✅ 已入账", value: "paid" },
  { label: "❌ 已驳回", value: "failed" },
  { label: "⌛ 已过期", value: "expired" },
];

const STATUS_LABEL: Record<string, { text: string; cls: string }> = {
  paid: { text: "已入账", cls: "badge-ok" },
  pending_review: { text: "待核对", cls: "badge-warn" },
  pending: { text: "待支付", cls: "badge-warn" },
  failed: { text: "已驳回", cls: "badge-danger" },
  expired: { text: "已过期", cls: "badge-danger" },
  refunded: { text: "已退款", cls: "badge-danger" },
};

/** 通道的中文名（订单里存的是代码）；没列到的原样显示 */
const PROVIDER_LABEL: Record<string, string> = {
  manual: "收款码",
  epay: "易支付",
  localpay: "易支付（本地接口）",
  alipay: "支付宝",
  wechat: "微信支付",
  stripe: "Stripe",
  mock: "测试网关",
};

/**
 * 用户提交的截图地址只有两种能点开：本站上传目录下的路径、完整的 http(s) 地址。
 * 别的（javascript: / data: 等）只当文字显示——老数据可能没经过服务端校验。
 */
function safeScreenshotUrl(raw?: string): string | null {
  const url = (raw ?? "").trim();
  if (/^\/uploads(-[a-z]+)?\/[\w./-]+$/i.test(url)) return url;
  if (/^https?:\/\/[^\s"'<>]+$/i.test(url)) return url;
  return null;
}

/** 本站上传的付款截图不公开托管：换成带管理员权限校验的读取地址（同源自动带登录 Cookie） */
function shotSrc(url: string): string {
  if (url.startsWith("/uploads-shot/")) {
    return `${API_BASE}/api/admin/claim-shot/${encodeURIComponent(url.slice("/uploads-shot/".length))}`;
  }
  return url;
}

const PAGE_SIZE = 20;
const fmtTime = (ts?: number) =>
  ts ? new Date(ts).toLocaleString("zh-CN", { hour12: false }) : "";
/** 表格里用短一点的写法（不带年份和秒），这一页列太多 */
const pad2 = (n: number) => String(n).padStart(2, "0");
const fmtShort = (ts?: number) => {
  if (!ts) return "";
  const d = new Date(ts);
  return `${pad2(d.getMonth() + 1)}/${pad2(d.getDate())} ${pad2(d.getHours())}:${pad2(d.getMinutes())}`;
};
/** 后台展示的短订单号（服务端下发 YYYYMMDD-HHMMSS-XXX；老接口没有就退回内部 ID） */
const fmtOrderNo = (o: Order) => o.displayNo ?? o.id;

export default function AdminOrders() {
  const [orders, setOrders] = useState<Order[]>([]);
  const [status, setStatus] = useState("");
  const [provider, setProvider] = useState("");
  const [keyword, setKeyword] = useState("");
  const [error, setError] = useState("");
  const [page, setPage] = useState(1);

  const load = () =>
    get<Order[]>("/admin/orders")
      .then((rows) => setOrders(Array.isArray(rows) ? rows : []))
      .catch(() => undefined);

  useEffect(() => {
    void load();
  }, []);

  const complete = async (orderId: string, orderNo: string) => {
    if (!confirm(`确认该笔订单已到账并入账？订单 ${orderNo}`)) return;
    setError("");
    try {
      await post("/admin/order-complete", { orderId });
      load();
    } catch (e) {
      setError((e as Error).message);
    }
  };

  const reject = async (orderId: string, orderNo: string) => {
    if (!confirm(`驳回订单 ${orderNo}？用户需要重新下单。`)) return;
    setError("");
    try {
      await post("/admin/order-reject", { orderId });
      load();
    } catch (e) {
      setError((e as Error).message);
    }
  };

  const kw = keyword.trim().toLowerCase();
  const shown = orders
    .filter((o) => !status || o.status === status)
    .filter((o) => !provider || o.provider === provider)
    .filter(
      (o) =>
        !kw ||
        o.id.toLowerCase().includes(kw) ||
        fmtOrderNo(o).toLowerCase().includes(kw) ||
        o.userId.toLowerCase().includes(kw) ||
        (o.userName ?? "").toLowerCase().includes(kw) ||
        (o.username ?? "").toLowerCase().includes(kw) ||
        (o.inviteCode ?? "").toLowerCase().includes(kw) ||
        (o.inviterName ?? "").toLowerCase().includes(kw) ||
        (o.inviterUsername ?? "").toLowerCase().includes(kw) ||
        (o.remarkCode ?? "").toLowerCase().includes(kw) ||
        (o.tradeNo ?? "").toLowerCase().includes(kw) ||
        (o.payerNote ?? "").toLowerCase().includes(kw),
    )
    .sort((a, b) => b.createdAt - a.createdAt);

  // 通道筛选只列这批订单里出现过的通道
  const providersInView = [...new Set(orders.map((o) => o.provider))];
  const paidTotal = shown.filter((o) => o.status === "paid").reduce((s, o) => s + o.amount, 0);
  const pendingReview = orders.filter((o) => o.status === "pending_review").length;
  const pageCount = pageCountOf(shown.length, PAGE_SIZE);
  const paged = paginate(shown, Math.min(page, pageCount), PAGE_SIZE);

  return (
    <div>
      <div className="flex between wrap" style={{ marginBottom: 14 }}>
        <h2 style={{ margin: 0 }}>
          订单管理 {pendingReview > 0 && <span className="badge badge-warn">待核对 {pendingReview}</span>}
        </h2>
        <input
          className="input"
          style={{ width: 260 }}
          placeholder="🔍 订单号 / 用户 / 备注码 / 交易号 / 付款说明…"
          value={keyword}
          onChange={(e) => {
            setKeyword(e.target.value);
            setPage(1);
          }}
        />
      </div>
      <div className="flex between wrap" style={{ marginBottom: 8 }}>
        <div className="chips">
          {STATUS_TABS.map((s) => (
            <button
              key={s.value}
              className={`chip${status === s.value ? " active" : ""}`}
              onClick={() => {
                setStatus(s.value);
                setPage(1);
              }}
            >
              {s.label}
            </button>
          ))}
        </div>
      </div>
      <div className="flex between wrap" style={{ marginBottom: 16 }}>
        <div className="chips">
          <button
            className={`chip${provider === "" ? " active" : ""}`}
            onClick={() => {
              setProvider("");
              setPage(1);
            }}
          >
            全部通道
          </button>
          {providersInView.map((p) => (
            <button
              key={p}
              className={`chip${provider === p ? " active" : ""}`}
              onClick={() => {
                setProvider(p);
                setPage(1);
              }}
            >
              {PROVIDER_LABEL[p] ?? p}
            </button>
          ))}
        </div>
        <div className="flex">
          <span className="muted small">
            {shown.length} 笔 · 已入账合计 ¥{paidTotal.toFixed(2)}
          </span>
          <button
            className="btn btn-sm"
            disabled={shown.length === 0}
            onClick={() =>
              downloadCsv(
                `orders_${new Date().toISOString().slice(0, 10)}.csv`,
                [
                  "订单号",
                  "用户",
                  "用户名",
                  "用户ID",
                  "金额(元)",
                  "币数",
                  "邀请码",
                  "上级邀请人",
                  "上级用户名",
                  "上级ID",
                  "通道",
                  "状态",
                  "备注码",
                  "付款说明",
                  "网关交易号",
                  "创建时间",
                  "支付时间",
                  "付款截图",
                ],
                shown.map((o) => [
                  fmtOrderNo(o),
                  o.userName ?? "",
                  o.username ?? "",
                  o.userId,
                  o.amount,
                  o.coins,
                  o.inviteCode ?? "",
                  o.inviterName ?? "",
                  o.inviterUsername ?? "",
                  o.inviterId ?? "",
                  PROVIDER_LABEL[o.provider] ?? o.provider,
                  STATUS_LABEL[o.status]?.text ?? o.status,
                  o.remarkCode ?? "",
                  o.payerNote ?? "",
                  o.tradeNo ?? "",
                  fmtTime(o.createdAt),
                  fmtTime(o.paidAt),
                  safeScreenshotUrl(o.screenshotUrl) ?? "",
                ]),
              )
            }
          >
            ⬇︎ 导出 CSV
          </button>
        </div>
      </div>
      {error && <div className="alert alert-error">{error}</div>}
      <div className="table-wrap">
        <table className="table" style={{ minWidth: 1360 }}>
          <thead>
            {/* 这一列列数多：表头和状态、时间都不折行，窄屏幕上整张表横向滚动 */}
            <tr style={{ whiteSpace: "nowrap" }}>
              <th>订单号</th>
              <th>用户</th>
              <th>上级邀请人 / 邀请码</th>
              <th>金额</th>
              <th>币数</th>
              <th>通道 / 网关交易号</th>
              <th>备注码</th>
              <th>付款说明 / 截图</th>
              <th>状态</th>
              <th>时间</th>
              <th>审核</th>
              <th>操作</th>
            </tr>
          </thead>
          <tbody>
            {shown.length === 0 && (
              <tr>
                <td className="table-empty" colSpan={12}>
                  暂无订单
                </td>
              </tr>
            )}
            {paged.map((o) => {
              const shot = safeScreenshotUrl(o.screenshotUrl);
              return (
                <tr key={o.id} style={{ whiteSpace: "nowrap" }}>
                  <td className="muted small" style={{ whiteSpace: "nowrap" }}>
                    {fmtOrderNo(o)}
                  </td>
                  <td style={{ maxWidth: 180, whiteSpace: "normal", overflowWrap: "anywhere" }}>
                    <div>{o.userName || o.username || "-"}</div>
                    {o.username && <div className="muted small">@{o.username}</div>}
                  </td>
                  <td style={{ maxWidth: 200, whiteSpace: "normal", overflowWrap: "anywhere" }}>
                    {o.inviterName || o.inviterUsername || o.inviterId ? (
                      <>
                        <div>{o.inviterName || o.inviterUsername || "-"}</div>
                        {o.inviterUsername && <div className="muted small">@{o.inviterUsername}</div>}
                        {o.inviterId && <div className="muted small">{o.inviterId}</div>}
                      </>
                    ) : o.hasInviter ? (
                      <span>有邀请码，上级账号已不存在</span>
                    ) : (
                      <span className="muted">无上级邀请人</span>
                    )}
                    {o.inviteCode && <div className="small">邀请码：{o.inviteCode}</div>}
                  </td>
                  <td>¥{o.amount}</td>
                  <td>⭐ {o.coins}</td>
                  <td style={{ maxWidth: 160, whiteSpace: "normal", overflowWrap: "anywhere" }}>
                    <span className="badge">{PROVIDER_LABEL[o.provider] ?? o.provider}</span>
                    {o.tradeNo && <div className="muted small">{o.tradeNo}</div>}
                  </td>
                  <td className="muted small">{o.remarkCode ?? "-"}</td>
                  <td className="muted small" style={{ maxWidth: 220 }}>
                    <div style={{ overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
                      {o.payerNote ?? "-"}
                    </div>
                    {shot && (
                      <a href={shotSrc(shot)} target="_blank" rel="noopener noreferrer" className="small" style={{ display: "inline-block", marginTop: 4 }}>
                        <img
                          src={shotSrc(shot)}
                          alt="付款截图"
                          style={{ display: "block", maxHeight: 72, maxWidth: 160, borderRadius: 6, border: "1px solid rgba(var(--fg-rgb), .15)" }}
                        />
                        <span className="muted">查看付款截图</span>
                      </a>
                    )}
                  </td>
                  <td>
                    <span className={`badge ${STATUS_LABEL[o.status]?.cls ?? ""}`}>
                      {STATUS_LABEL[o.status]?.text ?? o.status}
                    </span>
                  </td>
                  <td className="muted small">
                    下单 {fmtShort(o.createdAt)}
                    {o.paidAt && <div>支付 {fmtShort(o.paidAt)}</div>}
                  </td>
                  <td className="muted small">
                    {o.reviewedBy ? (
                      <>
                        <div>{o.reviewerName || o.reviewerUsername || o.reviewedBy}</div>
                        {o.reviewedAt && <div className="muted small">{fmtShort(o.reviewedAt)}</div>}
                      </>
                    ) : (
                      "—"
                    )}
                  </td>
                  <td>
                    {(o.status === "pending" || o.status === "pending_review") && (
                      <div className="flex">
                        <button className="btn btn-sm btn-primary" onClick={() => complete(o.id, fmtOrderNo(o))}>
                          确认入账
                        </button>
                        <button className="btn btn-sm" onClick={() => reject(o.id, fmtOrderNo(o))}>
                          驳回
                        </button>
                      </div>
                    )}
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
      <Pagination
        page={Math.min(page, pageCount)}
        pageCount={pageCount}
        total={shown.length}
        onChange={setPage}
      />
    </div>
  );
}
