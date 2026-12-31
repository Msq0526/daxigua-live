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
  rolePerms: string[];
}

/** /admin/user-names 返回：只有 ID 的字段（如处理人）映射成可读名字 */
interface UserNameRow {
  id: string;
  name: string;
  username: string;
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
  const [userNames, setUserNames] = useState<Record<string, UserNameRow>>({});
  const [msg, setMsg] = useState("");
  const [error, setError] = useState("");
  const [rejectFor, setRejectFor] = useState<string | null>(null);
  const [rejectReason, setRejectReason] = useState("");
  const [filter, setFilter] = useState<"all" | Application["status"]>("pending");

  /** 申请人 / 处理人（reviewedBy 在服务端只存了 ID）：批量换成昵称 / 用户名 */
  const loadNames = (rows: Application[]) => {
    const ids = [...new Set(rows.flatMap((a) => [a.userId, a.reviewedBy]).filter(Boolean))];
    if (ids.length === 0) {
      setUserNames({});
      return;
    }
    get<UserNameRow[]>(`/admin/user-names?ids=${encodeURIComponent(ids.join(","))}`)
      .then((list) => {
        const map: Record<string, UserNameRow> = {};
        for (const u of Array.isArray(list) ? list : []) map[u.id] = u;
        setUserNames(map);
      })
      .catch(() => undefined);
  };

  const load = () => {
    get<Application[]>("/broadcast/applications")
      .then((rows) => {
        setApps(Array.isArray(rows) ? rows : []);
        loadNames(Array.isArray(rows) ? rows : []);
      })
      .catch((e) => setError((e as Error).message));
    get<UserPermRow[]>("/broadcast/user-perms")
      .then(setUsers)
      .catch(() => undefined);
  };

  /** 展示名：接口自带昵称 → 用户名 → 按 ID 查到的昵称/用户名 → 原始 ID */
  const displayName = (id: string, name?: string, username?: string): string => {
    const u = userNames[id];
    return name || username || u?.name || u?.username || id;
  };
  const reviewerName = (id: string): string => {
    const u = userNames[id];
    return u?.name || u?.username || id;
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

      <div className="table-wrap">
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
              <td style={{ maxWidth: 200, overflowWrap: "anywhere" }}>
                <div>{displayName(a.userId, a.name, a.username)}</div>
                <div className="muted small">
                  {a.username && a.username !== a.name ? `@${a.username} · ` : ""}
                  {a.userId}
                </div>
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
                  <span className="muted small" title={a.reviewedBy ? `处理人 ID：${a.reviewedBy}` : undefined}>
                    {a.reviewedBy ? `处理人 ${reviewerName(a.reviewedBy)}` : "已处理"}
                  </span>
                )}
              </td>
            </tr>
          ))}
        </tbody>
      </table>
      </div>

      <h3 style={{ margin: "28px 0 12px" }}>开播 / 免费直播源权限</h3>
      <p className="muted small" style={{ marginTop: -6 }}>
        勾选即实时授权 / 取消即收回（超管默认拥有全部权限）；「主播」角色提供的开播权限会置灰显示，需要到「角色与权限」里调整。
      </p>
      <div className="table-wrap">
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
              {PERM_KEYS.map((p) => {
                const byRole = u.rolePerms.includes(p);
                return (
                  <td key={p} style={{ textAlign: "center" }}>
                    <input
                      type="checkbox"
                      checked={u.isSuperAdmin || u.perms.includes(p)}
                      disabled={u.isSuperAdmin || byRole}
                      title={
                        u.isSuperAdmin
                          ? "超管默认拥有全部权限"
                          : byRole
                            ? `由角色提供（到「角色管理」或用户角色里调整）`
                            : `切换 ${PERM_LABEL[p]} 权限`
                      }
                      onChange={(e) => grant(u.userId, p, e.target.checked)}
                    />
                  </td>
                );
              })}
            </tr>
          ))}
        </tbody>
      </table>
      </div>
    </div>
  );
}
