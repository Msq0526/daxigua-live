import { useState } from "react";
import Modal from "../../components/Modal";
import { post } from "../../lib/api";
import { permissionLabel } from "./permission-labels";

export interface RoleDef {
  id: string;
  name: string;
  description: string;
  permissions: string[];
  grantsVip: boolean;
  grantsBroadcast: boolean;
  grantsExternalSource: boolean;
  isSystem: boolean;
  userCount: number;
}

export interface RoleAssignUser {
  id: string;
  name: string;
  username?: string;
  roles?: { id: string; name: string; description?: string; auto?: boolean }[];
  manualRoleIds?: string[];
}

/** 给一个账号分配多个角色的弹窗：用户管理「角色」按钮和角色分配页共用 */
export default function AssignRolesModal({
  user,
  roles,
  onClose,
  onSaved,
}: {
  user: RoleAssignUser;
  roles: RoleDef[];
  onClose: () => void;
  onSaved: () => void;
}) {
  const [picked, setPicked] = useState<string[]>(user.manualRoleIds ?? []);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const assignable = roles.filter((r) => r.id !== "user");
  const autoRoles = (user.roles ?? []).filter((r) => r.auto && r.id !== "user");

  const toggle = (id: string) => {
    setPicked((prev) => (prev.includes(id) ? prev.filter((x) => x !== id) : [...prev, id]));
  };

  const submit = async () => {
    setBusy(true);
    setError("");
    try {
      await post("/admin/user-roles-set", { userId: user.id, roleIds: picked });
      onSaved();
    } catch (e) {
      setError((e as Error).message || "保存失败");
    } finally {
      setBusy(false);
    }
  };

  return (
    <Modal title={`分配角色 · ${user.name}`} onClose={onClose} width={520}>
      {error && <div className="alert alert-error">{error}</div>}
      {autoRoles.length > 0 && (
        <div className="alert alert-warn" style={{ marginBottom: 10 }}>
          当前自动身份：{autoRoles.map((r) => r.name).join("、")}
          （由 VIP 状态 / 系统默认身份自动产生，不在这里手动维护）
        </div>
      )}
      <p className="small muted" style={{ marginTop: 0 }}>
        一个账号可以同时拥有多个角色，勾选的角色权限会叠加。普通用户是默认身份，不需要勾选。
        账号的权限和身份全部由角色决定。
      </p>
      <div style={{ display: "grid", gap: 8, marginBottom: 12 }}>
        {assignable.map((r) => (
          <label
            key={r.id}
            className="flex"
            style={{ alignItems: "flex-start", gap: 8, cursor: "pointer" }}
            title={r.description}
          >
            <input
              type="checkbox"
              checked={picked.includes(r.id)}
              onChange={() => toggle(r.id)}
              style={{ marginTop: 3 }}
            />
            <span>
              <span style={{ fontWeight: 600 }}>{r.name}</span>
              {r.isSystem && <span className="muted small"> · 内置</span>}
              <div className="muted small">{r.description}</div>
              <div className="flex wrap" style={{ gap: 4, marginTop: 3 }}>
                {r.grantsVip && <span className="badge">会员权益</span>}
                {r.grantsBroadcast && <span className="badge">开播权限</span>}
                {r.grantsExternalSource && <span className="badge">免费直播源</span>}
                <span
                  className="badge"
                  title={(r.permissions ?? []).map((p) => permissionLabel(p)).join("、")}
                >
                  {r.permissions?.length ?? 0} 项后台权限
                </span>
              </div>
            </span>
          </label>
        ))}
        {assignable.length === 0 && <p className="small muted">没有可分配的角色</p>}
      </div>
      <div className="flex" style={{ gap: 8 }}>
        <button className="btn btn-ghost" onClick={onClose}>
          取消
        </button>
        <button className="btn btn-primary" onClick={submit} disabled={busy}>
          {busy ? "保存中…" : "保存角色"}
        </button>
      </div>
      <p className="small muted" style={{ marginBottom: 0 }}>
        会员角色长期有效；充值 VIP 到期后，自动会员身份会自动消失。角色管理 / 自定义角色需要超级管理员；
        非超管分配角色时只能分配权限不超过自己的角色，不能分配或取消超级管理员。
      </p>
    </Modal>
  );
}
