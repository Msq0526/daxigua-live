import { useEffect, useMemo, useState, type CSSProperties } from "react";
import { get, post } from "../../lib/api";
import {
  PERMISSION_OPTIONS,
  ROLE_LABELS,
  permissionLabel,
  roleLabel,
} from "./permission-labels";

interface Role {
  roleId: string;
  permissions: string[];
}

/** /admin/users 返回的用户投影 */
interface AdminUser {
  id: string;
  name: string;
  username: string;
  email?: string;
}

const dropdownStyle: CSSProperties = {
  position: "absolute",
  left: 0,
  right: 0,
  top: "100%",
  marginTop: 4,
  maxHeight: 240,
  overflowY: "auto",
  background: "var(--bg, #fff)",
  border: "1px solid var(--border)",
  borderRadius: 6,
  boxShadow: "0 4px 12px rgba(0,0,0,.12)",
  zIndex: 20,
};

const optionStyle: CSSProperties = {
  padding: "8px 10px",
  cursor: "pointer",
  borderBottom: "1px solid var(--border)",
};

export default function AdminRBAC() {
  const [roles, setRoles] = useState<Role[]>([]);
  const [userRoles, setUserRoles] = useState<Record<string, string>>({});
  const [roleNames, setRoleNames] = useState<Record<string, string>>({});
  const [userNames, setUserNames] = useState<Record<string, string>>({});
  const [users, setUsers] = useState<AdminUser[]>([]);
  const [roleId, setRoleId] = useState("admin");
  const [perms, setPerms] = useState<string[]>([]);
  const [userId, setUserId] = useState("");
  const [assignRole, setAssignRole] = useState("super_admin");
  const [search, setSearch] = useState("");
  const [open, setOpen] = useState(false);
  const [msg, setMsg] = useState("");
  const [err, setErr] = useState("");

  const load = () => {
    get<Role[]>("/admin/roles").then(setRoles).catch(() => undefined);
    get<Record<string, string>>("/admin/user-roles").then(setUserRoles).catch(() => undefined);
    get<Record<string, string>>("/admin/user-roles-detail").then(setUserNames).catch(() => undefined);
    get<AdminUser[]>("/admin/users").then(setUsers).catch(() => undefined);
  };

  /** 角色 id -> 中文名（super_admin 也在下拉中，单独补上） */
  useEffect(() => {
    const map: Record<string, string> = {};
    roles.forEach((r) => {
      map[r.roleId] = r.roleId === "super_admin" ? ROLE_LABELS.super_admin : r.roleId;
    });
    setRoleNames(map);
  }, [roles]);

  useEffect(() => {
    void load();
  }, []);

  /** 用户 id -> 用户 映射（已有分配行显示昵称用） */
  const userById = useMemo(() => {
    const m = new Map<string, AdminUser>();
    users.forEach((u) => m.set(u.id, u));
    return m;
  }, [users]);

  /** 搜索过滤后的用户列表 */
  const filteredUsers = useMemo(() => {
    const q = search.trim().toLowerCase();
    if (!q) return users;
    return users.filter(
      (u) =>
        u.name.toLowerCase().includes(q) ||
        u.username.toLowerCase().includes(q) ||
        u.id.toLowerCase().includes(q) ||
        (u.email ?? "").toLowerCase().includes(q),
    );
  }, [users, search]);

  /** 展示名：优先后端 user-roles-detail，其次 users 列表，最后回退 id */
  const userNameOf = (uid: string) => userNames[uid] ?? userById.get(uid)?.name ?? uid;

  const selectedUserLabel = userId
    ? `${userById.get(userId)?.name ?? userNames[userId] ?? userId}${
        userById.get(userId) ? `（${userById.get(userId)?.username}）` : ""
      }`
    : "";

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

  const selectRole = (r: Role) => {
    setRoleId(r.roleId);
    setPerms(r.permissions);
  };

  const toggle = (p: string) => {
    setPerms((prev) => (prev.includes(p) ? prev.filter((x) => x !== p) : [...prev, p]));
  };

  const saveRole = async () => {
    await post("/admin/role-update", { roleId, permissions: perms });
    load();
  };

  /** 分配/改角色：POST /admin/user-role-set { userId, roleId } */
  const assign = async (uid = userId) => {
    if (!uid) {
      setErr("请先选择用户");
      return;
    }
    await run(
      () => post("/admin/user-role-set", { userId: uid, roleId: assignRole || null }),
      "角色已分配（用户重新登录后生效）",
    );
    load();
  };

  /** 下拉选中用户：填入 userId 并立即按当前角色分配 */
  const pickUser = (u: AdminUser) => {
    setUserId(u.id);
    setOpen(false);
    setSearch("");
    void assign(u.id);
  };

  /** 解除已有分配 */
  const unassign = (uid: string) =>
    run(
      () => post("/admin/user-role-set", { userId: uid, roleId: null }),
      "已解除角色",
    ).then(load);

  /** 删除角色（super_admin 不显示入口） */
  const deleteRole = (r: Role) => {
    if (!confirm(`确认删除角色「${roleLabel(r.roleId)}」？此操作不可撤销。`)) return;
    void run(
      () => post("/admin/role-delete", { roleId: r.roleId }),
      "角色已删除",
    ).then(load);
  };

  return (
    <div>
      <h2>权限管理（RBAC）</h2>
      <div className="grid grid-2">
        <div className="card">
          <h3>角色权限</h3>
          <div className="flex wrap" style={{ marginBottom: 12, gap: 6 }}>
            {roles.map((r) => (
              <span key={r.roleId} className="flex" style={{ gap: 4, alignItems: "center" }}>
                <button
                  className={`btn btn-sm ${roleId === r.roleId ? "btn-primary" : ""}`}
                  onClick={() => selectRole(r)}
                >
                  {roleLabel(r.roleId)}
                </button>
                {r.roleId !== "super_admin" && (
                  <button
                    className="btn btn-sm"
                    title="删除角色"
                    style={{ padding: "0 6px", color: "var(--danger)" }}
                    onClick={() => deleteRole(r)}
                  >
                    ×
                  </button>
                )}
              </span>
            ))}
            <button
              className="btn btn-sm"
              onClick={() => {
                setRoleId("new_role");
                setPerms([]);
              }}
            >
              + 新角色
            </button>
          </div>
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
          <button className="btn btn-primary" style={{ marginTop: 12 }} onClick={saveRole}>
            保存角色
          </button>
        </div>
        <div className="card">
          <h3>分配角色</h3>
          {err && <div className="alert alert-error" style={{ marginBottom: 8 }}>{err}</div>}
          {msg && <div className="alert alert-success" style={{ marginBottom: 8 }}>{msg}</div>}
          <div className="field">
            <label>用户</label>
            <div style={{ position: "relative" }}>
              <input
                className="input"
                placeholder="搜索昵称 / 用户名 / ID"
                value={open ? search : selectedUserLabel}
                onChange={(e) => {
                  setSearch(e.target.value);
                  setOpen(true);
                }}
                onFocus={() => setOpen(true)}
                onBlur={() => setTimeout(() => setOpen(false), 150)}
              />
              {open && (
                <div style={dropdownStyle}>
                  {filteredUsers.length === 0 && (
                    <div className="muted small" style={{ padding: 8 }}>无匹配用户</div>
                  )}
                  {filteredUsers.map((u) => (
                    <div
                      key={u.id}
                      className="small"
                      style={optionStyle}
                      onMouseDown={(e) => e.preventDefault()}
                      onClick={() => pickUser(u)}
                    >
                      {u.name} <span className="muted">（{u.username}）</span>
                    </div>
                  ))}
                </div>
              )}
            </div>
          </div>
          <div className="field">
            <label>角色</label>
            <select className="select" value={assignRole} onChange={(e) => setAssignRole(e.target.value)}>
              <option value="super_admin">超级管理员（super_admin）</option>
              {roles.map((r) => (
                <option key={r.roleId} value={r.roleId}>
                  {roleNames[r.roleId] ?? r.roleId}
                  {r.roleId === "super_admin" ? "" : `（${r.roleId}）`}
                </option>
              ))}
            </select>
          </div>
          <button className="btn btn-primary" disabled={!userId} onClick={() => assign()}>
            分配
          </button>
          <h3 style={{ marginTop: 20 }}>已有分配</h3>
          {Object.keys(userRoles).length === 0 && (
            <p className="muted small" style={{ margin: 0 }}>暂无分配</p>
          )}
          {Object.entries(userRoles).map(([uid, rid]) => (
            <div key={uid} className="flex between" style={{ padding: "6px 0", borderBottom: "1px solid var(--border)" }}>
              <span className="small">
                {userNameOf(uid)}
                {userNameOf(uid) !== uid && <span className="muted">（{uid}）</span>}
              </span>
              <span className="flex" style={{ gap: 6, alignItems: "center" }}>
                <span className="badge">{roleLabel(rid)}</span>
                <button
                  className="btn btn-sm"
                  title="解除角色"
                  style={{ padding: "0 6px", color: "var(--danger)" }}
                  onClick={() => unassign(uid)}
                >
                  ×
                </button>
              </span>
            </div>
          ))}
        </div>
      </div>
    </div>
  );
}
