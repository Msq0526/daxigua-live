import { Fragment, useEffect, useMemo, useState } from "react";
import { useSearchParams } from "react-router-dom";
import Modal from "../../components/Modal";
import Pagination, { pageCountOf, paginate } from "../../components/Pagination";
import { useAuth } from "../../context/AuthContext";
import { get, post } from "../../lib/api";
import { downloadCsv } from "../../lib/csv";
import {
  filterInviteUsers,
  inviteCodesCsv,
  inviteUsersCsv,
  netSpend,
  randomInviteCode,
  sortInviteUsers,
  SPEND_FILTERS,
  SPEND_LABELS,
  summarizeInviteUsers,
  yuan,
  type InviteCodeRow,
  type InviteSortKey,
  type InviteUserRow,
  type SortDir,
  type SpendFilter,
} from "./invite-stats";
import { hasAdminPerm } from "./permission-labels";

const PAGE_SIZE = 20;
/** 筛选框里「未填邀请码」的取值。真实邀请码只能是字母 / 数字 / 下划线 / 连字符，带等号的不会撞上 */
const NO_CODE = "=none=";

const messageOf = (e: unknown) => (e instanceof Error ? e.message : "操作失败");
const today = () => new Date().toISOString().slice(0, 10);

function CreateCodeModal({ onClose, onSaved }: { onClose: () => void; onSaved: (code: string) => void }) {
  const [code, setCode] = useState("");
  const [remark, setRemark] = useState("");
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);

  const submit = async () => {
    setBusy(true);
    setError("");
    try {
      const r = await post<InviteCodeRow>("/admin/invite-create", { code, remark });
      onSaved(r.code);
    } catch (e) {
      setError(messageOf(e));
    } finally {
      setBusy(false);
    }
  };

  return (
    <Modal title="新建邀请码" onClose={onClose}>
      {error && <div className="alert alert-error">{error}</div>}
      <div className="field">
        <label>邀请码（2–32 位，字母 / 数字 / 下划线 / 连字符，不分大小写）</label>
        <div className="flex">
          <input
            className="input"
            value={code}
            maxLength={32}
            autoCapitalize="characters"
            spellCheck={false}
            placeholder="例如 PROMO2026"
            onChange={(e) => setCode(e.target.value)}
            data-testid="invite-code-input"
          />
          <button
            type="button"
            className="btn btn-sm"
            onClick={() => setCode(randomInviteCode())}
            data-testid="invite-code-random"
          >
            随机生成
          </button>
        </div>
      </div>
      <div className="field">
        <label>备注（选填）</label>
        <input
          className="input"
          value={remark}
          maxLength={200}
          placeholder="这个码是给哪个渠道 / 哪批人的"
          onChange={(e) => setRemark(e.target.value)}
          data-testid="invite-remark-input"
        />
      </div>
      <button
        className="btn btn-primary"
        style={{ width: "100%" }}
        disabled={busy || code.trim().length < 2}
        onClick={submit}
        data-testid="invite-create-submit"
      >
        {busy ? "创建中…" : "创建"}
      </button>
      <p className="small muted" style={{ margin: "10px 0 0" }}>
        邀请码只能停用、不能删除；注册时填了必须是存在且没停用的码，不填也能注册。
        超级管理员可创建多个，其他账号只能创建 1 个。
      </p>
    </Modal>
  );
}

function EditCodeModal({
  row,
  onClose,
  onSaved,
}: {
  row: InviteCodeRow;
  onClose: () => void;
  onSaved: (remark: string) => void;
}) {
  const [remark, setRemark] = useState(row.remark);
  const [error, setError] = useState("");
  const [msg, setMsg] = useState("");
  const [busy, setBusy] = useState(false);

  const submit = async () => {
    setBusy(true);
    setError("");
    setMsg("");
    try {
      await post("/admin/invite-update", { code: row.code, remark });
      setMsg("备注已保存");
      onSaved(remark);
    } catch (e) {
      setError(messageOf(e));
    } finally {
      setBusy(false);
    }
  };

  return (
    <Modal title={`编辑邀请码 · ${row.code}`} onClose={onClose}>
      {error && <div className="alert alert-error">{error}</div>}
      {msg && <div className="alert alert-success">{msg}</div>}
      <div className="field">
        <label>邀请码（不能改）</label>
        <input className="input" value={row.code} readOnly />
      </div>
      <div className="field">
        <label>备注</label>
        <input
          className="input"
          value={remark}
          maxLength={200}
          onChange={(e) => setRemark(e.target.value)}
          data-testid="invite-edit-remark"
        />
      </div>
      <button
        className="btn btn-primary"
        style={{ width: "100%" }}
        disabled={busy || remark === row.remark}
        onClick={submit}
        data-testid="invite-edit-submit"
      >
        {busy ? "保存中…" : "保存备注"}
      </button>
    </Modal>
  );
}

