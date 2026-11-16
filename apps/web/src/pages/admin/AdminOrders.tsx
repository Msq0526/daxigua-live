import { useEffect, useState } from "react";
import Pagination, { pageCountOf, paginate } from "../../components/Pagination";
import { get, post } from "../../lib/api";
import { downloadCsv } from "../../lib/csv";

interface Order {
  id: string;
  userId: string;
  amount: number;
  coins: number;
  provider: string;
  status: string;
  remarkCode?: string;
  payerNote?: string;
  reviewedBy?: string;
  reviewedAt?: number;
  createdAt: number;
}

const STATUS_TABS = [
  { label: "全部", value: "" },
  { label: "🧾 待核对", value: "pending_review" },
  { label: "⏳ 待支付", value: "pending" },
  { label: "✅ 已入账", value: "paid" },
  { label: "❌ 已驳回", value: "failed" },
];

const STATUS_LABEL: Record<string, { text: string; cls: string }> = {
  paid: { text: "已入账", cls: "badge-ok" },
  pending_review: { text: "待核对", cls: "badge-warn" },
  pending: { text: "待支付", cls: "badge-warn" },
  failed: { text: "已驳回", cls: "badge-danger" },
  expired: { text: "已过期", cls: "badge-danger" },
  refunded: { text: "已退款", cls: "badge-danger" },
};

const PAGE_SIZE = 20;

export default function AdminOrders() {
  const [orders, setOrders] = useState<Order[]>([]);
  const [status, setStatus] = useState("");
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

  const complete = async (orderId: string) => {
    if (!confirm(`确认该笔订单已到账并入账？订单 ${orderId}`)) return;
    setError("");
    try {
      await post("/admin/order-complete", { orderId });
      load();
    } catch (e) {
      setError((e as Error).message);
    }
  };

  const reject = async (orderId: string) => {
    if (!confirm(`驳回订单 ${orderId}？用户需要重新下单。`)) return;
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
    .filter(
      (o) =>
        !kw ||
        o.id.toLowerCase().includes(kw) ||
        o.userId.toLowerCase().includes(kw) ||
        (o.remarkCode ?? "").toLowerCase().includes(kw),
    )
    .sort((a, b) => b.createdAt - a.createdAt);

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
          style={{ width: 240 }}
          placeholder="🔍 搜索订单号 / 用户 / 备注码…"
          value={keyword}
          onChange={(e) => {
            setKeyword(e.target.value);
            setPage(1);
          }}
        />
      </div>
      <div className="flex between wrap" style={{ marginBottom: 16 }}>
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
                ["订单号", "用户ID", "金额(元)", "币数", "渠道", "状态", "备注码", "付款说明", "创建时间"],
                shown.map((o) => [
                  o.id,
                  o.userId,
                  o.amount,
                  o.coins,
                  o.provider,
                  STATUS_LABEL[o.status]?.text ?? o.status,
                  o.remarkCode ?? "",
                  o.payerNote ?? "",
                  new Date(o.createdAt).toLocaleString("zh-CN", { hour12: false }),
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
        <table className="table">
          <thead>
            <tr>
              <th>订单号</th>
              <th>用户</th>
              <th>金额</th>
              <th>币数</th>
              <th>渠道</th>
              <th>备注码</th>
              <th>付款说明</th>
              <th>状态</th>
              <th>时间</th>
              <th>操作</th>
            </tr>
          </thead>
          <tbody>
            {shown.length === 0 && (
              <tr>
                <td className="table-empty" colSpan={10}>
                  暂无订单
                </td>
              </tr>
            )}
            {paged.map((o) => (
              <tr key={o.id}>
                <td className="muted small">{o.id}</td>
                <td className="muted small">{o.userId}</td>
                <td>¥{o.amount}</td>
                <td>⭐ {o.coins}</td>
                <td>
                  <span className="badge">{o.provider}</span>
                </td>
                <td className="muted small">{o.remarkCode ?? "-"}</td>
                <td className="muted small" style={{ maxWidth: 180, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
                  {o.payerNote ?? "-"}
                </td>
                <td>
                  <span className={`badge ${STATUS_LABEL[o.status]?.cls ?? ""}`}>
                    {STATUS_LABEL[o.status]?.text ?? o.status}
                  </span>
                </td>
                <td className="muted small">
                  {new Date(o.createdAt).toLocaleString("zh-CN", { hour12: false })}
                </td>
                <td>
                  {(o.status === "pending" || o.status === "pending_review") && (
                    <div className="flex">
                      <button className="btn btn-sm btn-primary" onClick={() => complete(o.id)}>
                        确认入账
                      </button>
                      <button className="btn btn-sm" onClick={() => reject(o.id)}>
                        驳回
                      </button>
                    </div>
                  )}
                </td>
              </tr>
            ))}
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
