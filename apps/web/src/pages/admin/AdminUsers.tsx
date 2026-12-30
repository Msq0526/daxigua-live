import { useEffect, useState } from "react";
import { Link } from "react-router-dom";
import Modal from "../../components/Modal";
import Pagination, { pageCountOf, paginate } from "../../components/Pagination";
import { get, post } from "../../lib/api";
import { downloadCsv } from "../../lib/csv";
import { batchResultText, useSelection, type BatchResult } from "../../lib/use-selection";
import { useAuth } from "../../context/AuthContext";
import { ROLE_LABELS, hasAdminPerm, permissionLabel, roleLabel } from "./permission-labels";

const PAGE_SIZE = 20;

interface AdminUser {
  id: string;
  name: string;
  username: string;
  email?: string;
  avatarUrl?: string;
  banned: boolean;
  muted: boolean;
  disabled: boolean;
  isSuperAdmin: boolean;
  coins: number;
  createdAt: number;
  /** 注册时填的邀请码；没填是空串 */
  inviteCode?: string;
  /** 是否有本地密码（OAuth 独立账号无密码） */
  hasPassword: boolean;
  /** true 达标 / false 不达标 / null 待核验 */
  passwordStrength: boolean | null;
  /** 最近一次密码强度核验时间（毫秒，0=未核验） */
  passwordCheckedAt: number;
}

type PasswordFilter = "all" | "strong" | "weak" | "unknown" | "none";

function passwordStateOf(u: AdminUser): Exclude<PasswordFilter, "all"> {
  if (!u.hasPassword) return "none";
  if (u.passwordStrength === true) return "strong";
  if (u.passwordStrength === false) return "weak";
  return "unknown";
}

function passwordStateLabel(u: AdminUser): string {
  const state = passwordStateOf(u);
  return state === "strong" ? "达标" : state === "weak" ? "不达标" : state === "none" ? "无密码" : "待核验";
}

interface Tx {
  id: string;
  type: string;
  amount: number;
  balanceAfter: number;
  meta?: string;
  ts: number;
}

const TX_LABELS: Record<string, string> = {
  recharge: "充值",
  gift_send: "送礼",
  gift_receive: "收礼",
  redpacket_send: "发红包",
  redpacket_receive: "抢红包",
  redpacket_refund: "红包过期退回",
  withdrawal: "提现",
  admin_adjust: "管理员调整",
  mic_pay: "连麦付费（冻结）",
  mic_income: "连麦收入",
  mic_refund: "连麦退回",
  vip_pay: "开通会员",
  pv_pay: "私密通话付费（冻结）",
  pv_income: "私密通话收入",
  pv_refund: "私密通话退回",
  room_fee: "付费房观看",
  lottery_fee: "发起抽奖",
  lottery_income: "抽奖手续费收入",
};