interface InviteLinkResp {
  code: string;
  url: string;
  kind: "short" | "long";
  reason?: string;
  longUrl: string;
}

function InviteShareModal({
  share,
  busy,
  onClose,
  onRefresh,
}: {
  share: InviteLinkResp & { row: InviteCodeRow };
  busy: boolean;
  onClose: () => void;
  onRefresh: () => void;
}) {
  const [qr, setQr] = useState("");
  useEffect(() => {
    let alive = true;
    setQr("");
    import("qrcode")
      .then((Q) =>
        Q.toDataURL(share.url, { width: 240, margin: 1, errorCorrectionLevel: "M" }),
      )
      .then((d) => {
        if (alive) setQr(d);
      })
      .catch(() => undefined);
    return () => {
      alive = false;
    };
  }, [share.url]);
  const copy = async () => {
    try {
      await navigator.clipboard.writeText(share.url);
    } catch {
      window.prompt("复制下面的推广链接", share.url);
    }
  };
  return (
    <Modal title={`分享邀请码 · ${share.row.code}`} onClose={onClose} width={460}>
      <div style={{ textAlign: "center", marginBottom: 12 }}>
        {share.kind === "short" ? (
          <span className="badge badge-ok">跳跳猫短链</span>
        ) : (
          <span className="badge">长链</span>
        )}
        {share.kind === "long" && share.reason && (
          <p className="muted small" style={{ margin: "8px 0 0" }}>
            短链暂不可用（{share.reason}），已改用长链
          </p>
        )}
      </div>
      <div style={{ textAlign: "center", margin: "12px 0" }}>
        {qr ? (
          <img
            src={qr}
            alt="邀请二维码"
            style={{ width: 220, height: 220, background: "#fff", padding: 8, borderRadius: 8 }}
          />
        ) : (
          <div style={{ width: 220, height: 220, margin: "0 auto" }} className="empty">
            生成二维码…
          </div>
        )}
      </div>
      <div className="field">
        <label>推广链接</label>
        <input
          className="input"
          value={share.url}
          readOnly
          onFocus={(e) => e.currentTarget.select()}
          data-testid="invite-share-url"
        />
      </div>
      <div className="flex">
        <button className="btn btn-primary" style={{ flex: 1 }} onClick={copy}>
          复制链接
        </button>
        <button className="btn" disabled={busy} onClick={onRefresh}>
          {busy ? "刷新中…" : "刷新短链"}
        </button>
      </div>
    </Modal>
  );
}

/** 展开行：这个账号的钱花在哪、ID 和邮箱 */
function UserBreakdown({ u }: { u: InviteUserRow }) {
  const spent = SPEND_LABELS.filter(([key]) => (u.spendByType[key] ?? 0) > 0);
  const extras = [
    u.refund > 0 ? `退款退回 ${u.refund}` : "",
    u.adminAdjust !== 0 ? `管理员调整 ${u.adminAdjust > 0 ? "+" : ""}${u.adminAdjust}` : "",
  ].filter(Boolean);
  return (
    <div className="flex-col" style={{ gap: 4 }}>
      <div>
        消费明细：{spent.length === 0 ? "还没有消费" : spent.map(([key, label]) => `${label} ${u.spendByType[key]}`).join(" · ")}
      </div>
      {extras.length > 0 && <div>{extras.join(" · ")}</div>}
      <div>
        ID {u.id}
        {u.email ? ` · 邮箱 ${u.email}` : ""}
      </div>
    </div>
  );
}

function SortTh({
  label,
  k,
  sortKey,
  sortDir,
  onClick,
}: {
  label: string;
  k: InviteSortKey;
  sortKey: InviteSortKey;
  sortDir: SortDir;
  onClick: (k: InviteSortKey) => void;
}) {
  const active = sortKey === k;
  return (
    <th>
      <button
        type="button"
        className={`th-sort${active ? " active" : ""}`}
        onClick={() => onClick(k)}
        title="点击排序"
        data-testid={`invite-sort-${k}`}
      >
        {label}
        {active ? (sortDir === "asc" ? " ↑" : " ↓") : ""}
      </button>
    </th>
  );
}

