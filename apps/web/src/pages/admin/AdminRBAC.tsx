import { useEffect, useMemo, useState } from "react";
import { get, post } from "../../lib/api";
import {
  PERMISSION_GROUPS,
  PERMISSION_OPTIONS,
  permissionLabel,
  permissionShortLabel,
} from "./permission-labels";

/** /admin/users 返回的用户投影 */
interface AdminUser {
  id: string;
  name: string;
  username: string;
  email?: string;
  isSuperAdmin: boolean;
}

/**
 * 权限分配页：左侧选账号，右侧分配权限。
 * 权限点多，所以右侧做了「分类下拉 → 模块分组 → 权限项」三层：
 * - 顶部下拉先选大类（用户管理 / 直播间 / 内容治理 …），可只看一类；
 * - 每组可折叠/展开，组头有「本组全选 / 清空」，支持按权限中文名/权限键搜索；
 * - 已选权限区把当前勾选项按组显示，可一键移除；
 * - 有通配键（如 users.*）时，组内细项变灰并提示已被通配覆盖，仍可保留（通配键本身可单独取消）。
 * 保存时仍提交完整权限点数组，后端接口/数据格式不变。
 */
export default function AdminRBAC() {
  const [users, setUsers] = useState<AdminUser[]>([]);
  const [selectedId, setSelectedId] = useState("");
  const [perms, setPerms] = useState<string[]>([]);
  const [loadingPerms, setLoadingPerms] = useState(false);
  const [search, setSearch] = useState("");
  const [msg, setMsg] = useState("");
  const [err, setErr] = useState("");
  /** 权限搜索（按中文名 / 权限键过滤） */
  const [permQuery, setPermQuery] = useState("");
  /** 分类下拉："" = 全部权限 */
  const [groupFilter, setGroupFilter] = useState("");
  /** 当前折叠的分组（只影响显示，不影响勾选） */
  const [collapsed, setCollapsed] = useState<Set<string>>(new Set());
  const [saving, setSaving] = useState(false);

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

  const savePerms = async () => {
    if (saving) return;
    setSaving(true);
    try {
      await run(
        () => post("/admin/user-perms-set", { userId: selectedId, perms }),
        "权限已保存，该账号重新登录后生效",
      );
    } finally {
      setSaving(false);
    }
  };

  const clearPerms = () => {
    if (!selectedId) return;
    if (!confirm(`确认清除「${selected?.name ?? selectedId}」的全部账号级权限？该账号将回落到默认角色权限。`)) return;
    void run(
      () => post("/admin/user-perms-clear", { userId: selectedId }),
      "权限已清除，该账号回落到默认角色权限",
    );
  };

  const isSuper = !!selected?.isSuperAdmin;

  /** 本组全部权限点（通配键 + 细项） */
  const groupPerms = (g: (typeof PERMISSION_GROUPS)[number]) => g.perms;
  /** 通配键是否已选 */
  const hasWildcard = (g: (typeof PERMISSION_GROUPS)[number]) =>
    !!g.wildcard && perms.includes(g.wildcard);

  /** 当前筛选条件下要显示的分组：分类 + 搜索双重过滤 */
  const visibleGroups = useMemo(() => {
    const q = permQuery.trim().toLowerCase();
    return PERMISSION_GROUPS.filter((g) => {
      if (groupFilter && g.key !== groupFilter) return false;
      if (!q) return true;
      return (
        g.label.toLowerCase().includes(q) ||
        g.desc.toLowerCase().includes(q) ||
        g.perms.some(
          (p) =>
            p.toLowerCase().includes(q) ||
            permissionLabel(p).toLowerCase().includes(q) ||
            permissionShortLabel(p).toLowerCase().includes(q),
        )
      );
    }).map((g) => {
      // 有搜索词时只保留命中的权限项（组本身命中则整组展示）
      if (!q) return { ...g, shownPerms: g.perms };
      const groupHit =
        g.label.toLowerCase().includes(q) || g.desc.toLowerCase().includes(q);
      return {
        ...g,
        shownPerms: groupHit
          ? g.perms
          : g.perms.filter(
              (p) =>
                p.toLowerCase().includes(q) ||
                permissionLabel(p).toLowerCase().includes(q) ||
                permissionShortLabel(p).toLowerCase().includes(q),
            ),
      };
    }).filter((g) => g.shownPerms.length > 0);
  }, [groupFilter, permQuery]);

  const toggleCollapse = (key: string) => {
    setCollapsed((prev) => {
      const next = new Set(prev);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      return next;
    });
  };

  /** 把一组权限加入 / 移出（通配键 + 全部细项） */
  const setGroup = (g: (typeof PERMISSION_GROUPS)[number], on: boolean) => {
    const all = groupPerms(g);
    setPerms((prev) => {
      if (on) return Array.from(new Set([...prev, ...all]));
      return prev.filter((p) => !all.includes(p));
    });
  };

  /** 已选权限（按分组归类，便于快速核对/移除） */
  const selectedByGroup = useMemo(() => {
    const picked = new Set(perms);
    return PERMISSION_GROUPS.map((g) => ({
      group: g,
      items: g.perms.filter((p) => picked.has(p)),
    })).filter((x) => x.items.length > 0);
  }, [perms]);

  /** 快捷选择：全选当前筛选结果 / 清空当前筛选结果 */
  const selectVisible = () => {
    const all = visibleGroups.flatMap((g) => g.shownPerms);
    setPerms((prev) => Array.from(new Set([...prev, ...all])));
  };
  const clearVisible = () => {
    const all = new Set(visibleGroups.flatMap((g) => g.shownPerms));
    setPerms((prev) => prev.filter((p) => !all.has(p)));
  };

  const renderPermRow = (g: (typeof PERMISSION_GROUPS)[number], p: string) => {
    const checked = perms.includes(p);
    const covered = p !== g.wildcard && hasWildcard(g);
    return (
      <label
        className="flex small"
        key={p}
        title={permissionLabel(p)}
        style={{ opacity: covered ? 0.75 : 1, marginBottom: 6 }}
      >
        <input type="checkbox" checked={checked} onChange={() => toggle(p)} />
        <span>
          {p === g.wildcard ? `本模块全部（${permissionShortLabel(p)}）` : permissionShortLabel(p)}
          {covered && (
            <span className="muted" style={{ fontSize: 11 }}>（已由通配键覆盖）</span>
          )}
          <br />
          <span className="muted" style={{ fontSize: 11 }}>{p}</span>
        </span>
      </label>
    );
  };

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
                {PERMISSION_GROUPS.map((g) => (
                  <div
                    key={g.key}
                    style={{ width: "100%", marginBottom: 6 }}
                  >
                    <div className="small" style={{ fontWeight: 600, marginBottom: 4 }}>{g.label}</div>
                    <div className="flex wrap" style={{ gap: 8 }}>
                      {g.perms.map((p) => (
                        <label className="flex small muted" key={p} title={permissionLabel(p)} style={{ opacity: 0.6 }}>
                          <input type="checkbox" disabled checked={false} readOnly />
                          <span>{permissionShortLabel(p)}</span>
                        </label>
                      ))}
                    </div>
                  </div>
                ))}
              </div>
            </div>
          ) : loadingPerms ? (
            <p className="muted small">加载中…</p>
          ) : (
            <>
              {/* 分类下拉 + 权限搜索 */}
              <div className="flex" style={{ gap: 8, marginBottom: 10, flexWrap: "wrap" }}>
                <select
                  className="input"
                  style={{ flex: 1, minWidth: 160 }}
                  value={groupFilter}
                  onChange={(e) => setGroupFilter(e.target.value)}
                  aria-label="按大类筛选权限"
                >
                  <option value="">全部权限（{PERMISSION_OPTIONS.length} 项）</option>
                  {PERMISSION_GROUPS.map((g) => (
                    <option key={g.key} value={g.key}>
                      {g.label}（{g.perms.length} 项）
                    </option>
                  ))}
                </select>
                <input
                  className="input"
                  style={{ flex: 1, minWidth: 160 }}
                  placeholder="🔍 搜索权限名称 / 键…"
                  value={permQuery}
                  onChange={(e) => setPermQuery(e.target.value)}
                />
              </div>
              <div className="flex" style={{ gap: 8, marginBottom: 10, flexWrap: "wrap" }}>
                <button className="btn btn-sm" type="button" onClick={selectVisible}>
                  勾选当前显示
                </button>
                <button className="btn btn-sm" type="button" onClick={clearVisible}>
                  取消当前显示
                </button>
                <span className="muted small" style={{ alignSelf: "center" }}>
                  已选 {perms.length} 项
                </span>
              </div>

              {/* 已选权限速览：按模块列出，可直接移除 */}
              {selectedByGroup.length > 0 && (
                <div
                  style={{
                    border: "1px solid var(--border)",
                    borderRadius: 8,
                    padding: "8px 10px",
                    marginBottom: 12,
                  }}
                >
                  <div className="small" style={{ fontWeight: 600, marginBottom: 6 }}>已选权限</div>
                  {selectedByGroup.map(({ group: g, items }) => (
                    <div key={g.key} style={{ marginBottom: 4 }}>
                      <span className="muted small">{g.label}：</span>
                      {items.map((p) => (
                        <button
                          key={p}
                          type="button"
                          className="badge"
                          title={`移除 ${permissionLabel(p)}`}
                          style={{ margin: "0 4px 4px 0", cursor: "pointer" }}
                          onClick={() => toggle(p)}
                        >
                          {permissionShortLabel(p)} ×
                        </button>
                      ))}
                    </div>
                  ))}
                </div>
              )}

              {/* 分组权限：每组可折叠，组头能全组勾选/清空 */}
              {visibleGroups.length === 0 ? (
                <p className="muted small" style={{ margin: 0 }}>没有匹配的权限</p>
              ) : (
                visibleGroups.map((g) => {
                  const isCollapsed = collapsed.has(g.key);
                  const checkedCount = g.perms.filter((p) => perms.includes(p)).length;
                  const allOn = checkedCount === g.perms.length;
                  return (
                    <div
                      key={g.key}
                      style={{
                        border: "1px solid var(--border)",
                        borderRadius: 8,
                        marginBottom: 10,
                        overflow: "hidden",
                      }}
                    >
                      <div
                        className="flex between"
                        style={{
                          alignItems: "center",
                          padding: "8px 10px",
                          cursor: "pointer",
                          background: "var(--bg2, rgba(0,0,0,.03))",
                        }}
                        onClick={() => toggleCollapse(g.key)}
                      >
                        <div className="small">
                          <span style={{ fontWeight: 600 }}>
                            {isCollapsed ? "▸" : "▾"} {g.label}
                          </span>
                          <span className="muted" style={{ marginLeft: 8 }}>
                            {checkedCount}/{g.perms.length}
                          </span>
                          <div className="muted" style={{ fontSize: 11 }}>{g.desc}</div>
                        </div>
                        <div className="flex" style={{ gap: 6 }} onClick={(e) => e.stopPropagation()}>
                          <button
                            className="btn btn-sm"
                            type="button"
                            onClick={() => setGroup(g, !allOn)}
                          >
                            {allOn ? "清空本组" : "全选本组"}
                          </button>
                        </div>
                      </div>
                      {!isCollapsed && (
                        <div
                          style={{
                            padding: "8px 10px",
                            display: "grid",
                            gridTemplateColumns: "repeat(auto-fill, minmax(220px, 1fr))",
                            gap: "2px 12px",
                          }}
                        >
                          {g.shownPerms.map((p) => renderPermRow(g, p))}
                        </div>
                      )}
                    </div>
                  );
                })
              )}

              <div className="flex" style={{ gap: 8, marginTop: 14, flexWrap: "wrap" }}>
                <button className="btn btn-primary" onClick={savePerms} disabled={saving}>
                  {saving ? "保存中…" : "保存权限"}
                </button>
                <button className="btn btn-ghost" onClick={clearPerms}>
                  清除权限
                </button>
              </div>
              <p className="muted small" style={{ marginTop: 8 }}>
                提示：勾选通配键（如「用户管理」本身）即拥有该模块全部细项；细项可单独授予，通配键可单独取消。
              </p>
            </>
          )}
        </div>
      </div>
    </div>
  );
}
