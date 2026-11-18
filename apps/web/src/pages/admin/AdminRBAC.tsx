import { useEffect, useState } from "react";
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

export default function AdminRBAC() {
  const [roles, setRoles] = useState<Role[]>([]);
  const [userRoles, setUserRoles] = useState<Record<string, string>>({});
  const [roleNames, setRoleNames] = useState<Record<string, string>>({});
  const [userNames, setUserNames] = useState<Record<string, string>>({});
  const [roleId, setRoleId] = useState("admin");
  const [perms, setPerms] = useState<string[]>([]);
  const [userId, setUserId] = useState("");
  const [assignRole, setAssignRole] = useState("super_admin");

  const load = () => {
    get<Role[]>("/admin/roles").then(setRoles).catch(() => undefined);
    get<Record<string, string>>("/admin/user-roles").then(setUserRoles).catch(() => undefined);
    get<Record<string, string>>("/admin/user-roles-detail").then(setUserNames).catch(() => undefined);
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

  const assign = async () => {
    await post("/admin/user-role-set", { userId, roleId: assignRole || null });
    load();
  };

  return (
    <div>
      <h2>权限管理（RBAC）</h2>
      <div className="grid grid-2">
        <div className="card">
          <h3>角色权限</h3>
          <div className="flex wrap" style={{ marginBottom: 12 }}>
            {roles.map((r) => (
              <button
                key={r.roleId}
                className={`btn btn-sm ${roleId === r.roleId ? "btn-primary" : ""}`}
                onClick={() => selectRole(r)}
              >
                {roleLabel(r.roleId)}
              </button>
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
          <div className="field">
            <label>用户 ID</label>
            <input className="input" value={userId} onChange={(e) => setUserId(e.target.value)} />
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
          <button className="btn btn-primary" onClick={assign}>
            分配
          </button>
          <h3 style={{ marginTop: 20 }}>已有分配</h3>
          {Object.keys(userRoles).length === 0 && (
            <p className="muted small" style={{ margin: 0 }}>暂无分配</p>
          )}
          {Object.entries(userRoles).map(([uid, rid]) => (
            <div key={uid} className="flex between" style={{ padding: "6px 0", borderBottom: "1px solid var(--border)" }}>
              <span className="small">
                {userNames[uid] ?? uid}
                {(userNames[uid] ?? "") !== "" && <span className="muted">（{uid}）</span>}
              </span>
              <span className="badge">{roleLabel(rid)}</span>
            </div>
          ))}
        </div>
      </div>
    </div>
  );
}
