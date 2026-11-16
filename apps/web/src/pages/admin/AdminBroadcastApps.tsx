import { useEffect, useState } from "react";
import { get, post } from "../../lib/api";

interface Application {
  id: string;
  userId: string;
  username?: string;
  name?: string;
  status: "pending" | "approved" | "rejected";
  note: string;
  rejectReason: string;
  reviewedBy: string;
  createdAt: number;
  reviewedAt: number;
}

interface UserPermRow {
  userId: string;
  username: string;
  name: string;
  isSuperAdmin: boolean;
  perms: string[];
}

const PERM_KEYS = ["broadcast", "external_source"] as const;
const PERM_LABEL: Record<string, string> = {
  broadcast: "开播",
  external_source: "免费直播源",
};

const STATUS_BADGE: Record<Application["status"], string> = {
  pending: "⏳ 待审核",
  approved: "✅ 已通过",
  rejected: "❌ 已拒绝",
};

export default function AdminBroadcastApps() {
  const [apps, setApps] = useState<Application[]>([]);
  const [users, setUsers] = useState<UserPermRow[]>([]);
  const [msg, setMsg] = useState("");
  const [error, setError] = useState("");
  const [rejectFor, setRejectFor] = useState<string | null>(null);
  const [rejectReason, setRejectReason] = useState("");
  const [filter, setFilter] = useState<"all" | Application["status"]>("pending");

  const load = () => {
    get<Application[]>("/broadcast/applications")
      .then(setApps)
      .catch((e) => setError((e as Error).message));
    get<UserPermRow[]>("/broadcast/user-perms")
      .then(setUsers)
      .catch(() => undefined);
  };

  useEffect(() => {
    load();
  }, []);

  const review = async (id: string, approve: boolean, reason?: string) => {
    setError("");
    setMsg("");
    try {
      await post("/broadcast/review", { id, approve, reason });
      setMsg(approve ? "已通过并授予开播权限" : "已拒绝");
      setRejectFor(null);
      setRejectReason("");
      load();
    } catch (e) {
      setError((e as Error).message);
    }
  };

  const grant = async (userId: string, perm: string, on: boolean) => {
    setError("");
    setMsg("");
    try {
      await post("/broadcast/grant", { userId, perm, grant: on });
      setMsg(`已${on ? "授权" : "收回"} ${PERM_LABEL[perm] ?? perm} 权限`);
      load();
    } catch (e) {
      setError((e as Error).message);
    }
  };

  const shown = apps.filter((a) => filter === "all" || a.status === filter);

  return (
    <div>
      <h2>开播申请</h2>
      {msg && <div className="alert alert-success">{msg}</div>}
      {error && <div className="alert alert-error">{error}</div>}

      <div className="chips" style={{ marginBottom: 12 }}>
        {(
          [
            { label: "⏳ 待审核", value: "pending" },
            { label: "✅ 已通过", value: "approved" },
            { label: "❌ 已拒绝", value: "rejected" },
            { label: "全部", value: "all" },
          ] as const
        ).map((t) => (
          <button
            key={t.value}
            className={`chip${filter === t.value ? " active" : ""}`}
            onClick={() => setFilter(t.value)}
          >
            {t.label}
          </button>
        ))}
      </div>

      <table className="table">
        <thead>
          <tr>
            <th>申请人</th>
            <th>留言</th>
            <th>状态</th>
            <th>申请时间</th>
            <th>操作</th>
          </tr>
        </thead>
        <tbody>
          {shown.length === 0 && (
            <tr>
              <td className="table-empty" colSpan={5}>
                暂无申请
              </td>
            </tr>
          )}
          {shown.map((a) => (
            <tr key={a.id}>
              <td>
                {a.name || a.username || a.userId}
                <span className="muted small" style={{ marginLeft: 6 }}>
                  {a.username ? `@${a.username}` : ""}
                </span>
              </td>
              <td style={{ maxWidth: 260, wordBreak: "break-all" }}>{a.note || "—"}</td>
              <td>
                {STATUS_BADGE[a.status]}
                {a.status === "rejected" && a.rejectReason && (
                  <div className="muted small">原因：{a.rejectReason}</div>
                )}
              </td>
              <td className="small">{new Date(a.createdAt).toLocaleString()}</td>
              <td>
                {a.status === "pending" ? (
                  rejectFor === a.id ? (
                    <div className="flex-col" style={{ gap: 6, alignItems: "flex-start" }}>
                      <input
                        className="input"
                        placeholder="拒绝原因（可空）"
                        value={rejectReason}
                        maxLength={255}
                        onChange={(e) => setRejectReason(e.target.value)}
                      />
                      <div className="flex">
                        <button
                          className="btn btn-sm btn-danger"
                          onClick={() => review(a.id, false, rejectReason)}
                        >
                          确认拒绝
                        </button>
                        <button className="btn btn-sm" onClick={() => setRejectFor(null)}>
                          取消
                        </button>
                      </div>
                    </div>
                  ) : (
                    <div className="flex">
                      <button
                        className="btn btn-sm btn-primary"
                        onClick={() => review(a.id, true)}
                      >
                        通过
                      </button>
                      <button
                        className="btn btn-sm btn-danger"
                        onClick={() => {
                          setRejectFor(a.id);
                          setRejectReason("");
                        }}
                      >
                        拒绝
                      </button>
                    </div>
                  )
                ) : (
                  <span className="muted small">
                    {a.reviewedBy ? `处理人 ${a.reviewedBy}` : "已处理"}
                  </span>
                )}
              </td>
            </tr>
          ))}
        </tbody>
      </table>

      <h3 style={{ margin: "28px 0 12px" }}>权限管理</h3>
      <p className="muted small" style={{ marginTop: -6 }}>
        勾选即实时授权 / 取消即收回（超管默认拥有全部权限）。
      </p>
      <table className="table">
        <thead>
          <tr>
            <th>用户</th>
            {PERM_KEYS.map((p) => (
              <th key={p} style={{ textAlign: "center" }}>
                {PERM_LABEL[p]}
              </th>
            ))}
          </tr>
        </thead>
        <tbody>
          {users.length === 0 && (
            <tr>
              <td className="table-empty" colSpan={1 + PERM_KEYS.length}>
                暂无用户
              </td>
            </tr>
          )}
          {users.map((u) => (
            <tr key={u.userId}>
              <td>
                {u.name || u.username}
                <span className="muted small" style={{ marginLeft: 6 }}>
                  {u.isSuperAdmin ? "（超管）" : `@${u.username}`}
                </span>
              </td>
              {PERM_KEYS.map((p) => (
                <td key={p} style={{ textAlign: "center" }}>
                  <input
                    type="checkbox"
                    checked={u.isSuperAdmin || u.perms.includes(p)}
                    disabled={u.isSuperAdmin}
                    title={u.isSuperAdmin ? "超管默认拥有全部权限" : `切换 ${PERM_LABEL[p]} 权限`}
                    onChange={(e) => grant(u.userId, p, e.target.checked)}
                  />
                </td>
              ))}
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}