function EditUserModal({ user, onClose, onSaved }: { user: AdminUser; onClose: () => void; onSaved: () => void }) {
  const [name, setName] = useState(user.name);
  const [email, setEmail] = useState(user.email ?? "");
  const [avatarUrl, setAvatarUrl] = useState(user.avatarUrl ?? "");
  const [password, setPassword] = useState("");
  const [delta, setDelta] = useState(0);
  const [reason, setReason] = useState("");
  const [msg, setMsg] = useState("");
  const [error, setError] = useState("");
  const [txs, setTxs] = useState<Tx[] | null>(null);

  const run = async (fn: () => Promise<unknown>, okMsg: string) => {
    setError("");
    setMsg("");
    try {
      await fn();
      setMsg(okMsg);
      onSaved();
    } catch (e) {
      setError((e as Error).message);
    }
  };

  return (
    <Modal title={`编辑用户 · ${user.name}`} onClose={onClose}>
      {error && <div className="alert alert-error">{error}</div>}
      {msg && <div className="alert alert-success">{msg}</div>}

      <div className="field">
        <label>昵称</label>
        <input className="input" value={name} onChange={(e) => setName(e.target.value)} />
      </div>
      <div className="field">
        <label>邮箱</label>
        <input
          className="input"
          type="email"
          placeholder="留空表示清除邮箱"
          value={email}
          onChange={(e) => setEmail(e.target.value)}
        />
      </div>
      <div className="field">
        <label>头像 URL</label>
        <input
          className="input"
          placeholder="https://…"
          value={avatarUrl}
          onChange={(e) => setAvatarUrl(e.target.value)}
        />
      </div>
      <button
        className="btn btn-primary"
        style={{ width: "100%" }}
        onClick={() => run(() => post("/admin/user-update", { userId: user.id, name, email, avatarUrl }), "资料已保存")}
      >
        保存资料
      </button>

      <div className="modal-section">
        <h4>🔑 重置密码</h4>
        <div className="flex">
          <input
            className="input"
            type="password"
            placeholder="新密码（开启密码强度策略时需 ≥10 位复杂密码）"
            value={password}
            onChange={(e) => setPassword(e.target.value)}
          />
          <button
            className="btn btn-sm"
            disabled={password.length < 6}
            onClick={() =>
              run(async () => {
                await post("/admin/user-password", { userId: user.id, password });
                setPassword("");
              }, "密码已重置")
            }
          >
            重置
          </button>
        </div>
      </div>

      <div className="modal-section">
        <h4>⭐ 余额调整（当前 {user.coins} SC）</h4>
        <div className="flex">
          <input
            className="input"
            type="number"
            style={{ width: 110 }}
            placeholder="±数额"
            value={delta || ""}
            onChange={(e) => setDelta(Number(e.target.value))}
          />
          <input
            className="input"
            placeholder="原因（记入流水）"
            value={reason}
            onChange={(e) => setReason(e.target.value)}
          />
          <button
            className="btn btn-sm"
            disabled={!delta}
            onClick={() =>
              run(async () => {
                await post("/admin/balance-adjust", { userId: user.id, delta, reason });
                setDelta(0);
                setReason("");
              }, "余额已调整")
            }
          >
            调整
          </button>
        </div>
        <p className="small muted" style={{ margin: "8px 0 0" }}>
          正数增加、负数扣减，操作会写入用户交易流水与审计日志
        </p>
      </div>

      <div className="modal-section">
        <h4>🧾 最近流水</h4>
        {txs === null ? (
          <button
            className="btn btn-sm"
            onClick={() =>
              get<Tx[]>(`/admin/user-transactions?userId=${user.id}&limit=15`)
                .then(setTxs)
                .catch((e) => setError((e as Error).message))
            }
          >
            加载最近 15 条流水
          </button>
        ) : txs.length === 0 ? (
          <div className="muted small">暂无交易记录</div>
        ) : (
          <div className="flex-col" style={{ gap: 0 }}>
            {txs.map((t) => (
              <div className="list-row" key={t.id}>
                <span className="badge">{TX_LABELS[t.type] ?? t.type}</span>
                <span
                  className="grow"
                  style={{
                    color: Number(t.amount) >= 0 ? "var(--green)" : "var(--red)",
                    fontWeight: 600,
                  }}
                >
                  {Number(t.amount) >= 0 ? `+${t.amount}` : t.amount} SC
                </span>
                <span className="muted small">余 {t.balanceAfter}</span>
                <span className="muted small">
                  {new Date(Number(t.ts)).toLocaleString("zh-CN", { hour12: false })}
                </span>
              </div>
            ))}
          </div>
        )}
      </div>
    </Modal>
  );
}