export default function AdminInvites() {
  const { user, isSuperAdmin } = useAuth();
  // 从「用户管理」的邀请码点进来时带着 ?code=码：一进来就只看这个码
  const [search] = useSearchParams();
  // 查看要 users.read（菜单已经挡了）；新建 / 编辑 / 停用要 users.invite
  const canManage = isSuperAdmin || hasAdminPerm(user?.permissions, "users.invite");

  const [codes, setCodes] = useState<InviteCodeRow[]>([]);
  const [uncoded, setUncoded] = useState(0);
  const [users, setUsers] = useState<InviteUserRow[]>([]);
  /** "" = 全部账号；NO_CODE = 未填邀请码；其余 = 那个码 */
  const [codeFilter, setCodeFilter] = useState(() => (search.get("code") ?? "").trim().toUpperCase().slice(0, 32));
  const [keyword, setKeyword] = useState("");
  const [spend, setSpend] = useState<SpendFilter>("all");
  const [sortKey, setSortKey] = useState<InviteSortKey>("createdAt");
  const [sortDir, setSortDir] = useState<SortDir>("desc");
  const [page, setPage] = useState(1);
  const [codeKeyword, setCodeKeyword] = useState("");
  const [codePage, setCodePage] = useState(1);
  const [expanded, setExpanded] = useState<string | null>(null);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const [creating, setCreating] = useState(false);
  const [editing, setEditing] = useState<InviteCodeRow | null>(null);
  const [share, setShare] = useState<(InviteLinkResp & { row: InviteCodeRow }) | null>(null);
  const [shareBusy, setShareBusy] = useState("");

  const loadCodes = () =>
    get<{ uncoded: number; items: InviteCodeRow[] }>("/admin/invites/codes")
      .then((r) => {
        const items = Array.isArray(r.items) ? r.items : [];
        setCodes(items);
        setUncoded(Number(r.uncoded ?? 0));
        // 带进来的 ?code= 在邀请码表里没有（地址手输错了）：退回全部账号，免得筛选框对不上
        setCodeFilter((f) => (f && f !== NO_CODE && !items.some((c) => c.code === f) ? "" : f));
      })
      .catch((e) => setError(messageOf(e)));

  useEffect(() => {
    void loadCodes();
  }, []);

  const realCode = codeFilter && codeFilter !== NO_CODE ? codeFilter : "";
  useEffect(() => {
    // 换了邀请码范围：明细重新拉，页码和展开行复位
    setUsers([]);
    setPage(1);
    setExpanded(null);
    get<InviteUserRow[]>(`/admin/invites/users${realCode ? `?code=${encodeURIComponent(realCode)}` : ""}`)
      .then((rows) => setUsers(Array.isArray(rows) ? rows : []))
      .catch((e) => setError(messageOf(e)));
  }, [realCode]);

  const show = (text: string) => {
    setNotice(text);
    setError("");
  };

  const fetchInviteLink = async (code: string, refresh = false) => {
    return post<InviteLinkResp>("/admin/invite-link", { code, refresh });
  };

  const copyLink = async (c: InviteCodeRow) => {
    setShareBusy(c.code);
    setNotice("");
    setError("");
    try {
      const r = await fetchInviteLink(c.code);
      try {
        await navigator.clipboard.writeText(r.url);
        show(
          r.kind === "short"
            ? `已复制短链：${r.url}`
            : `短链暂不可用，已复制长链：${r.url}`,
        );
      } catch {
        // 非安全上下文（http）没有剪贴板接口：弹出来让管理员自己复制
        window.prompt("复制下面的注册链接", r.url);
      }
    } catch (e) {
      setError(messageOf(e));
    } finally {
      setShareBusy("");
    }
  };

  const openShare = async (c: InviteCodeRow, refresh = false) => {
    setShareBusy(c.code);
    setNotice("");
    setError("");
    try {
      const r = await fetchInviteLink(c.code, refresh);
      setShare({ ...r, row: c });
    } catch (e) {
      setShare(null);
      setError(messageOf(e));
    } finally {
      setShareBusy("");
    }
  };

  const toggleDisabled = async (c: InviteCodeRow) => {
    const next = !c.disabled;
    if (next && !confirm(`停用邀请码 ${c.code}？停用后不能再用它注册，已经用它注册的账号照常统计。`)) return;
    try {
      await post("/admin/invite-update", { code: c.code, disabled: next });
      show(next ? `邀请码 ${c.code} 已停用` : `邀请码 ${c.code} 已启用`);
      loadCodes();
    } catch (e) {
      setNotice("");
      setError(messageOf(e));
    }
  };

  const clickSort = (k: InviteSortKey) => {
    if (k === sortKey) {
      setSortDir((d) => (d === "asc" ? "desc" : "asc"));
    } else {
      setSortKey(k);
      setSortDir("desc");
    }
    setPage(1);
  };

  const scoped = useMemo(
    () => (codeFilter === NO_CODE ? users.filter((u) => u.inviteCode === null) : users),
    [users, codeFilter],
  );
  const filtered = useMemo(
    () => sortInviteUsers(filterInviteUsers(scoped, { keyword, spend }), sortKey, sortDir),
    [scoped, keyword, spend, sortKey, sortDir],
  );
  const summary = useMemo(() => summarizeInviteUsers(filtered), [filtered]);

  const codeKw = codeKeyword.trim().toLowerCase();
  const codesShown = useMemo(
    () =>
      codeKw
        ? codes.filter((c) => c.code.toLowerCase().includes(codeKw) || c.remark.toLowerCase().includes(codeKw))
        : codes,
    [codes, codeKw],
  );
  const codePageCount = pageCountOf(codesShown.length, PAGE_SIZE);
  const codesPaged = paginate(codesShown, Math.min(codePage, codePageCount), PAGE_SIZE);
  const pageCount = pageCountOf(filtered.length, PAGE_SIZE);
  const paged = paginate(filtered, Math.min(page, pageCount), PAGE_SIZE);

  const userCsv = useMemo(() => inviteUsersCsv(filtered), [filtered]);
  const codeCsv = useMemo(() => inviteCodesCsv(codesShown), [codesShown]);

  return (
    <div>
      <div className="flex between wrap" style={{ marginBottom: 10 }}>
        <h2 style={{ margin: 0 }}>邀请统计</h2>
        <button
          className="btn btn-sm"
          disabled={codesShown.length === 0}
          onClick={() => downloadCsv(`invite_codes_${today()}.csv`, codeCsv.headers, codeCsv.body)}
          data-testid="invite-codes-csv"
        >
          ⬇︎ 导出邀请码 CSV
        </button>
      </div>
      <p className="muted small" style={{ margin: "0 0 14px" }}>
        注册时可以填邀请码（选填，填了必须有效）。充值 = 已核账的充值订单（元）；消费 = 花出去的币（送礼、红包、连麦、
        私密通话、会员、付费房、抽奖）减去退回；收入 = 收礼、抢红包等别人给的钱。没填邀请码的账号 {uncoded} 个。
      </p>
      {error && <div className="alert alert-error">{error}</div>}
      {notice && <div className="alert alert-success">{notice}</div>}

      <div className="card" style={{ marginBottom: 18 }}>
        <div className="flex between wrap" style={{ marginBottom: 10 }}>
          <h3 style={{ margin: 0 }}>邀请码</h3>
          <div className="flex">
            <input
              className="input"
              style={{ width: 200 }}
              placeholder="🔍 搜索邀请码 / 备注…"
              value={codeKeyword}
              onChange={(e) => {
                setCodeKeyword(e.target.value);
                setCodePage(1);
              }}
              data-testid="invite-code-search"
            />
            {canManage && (
              <button className="btn btn-sm btn-primary" onClick={() => setCreating(true)} data-testid="invite-create-open">
                ＋ 新建邀请码
              </button>
            )}
          </div>
        </div>
        <div className="table-wrap">
          <table className="table">
            <thead>
              <tr>
                <th>邀请码</th>
                <th>备注</th>
                <th>创建人</th>
                <th>状态</th>
                <th>注册人数</th>
                <th>充值人数</th>
                <th>充值金额(元)</th>
                <th>充值得到(币)</th>
                <th>消费(币)</th>
                {canManage && <th>操作</th>}
              </tr>
            </thead>
            <tbody>
              {codesShown.length === 0 && (
                <tr>
                  <td className="table-empty" colSpan={canManage ? 10 : 9}>
                    {codes.length === 0
                      ? canManage
                        ? "还没有邀请码，点右上角「新建邀请码」"
                        : "还没有邀请码"
                      : "没有匹配的邀请码"}
                  </td>
                </tr>
              )}
              {codesPaged.map((c) => (
                <tr key={c.code} data-testid={`invite-code-row-${c.code}`}>
                  <td>
                    <button
                      type="button"
                      className="btn btn-sm btn-ghost"
                      title="只看这个码注册的账号"
                      onClick={() => setCodeFilter(c.code)}
                      data-testid={`invite-code-filter-${c.code}`}
                    >
                      {c.code}
                    </button>
                  </td>
                  <td className="muted">{c.remark || "—"}</td>
                  <td>
                    {c.creatorName || c.creatorUsername ? (
                      <div>
                        {c.creatorName || c.creatorUsername}
                        {c.creatorUsername && c.creatorUsername !== c.creatorName && (
                          <div className="muted small">@{c.creatorUsername}</div>
                        )}
                      </div>
                    ) : (
                      <span className="muted">—</span>
                    )}
                  </td>
                  <td>
                    {c.disabled ? (
                      <span className="badge badge-danger">已停用</span>
                    ) : (
                      <span className="badge badge-ok">启用</span>
                    )}
                  </td>
                  <td>{c.users}</td>
                  <td>{c.payers}</td>
                  <td>¥{yuan(c.paidFen)}</td>
                  <td>{c.paidCoins}</td>
                  <td style={{ fontWeight: 600 }}>{netSpend(c)}</td>
                  {canManage && (
                    <td>
                      <div className="flex">
                        <button
                          className="btn btn-sm"
                          disabled={shareBusy === c.code}
                          onClick={() => copyLink(c)}
                          data-testid={`invite-link-${c.code}`}
                        >
                          复制链接
                        </button>
                        <button
                          className="btn btn-sm"
                          onClick={() => openShare(c)}
                          data-testid={`invite-qr-${c.code}`}
                        >
                          二维码
                        </button>
                        <button className="btn btn-sm" onClick={() => setEditing(c)} data-testid={`invite-edit-${c.code}`}>
                          编辑
                        </button>
                        <button
                          className={`btn btn-sm ${c.disabled ? "" : "btn-danger"}`}
                          onClick={() => toggleDisabled(c)}
                          data-testid={`invite-toggle-${c.code}`}
                        >
                          {c.disabled ? "启用" : "停用"}
                        </button>
                      </div>
                    </td>
                  )}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
        <Pagination
          page={Math.min(codePage, codePageCount)}
          pageCount={codePageCount}
          total={codesShown.length}
          onChange={setCodePage}
        />
      </div>

      <div className="card">
        <div className="flex between wrap" style={{ marginBottom: 10 }}>
          <h3 style={{ margin: 0 }}>账号明细</h3>
          <div className="flex">
            <select
              className="select"
              style={{ width: 220 }}
              value={codeFilter}
              onChange={(e) => setCodeFilter(e.target.value)}
              data-testid="invite-user-code"
            >
              <option value="">全部账号</option>
              <option value={NO_CODE}>未填邀请码（{uncoded}）</option>
              {codes.map((c) => (
                <option key={c.code} value={c.code}>
                  {`${c.code}（${c.users}）`}
                </option>
              ))}
            </select>
            <input
              className="input"
              style={{ width: 220 }}
              placeholder="🔍 搜索用户名 / 昵称 / 邮箱 / ID…"
              value={keyword}
              onChange={(e) => {
                setKeyword(e.target.value);
                setPage(1);
              }}
              data-testid="invite-user-search"
            />
            <button
              className="btn btn-sm"
              disabled={filtered.length === 0}
              onClick={() => downloadCsv(`invite_users_${today()}.csv`, userCsv.headers, userCsv.body)}
              data-testid="invite-users-csv"
            >
              ⬇︎ 导出 CSV
            </button>
          </div>
        </div>
        <div className="flex between wrap" style={{ marginBottom: 10 }}>
          <div className="chips">
            {SPEND_FILTERS.map((f) => (
              <button
                key={f.value}
                type="button"
                className={`chip${spend === f.value ? " active" : ""}`}
                onClick={() => {
                  setSpend(f.value);
                  setPage(1);
                }}
                data-testid={`invite-spend-${f.value}`}
              >
                {f.label}
              </button>
            ))}
          </div>
          <span className="muted small" data-testid="invite-summary">
            共 {summary.users} 个账号 · 充值 {summary.payers} 人 ¥{yuan(summary.paidFen)} · 消费 {netSpend(summary)} 币 · 收入{" "}
            {summary.income} 币 · 余额 {summary.coins} 币
          </span>
        </div>
        <div className="table-wrap">
          <table className="table">
            <thead>
              <tr>
                <th>用户</th>
                <th>邀请码</th>
                <SortTh label="注册时间" k="createdAt" sortKey={sortKey} sortDir={sortDir} onClick={clickSort} />
                <th>充值(笔)</th>
                <SortTh label="充值金额(元)" k="paidFen" sortKey={sortKey} sortDir={sortDir} onClick={clickSort} />
                <SortTh label="充值得到(币)" k="paidCoins" sortKey={sortKey} sortDir={sortDir} onClick={clickSort} />
                <SortTh label="消费(币)" k="spend" sortKey={sortKey} sortDir={sortDir} onClick={clickSort} />
                <SortTh label="收入(币)" k="income" sortKey={sortKey} sortDir={sortDir} onClick={clickSort} />
                <th>提现(币)</th>
                <SortTh label="余额(币)" k="coins" sortKey={sortKey} sortDir={sortDir} onClick={clickSort} />
                <th>最后消费</th>
              </tr>
            </thead>
            <tbody>
              {filtered.length === 0 && (
                <tr>
                  <td className="table-empty" colSpan={11}>
                    没有匹配的账号
                  </td>
                </tr>
              )}
              {paged.map((u) => (
                <Fragment key={u.id}>
                  <tr
                    style={{ cursor: "pointer" }}
                    title="点开看消费明细"
                    onClick={() => setExpanded(expanded === u.id ? null : u.id)}
                    data-testid={`invite-user-row-${u.id}`}
                  >
                    <td>
                      <div>
                        {u.name}
                        {u.banned && <span className="badge badge-live">封禁</span>}
                      </div>
                      <div className="muted small">@{u.username}</div>
                    </td>
                    <td>{u.inviteCode ? <span className="badge">{u.inviteCode}</span> : <span className="muted">未填</span>}</td>
                    <td className="muted small">{new Date(u.createdAt).toLocaleDateString()}</td>
                    <td>{u.orderCount}</td>
                    <td>¥{yuan(u.paidFen)}</td>
                    <td>{u.paidCoins}</td>
                    <td style={{ fontWeight: 600 }}>{netSpend(u)}</td>
                    <td>{u.income}</td>
                    <td className="muted">{u.withdrawal}</td>
                    <td>⭐ {u.coins}</td>
                    <td className="muted small">
                      {u.lastSpendAt ? new Date(u.lastSpendAt).toLocaleString("zh-CN", { hour12: false }) : "—"}
                    </td>
                  </tr>
                  {expanded === u.id && (
                    <tr data-testid={`invite-user-detail-${u.id}`}>
                      <td colSpan={11} className="muted small">
                        <UserBreakdown u={u} />
                      </td>
                    </tr>
                  )}
                </Fragment>
              ))}
            </tbody>
          </table>
        </div>
        <Pagination page={Math.min(page, pageCount)} pageCount={pageCount} total={filtered.length} onChange={setPage} />
      </div>

      {share && (
        <InviteShareModal
          share={share}
          busy={shareBusy === share.row.code}
          onClose={() => setShare(null)}
          onRefresh={() => void openShare(share.row, true)}
        />
      )}
      {creating && (
        <CreateCodeModal
          onClose={() => setCreating(false)}
          onSaved={(code) => {
            setCreating(false);
            show(`邀请码 ${code} 已创建，把注册链接发给对方就能用`);
            loadCodes();
          }}
        />
      )}
      {editing && (
        <EditCodeModal
          row={editing}
          onClose={() => setEditing(null)}
          onSaved={(remark) => {
            // 弹窗还开着（成功提示要留在里面给人看）：先把本地这份的备注换成新的，免得「保存备注」还能再点一次
            setEditing((e) => (e ? { ...e, remark } : e));
            loadCodes();
          }}
        />
      )}
    </div>
  );
}
