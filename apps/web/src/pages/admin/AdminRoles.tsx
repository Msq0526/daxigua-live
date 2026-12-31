import { useEffect, useMemo, useState } from "react";
import Modal from "../../components/Modal";
import { useAuth } from "../../context/AuthContext";
import { get, post } from "../../lib/api";
import {
  PERMISSION_GROUPS,
  hasAdminPerm,
  permissionLabel,
  permissionShortLabel,
} from "./permission-labels";
import AssignRolesModal, { type RoleAssignUser, type RoleDef } from "./RoleAssignModal";

const messageOf = (e: unknown) => (e instanceof Error ? e.message : "操作失败");

function CapBadges({ role }: { role: RoleDef }) {
  return (
    <div className="flex wrap" style={{ gap: 4 }}>
      {role.grantsVip && <span className="badge">会员权益</span>}
      {role.grantsBroadcast && <span className="badge">开播权限</span>}
      {role.grantsExternalSource && <span className="badge">免费直播源</span>}
    </div>
  );
}

function RoleFormModal({
  role,
  onClose,
  onSaved,
}: {
  role: RoleDef | null;
  onClose: () => void;
  onSaved: () => void;
}) {
  const [name, setName] = useState(role?.name ?? "");
  const [description, setDescription] = useState(role?.description ?? "");
  const [perms, setPerms] = useState<string[]>(role?.permissions ?? []);
  const [grantsVip, setGrantsVip] = useState(role?.grantsVip ?? false);
  const [grantsBroadcast, setGrantsBroadcast] = useState(role?.grantsBroadcast ?? false);
  const [grantsExternalSource, setGrantsExternalSource] = useState(
    role?.grantsExternalSource ?? false,
  );
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);

  const toggle = (p: string) => {
    setPerms((prev) => (prev.includes(p) ? prev.filter((x) => x !== p) : [...prev, p]));
  };
  const setGroup = (all: string[], on: boolean) => {
    setPerms((prev) =>
      on ? Array.from(new Set([...prev, ...all])) : prev.filter((p) => !all.includes(p)),
    );
  };

  const submit = async () => {
    if (!name.trim()) {
      setError("请填写角色名称");
      return;
    }
    setBusy(true);
    setError("");
    try {
      const body = {
        name: name.trim(),
        description,
        permissions: perms,
        grantsVip,
        grantsBroadcast,
        grantsExternalSource,
      };
      if (role) await post("/admin/role-update", { roleId: role.id, ...body });
      else await post("/admin/role-create", body);
      onSaved();
    } catch (e) {
      setError(messageOf(e));
    } finally {
      setBusy(false);
    }
  };

  return (
    <Modal title={role ? `编辑角色 · ${role.name}` : "新建角色"} onClose={onClose} width={760}>
      {error && <div className="alert alert-error">{error}</div>}
      <div className="field">
        <label>角色名称</label>
        <input
          className="input"
          value={name}
          maxLength={32}
          placeholder="例如：运营、客服、年费会员"
          onChange={(e) => setName(e.target.value)}
        />
      </div>
      <div className="field">
        <label>说明（选填）</label>
        <input
          className="input"
          value={description}
          maxLength={255}
          placeholder="这个角色是做什么的"
          onChange={(e) => setDescription(e.target.value)}
        />
      </div>
      <div className="field">
        <label>特殊权益</label>
        <div style={{ display: "grid", gap: 6 }}>
          <label className="flex small">
            <input
              type="checkbox"
              checked={grantsVip}
              onChange={(e) => setGrantsVip(e.target.checked)}
            />
            会员权益（与充值 VIP 相同，手动分配长期有效）
          </label>
          <label className="flex small">
            <input
              type="checkbox"
              checked={grantsBroadcast}
              onChange={(e) => setGrantsBroadcast(e.target.checked)}
            />
            开播权限（建房 / 推流，无需再单独申请开播权限）
          </label>
          <label className="flex small">
            <input
              type="checkbox"
              checked={grantsExternalSource}
              onChange={(e) => setGrantsExternalSource(e.target.checked)}
            />
            免费直播源权限（external_source）
          </label>
        </div>
      </div>
      <div className="field">
        <label>后台权限</label>
        <p className="small muted" style={{ marginTop: 0 }}>
          勾选通配键（如「用户管理」）覆盖同模块全部细项；账号分配到该角色后就会获得这些后台权限。
        </p>
        <div style={{ display: "grid", gap: 8 }}>
          {PERMISSION_GROUPS.map((g) => {
            const picked = g.perms.filter((p) => perms.includes(p)).length;
            const allOn = picked === g.perms.length;
            return (
              <details key={g.key} style={{ border: "1px solid var(--border)", borderRadius: 8 }}>
                <summary className="small" style={{ padding: "8px 10px", cursor: "pointer" }}>
                  <b>{g.label}</b>
                  <span className="muted" style={{ marginLeft: 8 }}>
                    {picked}/{g.perms.length}
                  </span>
                  <span className="muted" style={{ marginLeft: 8 }}>
                    {g.desc}
                  </span>
                </summary>
                <div style={{ padding: "0 10px 10px" }}>
                  <div className="flex" style={{ gap: 6, marginBottom: 8 }}>
                    <button
                      type="button"
                      className="btn btn-sm"
                      onClick={() => setGroup(g.perms, !allOn)}
                    >
                      {allOn ? "清空本组" : "全选本组"}
                    </button>
                  </div>
                  <div
                    style={{
                      display: "grid",
                      gridTemplateColumns: "repeat(auto-fill, minmax(210px, 1fr))",
                      gap: "4px 10px",
                    }}
                  >
                    {g.perms.map((p) => (
                      <label
                        key={p}
                        className="flex small"
                        title={`${permissionLabel(p)}（${p}）`}
                        style={{ opacity: p !== g.wildcard && perms.includes(g.wildcard ?? "") ? 0.72 : 1 }}
                      >
                        <input
                          type="checkbox"
                          checked={perms.includes(p)}
                          onChange={() => toggle(p)}
                        />
                        <span>
                          {p === g.wildcard
                            ? `本模块全部（${permissionShortLabel(p)}）`
                            : permissionShortLabel(p)}
                          <span className="muted" style={{ marginLeft: 4, fontSize: 11 }}>{p}</span>
                        </span>
                      </label>
                    ))}
                  </div>
                </div>
              </details>
            );
          })}
        </div>
      </div>
      <div className="flex" style={{ gap: 8, marginTop: 12 }}>
        <button className="btn btn-ghost" onClick={onClose}>
          取消
        </button>
        <button className="btn btn-primary" onClick={submit} disabled={busy}>
          {busy ? "保存中…" : "保存角色"}
        </button>
      </div>
    </Modal>
  );
}

