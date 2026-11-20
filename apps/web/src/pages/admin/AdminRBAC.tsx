import { useEffect, useMemo, useState } from "react";
import { get, post } from "../../lib/api";
import { PERMISSION_OPTIONS, permissionLabel } from "./permission-labels";

/** /admin/users 返回的用户投影 */
interface AdminUser {
  id: string;
  name: string;
  username: string;
  email?: string;
  isSuperAdmin: boolean;
}

export default function AdminRBAC() {
  const [users, setUsers] = useState<AdminUser[]>([]);
  const [selectedId, setSelectedId] = useState("");
  const [perms, setPerms] = useState<string[]>([]);
  const [loadingPerms, setLoadingPerms] = useState(false);
  const [search, setSearch] = useState("");
  const [msg, setMsg] = useState("");
  const [err, setErr] = useState("");

  const loadUsers = () => {
    get<AdminUser[]>("/admin/users").then(setUsers).catch(() => undefined);
  };

  useEffect(() => {
    loadUsers();
  }, []);

  const selected = useMemo(() => users.find((u) => u.id === selectedId), [users, selectedId]);

  /** 选中账号时拉取其当前权限 */
  useEffect(() => {
    if (!selectedId) {
      setPerms([]);
      return;
    }
    setLoadingPerms(true);
    setMsg("");
    setErr("");
    get<{ perms: string[] }>(`/admin/user-perms?userId=${encodeURIComponent(selectedId)}`)
      .then((r) => setPerms(Array.isArray(r.perms) ? r.perms : []))
      .catch((e) => setErr((e as Error).message))
      .finally(() => setLoadingPerms(false));
  }, [selectedId]);

  const filtered = useMemo(() => {
    const q = search.trim().toLowerCase();
    if (!q) return users;
    return users.filter(
      (u) =>
        u.name.toLowerCase().includes(q) ||
        u.username.toLowerCase().includes(q) ||
        (u.email ?? "").toLowerCase().includes(q),
    );
  }, [users, search]);

  const toggle = (p: string) => {
    setPerms((prev) => (prev.includes(p) ? prev.filter((x) => x !== p) : [...prev, p]));
  };

  const run = async (fn: () => Promise<unknown>, okMsg: string) => {
    setErr("");
    setMsg("");
    try {
      await fn();
      setMsg(okMsg);
    } catch (e) {
      setErr((e as Error).message);
    }
  };

  const savePerms = () =>
    run(
      () => post("/admin/user-perms-set", { userId: selectedId, perms }),
      "权限已保存，该账号重新登录后生效",
    );

  const clearPerms = () => {
    if (!selectedId) return;
    if (!confirm(`确认清除「${selected?.name ?? selectedId}」的全部账号级权限？该账号将回落到默认角色权限。`)) return;
    void run(
      () => post("/admin/user-perms-clear", { userId: selectedId }),
      "权限已清除，该账号回落到默认角色权限",
    );
  };

  const isSuper = !!selected?.isSuperAdmin;

  return (
    <div>
      <h2 style={{ marginBottom: 4 }}>权限分配</h2>
      <p className="muted" style={{ marginTop: 0 }}>
        从已有账号中分配后台管理权限（角色概念已移除）
      </p>

      <div className="grid grid-2">
        {/* 左侧：用户列表 */}
        <div className="card">
          <h3>账号</h3>
          <input
            className="input"
            style={{ width: "100%", marginBottom: 10 }}
            placeholder="🔍 搜索昵称 / 用户名 / 邮箱…"
            value={search}
            onChange={(e) => setSearch(e.target.value)}
          />
          <div className="rbac-user-list">
            {filtered.length === 0 && (
              <p className="muted small" style={{ margin: 0 }}>无匹配账号</p>
            )}
            {filtered.map((u) => (
              <div
                key={u.id}
                className="rbac-user-row"
                style={{
                  padding: "8px 10px",
                  cursor: "pointer",
                  borderRadius: 6,
                  marginBottom: 4,
                  border: "1px solid var(--border)",
                  background: u.id === selectedId ? "var(--primary-bg, rgba(0,0,0,.05))" : "transparent",
                }}
                onClick={() => setSelectedId(u.id)}
              >
                <div className="flex between" style={{ alignItems: "center" }}>
                  <span className="small" style={{ fontWeight: 600 }}>{u.name}</span>
                  {u.isSuperAdmin && <span className="badge badge-ok">超管</span>}
                </div>
                <div className="muted small">
                  @{u.username}
                  {u.email ? ` · ${u.email}` : ""}
                </div>
              </div>
            ))}
          </div>
        </div>

        {/* 右侧：权限面板 */}
        <div className="card">
          <h3>{selected ? `权限 · ${selected.name}` : "权限"}</h3>
          {err && <div className="alert alert-error" style={{ marginBottom: 8 }}>{err}</div>}
          {msg && <div className="alert alert-success" style={{ marginBottom: 8 }}>{msg}</div>}

          {!selected ? (
            <p className="muted" style={{ margin: 0 }}>请先在左侧选择一个账号</p>
          ) : isSuper ? (
            <div>
              <div className="alert alert-warn" style={{ marginBottom: 12 }}>
                超管账号恒有全部权限，无需分配
              </div>
              <div className="flex wrap">
                {PERMISSION_OPTIONS.map((p) => (
                  <label className="flex small muted" key={p} title={permissionLabel(p)} style={{ opacity: 0.6 }}>
                    <input type="checkbox" disabled checked={false} readOnly />
                    <span>
                      {permissionLabel(p)}
                      <br />
                      <span className="muted" style={{ fontSize: 11 }}>{p}</span>
                    </span>
                  </label>
                ))}
              </div>
            </div>
          ) : loadingPerms ? (
            <p className="muted small">加载中…</p>
          ) : (
            <>
              <div className="flex wrap">
                {PERMISSION_OPTIONS.map((p) => (
                  <label className="flex small" key={p} title={permissionLabel(p)}>
                    <input type="checkbox" checked={perms.includes(p)} onChange={() => toggle(p)} />
                    <span>
                      {permissionLabel(p)}
                      <br />
                      <span className="muted" style={{ fontSize: 11 }}>{p}</span>
                    </span>
                  </label>
                ))}
              </div>
              <div className="flex" style={{ gap: 8, marginTop: 14 }}>
                <button className="btn btn-primary" onClick={savePerms}>
                  保存权限
                </button>
                <button className="btn btn-ghost" onClick={clearPerms}>
                  清除权限
                </button>
              </div>
            </>
          )}
        </div>
      </div>
    </div>
  );
}