export default function AdminUsers() {
  const [users, setUsers] = useState<AdminUser[]>([]);
  const [keyword, setKeyword] = useState("");
  const [editing, setEditing] = useState<AdminUser | null>(null);
  const [page, setPage] = useState(1);
  const [batchMsg, setBatchMsg] = useState("");
  const [passwordFilter, setPasswordFilter] = useState<PasswordFilter>("all");
  const [passwordPolicyOn, setPasswordPolicyOn] = useState(false);
  const [userRoles, setUserRoles] = useState<Record<string, string>>({});
  const [roleNames, setRoleNames] = useState<Record<string, string>>({});
  const [userPerms, setUserPerms] = useState<Record<string, string[]>>({});
  const { selected, toggle, toggleAll, clear, allChecked } = useSelection();
  // 封禁 / 禁言是两个权限点：没有对应权限的不显示按钮（服务端同样会拒）。有封禁权限的默认也能禁言
  const { user: me } = useAuth();
  const canBan = hasAdminPerm(me?.permissions, "users.ban");
  const canMute = canBan || hasAdminPerm(me?.permissions, "users.mute");

  /** 权限列数据：逐账号 GET /admin/user-perms?userId= 拿账号级后台权限（超管恒有全部，跳过） */
  const loadPerms = (users: AdminUser[]) => {
    Promise.all(
      users
        .filter((u) => !u.isSuperAdmin)
        .map((u) =>
          get<{ perms: string[] }>(`/admin/user-perms?userId=${u.id}`)
            .then((r) => ({ id: u.id, perms: r.perms }))
            .catch(() => ({ id: u.id, perms: [] })),
        ),
    )
      .then((list) => {
        const map: Record<string, string[]> = {};
        list.forEach((item) => {
          map[item.id] = item.perms;
        });
        setUserPerms(map);
      })
      .catch(() => undefined);
  };

  const load = () =>
    get<AdminUser[]>("/admin/users")
      .then((users) => {
        setUsers(users);
        loadPerms(users);
      })
      .catch(() => undefined);

  /** 角色列数据：GET /admin/roles 做 id->名映射，GET /admin/user-roles 做 userId->roleId 映射 */
  const loadRoles = () => {
    get<{ roleId: string }[]>("/admin/roles")
      .then((rs) => {
        const map: Record<string, string> = { super_admin: ROLE_LABELS.super_admin };
        rs.forEach((r) => {
          map[r.roleId] = roleLabel(r.roleId);
        });
        setRoleNames(map);
      })
      .catch(() => undefined);
    get<Record<string, string>>("/admin/user-roles").then(setUserRoles).catch(() => undefined);
  };

  useEffect(() => {
    void load();
    void loadRoles();
    get<{ passwordPolicyEnabled?: boolean }>("/system/features")
      .then((f) => setPasswordPolicyOn(f.passwordPolicyEnabled === true))
      .catch(() => undefined);
  }, []);

  const flag = async (userId: string, field: "banned" | "muted", value: boolean) => {
    await post("/admin/user-flag", { userId, field, value });
    load();
  };

  /** 管理员账号启用/禁用开关（超管专用，替代封禁/禁言） */
  const setEnabled = async (userId: string, enabled: boolean) => {
    try {
      await post("/admin/user-enable", { userId, enabled });
      load();
    } catch (e) {
      alert((e as Error).message || "操作失败");
    }
  };

  const batchFlag = async (field: "banned" | "muted", value: boolean, label: string) => {
    if (!confirm(`确认对选中的 ${selected.size} 个用户执行「${label}」？`)) return;
    try {
      const r = await post<BatchResult>("/admin/users-batch-flag", {
        userIds: [...selected],
        field,
        value,
      });
      setBatchMsg(batchResultText(r));
      clear();
      load();
    } catch (e) {
      setBatchMsg((e as Error).message);
    }
  };

  const kw = keyword.trim().toLowerCase();
  const passwordCounts = users.reduce(
    (acc, u) => {
      acc[passwordStateOf(u)] += 1;
      return acc;
    },
    { strong: 0, weak: 0, unknown: 0, none: 0 },
  );
  const shown = users.filter((u) => {
    if (passwordFilter !== "all" && passwordStateOf(u) !== passwordFilter) return false;
    if (!kw) return true;
    return (
      (u.name?.toLowerCase().includes(kw) ?? false) ||
      (u.username?.toLowerCase().includes(kw) ?? false) ||
      (u.email?.toLowerCase().includes(kw) ?? false) ||
      (u.inviteCode ?? "").toLowerCase().includes(kw)
    );
  });
  const pageCount = pageCountOf(shown.length, PAGE_SIZE);
  const paged = paginate(shown, Math.min(page, pageCount), PAGE_SIZE);

  return (
    <div>
      <div className="flex between" style={{ marginBottom: 14 }}>
        <h2 style={{ margin: 0 }}>用户管理</h2>
        <div className="flex">
          <input
            className="input"
            style={{ width: 220 }}
            placeholder="🔍 搜索用户名 / 邮箱 / 邀请码…"
            value={keyword}
            onChange={(e) => {
              setKeyword(e.target.value);
              setPage(1);
            }}
          />
          <select
            className="input"
            style={{ width: 145 }}
            value={passwordFilter}
            onChange={(e) => {
              setPasswordFilter(e.target.value as PasswordFilter);
              setPage(1);
            }}
            title="按密码强度筛选"
          >
            <option value="all">全部密码状态</option>
            <option value="strong">密码达标</option>
            <option value="weak">密码不达标</option>
            <option value="unknown">待核验</option>
            <option value="none">无密码</option>
          </select>
          <button
            className="btn btn-sm"
            disabled={shown.length === 0}
            onClick={() =>
              downloadCsv(
                `users_${new Date().toISOString().slice(0, 10)}.csv`,
                ["ID", "昵称", "用户名", "邮箱", "邀请码", "余额(SC)", "封禁", "禁言", "密码强度", "注册时间"],
                shown.map((u) => [
                  u.id,
                  u.name,
                  u.username,
                  u.email,
                  u.inviteCode ?? "",
                  u.coins,
                  u.banned ? "是" : "否",
                  u.muted ? "是" : "否",
                  passwordStateLabel(u),
                  new Date(u.createdAt).toLocaleString("zh-CN", { hour12: false }),
                ]),
              )
            }
          >
            ⬇︎ 导出 CSV
          </button>
        </div>
      </div>
      {batchMsg && <div className="alert alert-success">{batchMsg}</div>}
      <div className="flex" style={{ gap: 8, flexWrap: "wrap", alignItems: "center", marginBottom: 12 }}>
        <span className="badge badge-ok">密码达标 {passwordCounts.strong}</span>
        <span className="badge badge-live">密码不达标 {passwordCounts.weak}</span>
        <span className="badge badge-warn">待核验 {passwordCounts.unknown}</span>
        <span className="badge">无密码 {passwordCounts.none}</span>
        <span className="muted small">
          密码策略：{passwordPolicyOn ? "已开启" : "未开启"}；旧账号没有明文密码，将在下次密码登录时自动核验，不达标会强制改密。
        </span>
      </div>
      {selected.size > 0 && (
        <div className="batch-bar">
          <span>已选 {selected.size} 项</span>
          {canBan && (
            <>
              <button className="btn btn-sm btn-danger" onClick={() => batchFlag("banned", true, "封禁")}>
                批量封禁
              </button>
              <button className="btn btn-sm" onClick={() => batchFlag("banned", false, "解封")}>
                批量解封
              </button>
            </>
          )}
          {canMute && (
            <>
              <button className="btn btn-sm" onClick={() => batchFlag("muted", true, "禁言")}>
                批量禁言
              </button>
              <button className="btn btn-sm" onClick={() => batchFlag("muted", false, "解除禁言")}>
                批量解禁
              </button>
            </>
          )}
          <button className="btn btn-sm btn-ghost" onClick={clear}>
            取消选择
          </button>
        </div>
      )}
      <div className="table-wrap">
      <table className="table">
        <thead>
          <tr>
            <th style={{ width: 34 }}>
              <input
                type="checkbox"
                checked={allChecked(paged.map((u) => u.id))}
                onChange={() => toggleAll(paged.map((u) => u.id))}
                title="全选当前页"
              />
            </th>
            <th>用户</th>
            <th>邮箱</th>
            <th>邀请码</th>
            <th>余额</th>
            <th>角色</th>
            <th>权限</th>
            <th>状态</th>
            <th>密码强度</th>
            <th>注册时间</th>
            <th>操作</th>
          </tr>
        </thead>
        <tbody>
          {shown.length === 0 && (
            <tr>
              <td className="table-empty" colSpan={11}>
                没有匹配的用户
              </td>
            </tr>
          )}
          {paged.map((u) => (
            <tr key={u.id}>
              <td>
                <input
                  type="checkbox"
                  disabled={u.isSuperAdmin}
                  checked={selected.has(u.id)}
                  onChange={() => toggle(u.id)}
                />
              </td>
              <td>
                <div className="flex" style={{ gap: 10 }}>
                  <span className="avatar" style={{ width: 28, height: 28, fontSize: 12 }}>
                    {u.avatarUrl ? <img src={u.avatarUrl} alt="" /> : u.name?.[0] ?? "U"}
                  </span>
                  <div>
                    {u.name}
                    <div className="muted small">@{u.username}</div>
                  </div>
                </div>
              </td>
              <td className="muted">{u.email || "—"}</td>
              <td>
                {u.inviteCode ? (
                  <Link
                    to={`/admin/invites?code=${encodeURIComponent(u.inviteCode)}`}
                    className="badge"
                    title="到「邀请统计」看这个码注册的账号"
                  >
                    {u.inviteCode}
                  </Link>
                ) : (
                  <span className="muted">—</span>
                )}
              </td>
              <td>⭐ {u.coins}</td>
              <td>
                {userRoles[u.id] ? (
                  <span className="badge">{roleNames[userRoles[u.id]] ?? roleLabel(userRoles[u.id])}</span>
                ) : (
                  <span className="muted">—</span>
                )}
              </td>
              <td>
                {u.isSuperAdmin ? (
                  <span className="badge badge-ok">全部（超管）</span>
                ) : (userPerms[u.id] ?? []).length > 0 ? (
                  <span
                    className="badge"
                    title={(userPerms[u.id] ?? []).map((p) => permissionLabel(p)).join("、")}
                    style={{ cursor: "help" }}
                  >
                    {(userPerms[u.id] ?? []).length} 项权限
                  </span>
                ) : (
                  <span className="muted">—</span>
                )}
              </td>
              <td>
                {u.isSuperAdmin ? (
                  u.disabled ? (
                    <span className="badge badge-warn">已禁用</span>
                  ) : (
                    <span className="badge badge-ok">管理员</span>
                  )
                ) : (
                  <>
                    {u.banned && <span className="badge badge-live">封禁</span>}
                    {u.muted && <span className="badge badge-warn">禁言</span>}
                    {!u.banned && !u.muted && <span className="badge badge-ok">正常</span>}
                  </>
                )}
              </td>
              <td>
                {!u.hasPassword ? (
                  <span className="badge">无密码</span>
                ) : u.passwordStrength === true ? (
                  <span className="badge badge-ok">达标</span>
                ) : u.passwordStrength === false ? (
                  <span className="badge badge-live">不达标</span>
                ) : (
                  <span
                    className="badge badge-warn"
                    title="旧账号尚未在密码策略生效后登录过；下次密码登录时自动核验"
                  >
                    待核验
                  </span>
                )}
                {u.hasPassword && u.passwordCheckedAt > 0 && (
                  <div className="muted small">{new Date(u.passwordCheckedAt).toLocaleDateString()}</div>
                )}
              </td>
              <td className="muted">{new Date(u.createdAt).toLocaleDateString()}</td>
              <td>
                <div className="flex">
                  <button className="btn btn-sm" onClick={() => setEditing(u)}>
                    编辑
                  </button>
                  {u.isSuperAdmin ? (
                    <button
                      className={`btn btn-sm ${u.disabled ? "btn-danger" : ""}`}
                      onClick={() => setEnabled(u.id, u.disabled)}
                    >
                      {u.disabled ? "启用" : "禁用"}
                    </button>
                  ) : (
                    <>
                      {canBan && (
                        <button
                          className={`btn btn-sm ${u.banned ? "" : "btn-danger"}`}
                          onClick={() => flag(u.id, "banned", !u.banned)}
                        >
                          {u.banned ? "解封" : "封禁"}
                        </button>
                      )}
                      {canMute && (
                        <button className="btn btn-sm" onClick={() => flag(u.id, "muted", !u.muted)}>
                          {u.muted ? "解除禁言" : "禁言"}
                        </button>
                      )}
                    </>
                  )}
                </div>
                <div className="muted small" style={{ marginTop: 4, maxWidth: 190 }}>
                  {u.isSuperAdmin
                    ? u.disabled
                      ? "管理员账号已禁用，无法登录；点「启用」恢复"
                      : "管理员账号不可封禁/禁言，可用「禁用」整体停用"
                    : canBan
                      ? "直播平台只封不删，账号封禁后不可登录，但数据保留"
                      : canMute
                        ? "禁言后不能发弹幕，随时可以解除；不影响观看和充值"
                        : "没有封禁 / 禁言的权限"}
                </div>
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
      {editing && (
        <EditUserModal user={editing} onClose={() => setEditing(null)} onSaved={load} />
      )}
    </div>
  );
}