export default function AdminRoles() {
  const { user, isSuperAdmin } = useAuth();
  const canAssignRoles = isSuperAdmin || hasAdminPerm(user?.permissions, "users.roles");
  const [tab, setTab] = useState<"roles" | "members">(isSuperAdmin ? "roles" : "members");
  const [roles, setRoles] = useState<RoleDef[]>([]);
  const [editing, setEditing] = useState<RoleDef | "new" | null>(null);
  const [error, setError] = useState("");
  const [assignUsers, setAssignUsers] = useState<RoleAssignUser[]>([]);
  const [userQuery, setUserQuery] = useState("");
  const [assignError, setAssignError] = useState("");
  const [assigning, setAssigning] = useState<RoleAssignUser | null>(null);

  const load = () => {
    get<RoleDef[]>("/admin/roles")
      .then((rs) => setRoles(Array.isArray(rs) ? rs : []))
      .catch((e) => setError(messageOf(e)));
  };

  const loadAssignUsers = () => {
    get<RoleAssignUser[]>("/admin/role-users")
      .then((list) => setAssignUsers(Array.isArray(list) ? list : []))
      .catch((e) => setAssignError(messageOf(e)));
  };

  useEffect(() => {
    load();
  }, []);

  useEffect(() => {
    if (!canAssignRoles || tab !== "members") return;
    loadAssignUsers();
  }, [canAssignRoles, tab]);

  const remove = async (role: RoleDef) => {
    if (!confirm(`确认删除角色「${role.name}」？`)) return;
    setError("");
    try {
      await post("/admin/role-delete", { roleId: role.id });
      load();
    } catch (e) {
      setError(messageOf(e));
    }
  };

  const customCount = useMemo(() => roles.filter((r) => !r.isSystem).length, [roles]);
  const filteredUsers = useMemo(() => {
    const q = userQuery.trim().toLowerCase();
    if (!q) return assignUsers;
    return assignUsers.filter((u) =>
      [u.name, u.username ?? "", u.id].some((s) => s.toLowerCase().includes(q)),
    );
  }, [assignUsers, userQuery]);

  if (!canAssignRoles) {
    return (
      <div className="status-page">
        <span className="status-icon">🔒</span>
        <h2>没有角色分配权限</h2>
        <p className="muted">需要「用户管理 › 分配角色」权限或超级管理员。</p>
      </div>
    );
  }

  const activeTab = isSuperAdmin ? tab : "members";

  return (
    <div>
      <div style={{ marginBottom: 12 }}>
        <h2 style={{ marginBottom: 4 }}>角色与权限</h2>
        <p className="muted" style={{ margin: 0 }}>
          账号的后台权限和会员 / 开播等身份全部由角色决定；一个账号可以同时挂多个角色，
          普通用户是默认身份。
        </p>
      </div>
      <div className="flex" style={{ gap: 8, marginBottom: 14 }}>
        {isSuperAdmin && (
          <button
            className={`btn btn-sm ${activeTab === "roles" ? "btn-primary" : ""}`}
            onClick={() => setTab("roles")}
          >
            角色管理
          </button>
        )}
        <button
          className={`btn btn-sm ${activeTab === "members" ? "btn-primary" : ""}`}
          onClick={() => setTab("members")}
        >
          成员角色
        </button>
      </div>

      {activeTab === "roles" ? (
        <>
          <div className="flex between wrap" style={{ gap: 10, marginBottom: 8 }}>
            <div>
              <h3 style={{ marginBottom: 4 }}>角色管理</h3>
              <p className="muted" style={{ margin: 0 }}>
                角色 = 身份 + 后台权限 + 会员 / 开播等权益。内置角色固定不可修改。
              </p>
            </div>
            <button className="btn btn-primary" onClick={() => setEditing("new")}>
              ＋ 新建角色
            </button>
          </div>
          {error && <div className="alert alert-error">{error}</div>}
          <div className="small muted" style={{ marginBottom: 10 }}>
            内置角色 5 个（不可修改 / 删除），自定义角色 {customCount} 个
          </div>
          <div className="table-wrap">
            <table className="table">
              <thead>
                <tr>
                  <th>角色</th>
                  <th>说明</th>
                  <th>特殊权益</th>
                  <th>后台权限</th>
                  <th title="只统计手动分配；VIP 自动会员 / 普通用户默认身份不计入">手动分配账号</th>
                  <th>操作</th>
                </tr>
              </thead>
              <tbody>
                {roles.map((r) => (
                  <tr key={r.id}>
                    <td>
                      <b>{r.name}</b>
                      <div className="muted small">{r.id}</div>
                    </td>
                    <td className="muted small">{r.description || "—"}</td>
                    <td>
                      {r.grantsVip || r.grantsBroadcast || r.grantsExternalSource ? (
                        <CapBadges role={r} />
                      ) : (
                        <span className="muted">—</span>
                      )}
                    </td>
                    <td>
                      {r.permissions.length > 0 ? (
                        <span
                          className="badge"
                          title={r.permissions.map((p) => permissionLabel(p)).join("、")}
                          style={{ cursor: "help" }}
                        >
                          {r.permissions.length} 项
                        </span>
                      ) : (
                        <span className="muted">—</span>
                      )}
                    </td>
                    <td>{r.userCount}</td>
                    <td>
                      {r.isSystem ? (
                        <span className="muted small">内置，不可修改</span>
                      ) : (
                        <div className="flex" style={{ gap: 6 }}>
                          <button className="btn btn-sm" onClick={() => setEditing(r)}>
                            编辑
                          </button>
                          <button className="btn btn-sm btn-danger" onClick={() => void remove(r)}>
                            删除
                          </button>
                        </div>
                      )}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          {editing && (
            <RoleFormModal
              role={editing === "new" ? null : editing}
              onClose={() => setEditing(null)}
              onSaved={() => {
                setEditing(null);
                load();
              }}
            />
          )}
        </>
      ) : (
        <>
          <div className="flex between wrap" style={{ gap: 10, marginBottom: 8 }}>
            <div>
              <h3 style={{ marginBottom: 4 }}>成员角色</h3>
              <p className="muted" style={{ margin: 0 }}>
                给账号勾选角色；勾选的角色权限会叠加。普通用户是默认身份；会员、主播等角色带对应权益。
              </p>
            </div>
            <input
              className="input"
              style={{ width: 240 }}
              placeholder="🔍 搜索昵称 / 用户名 / ID"
              value={userQuery}
              onChange={(e) => setUserQuery(e.target.value)}
            />
          </div>
          {assignError && <div className="alert alert-error">{assignError}</div>}
          <div className="table-wrap">
            <table className="table">
              <thead>
                <tr>
                  <th>账号</th>
                  <th>用户名</th>
                  <th>当前角色</th>
                  <th>操作</th>
                </tr>
              </thead>
              <tbody>
                {filteredUsers.length === 0 && (
                  <tr>
                    <td className="table-empty" colSpan={4}>
                      没有匹配的账号
                    </td>
                  </tr>
                )}
                {filteredUsers.map((u) => (
                  <tr key={u.id}>
                    <td>
                      <b>{u.name}</b>
                      <div className="muted small">{u.id}</div>
                    </td>
                    <td className="muted">@{u.username}</td>
                    <td>
                      <div className="flex wrap" style={{ gap: 4 }}>
                        {(u.roles ?? []).map((r) => (
                          <span
                            key={r.id}
                            className={`badge ${r.id === "super_admin" ? "badge-ok" : ""}`}
                            title={r.description || r.name}
                          >
                            {r.name}
                            {r.auto && r.id !== "user" ? "（自动）" : ""}
                          </span>
                        ))}
                      </div>
                    </td>
                    <td>
                      <button className="btn btn-sm" onClick={() => setAssigning(u)}>
                        分配角色
                      </button>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          {assigning && (
            <AssignRolesModal
              user={assigning}
              roles={roles}
              onClose={() => setAssigning(null)}
              onSaved={() => {
                setAssigning(null);
                loadAssignUsers();
                load();
              }}
            />
          )}
        </>
      )}
    </div>
  );
}
