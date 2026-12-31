import { useEffect, useState } from "react";
import { Link, Navigate, NavLink, Outlet, useLocation } from "react-router-dom";
import { useAuth } from "../../context/AuthContext";
import { get } from "../../lib/api";
import { hasAdminPerm } from "./permission-labels";

/**
 * 侧边栏菜单与所需权限键（任一命中即可见）。与服务端逐路由校验的权限键对应：
 * 受限管理员只看得到自己有权限的页面；"*" 表示仅超级管理员可见（对应接口是 SuperAdminGuard）。
 */
const LINKS: Array<{ to: string; label: string; end?: boolean; perms: string[] }> = [
  { to: "/admin", label: "📊 概览", end: true, perms: ["stats.read"] },
  { to: "/admin/users", label: "👤 用户管理", perms: ["users.read"] },
  { to: "/admin/roles", label: "🎭 角色与权限", perms: ["users.roles"] },
  { to: "/admin/invites", label: "🎟️ 邀请统计", perms: ["users.read", "users.invite"] },
  { to: "/admin/rooms", label: "📺 房间管理", perms: ["rooms.read"] },
  { to: "/admin/withdrawals", label: "💸 提现管理", perms: ["withdrawals.read"] },
  { to: "/admin/orders", label: "🧾 订单管理", perms: ["orders.read"] },
  { to: "/admin/recordings", label: "🎞️ 录播管理", perms: ["recordings.read"] },
  { to: "/admin/pv-recordings", label: "🔒 私密通话录像", perms: ["moderation.private_call"] },
  {
    to: "/admin/content",
    label: "📦 内容源管理",
    perms: ["content.read", "content.import", "rooms.health"],
  },
  { to: "/admin/videos", label: "🎬 视频库", perms: ["content.upload", "content.audit"] },
  { to: "/admin/broadcast-apps", label: "📋 开播申请", perms: ["users.perms"] },
  {
    to: "/admin/moderation",
    label: "🛡️ 内容治理",
    perms: ["moderation.report", "moderation.sensitive", "moderation.danmaku", "moderation.moments"],
  },
  { to: "/admin/audit", label: "📋 操作日志", perms: ["*"] },
  { to: "/admin/settings", label: "⚙️ 系统设置", perms: ["system.config", "system.features", "system.announce"] },
];

export default function AdminLayout() {
  const { user, loading, isAdmin, isSuperAdmin } = useAuth();
  const location = useLocation();
  // 短链跳转（跳跳猫）后台地址：服务端按 JUMP_ADMIN_DOMAIN / JUMP_ADMIN_URL 下发；没配置时为空
  const [jumpAdminUrl, setJumpAdminUrl] = useState("");
  useEffect(() => {
    let alive = true;
    get<{ url?: string }>("/system/jump-admin")
      .then((r) => {
        if (alive && typeof r?.url === "string") setJumpAdminUrl(r.url);
      })
      .catch(() => undefined);
    return () => {
      alive = false;
    };
  }, []);

  // 会话加载中先不渲染，避免误闪 403
  if (loading) {
    return <div className="empty container">加载中…</div>;
  }
  // 未登录 → 登录页；已登录但无管理权限 → 403 提示（API 侧本就有守卫，这里挡住 UI）
  if (!user) {
    return <Navigate to={`/login?redirect=${encodeURIComponent(location.pathname)}`} replace />;
  }
  if (!isAdmin) {
    return (
      <div className="status-page">
        <span className="status-icon">🚫</span>
        <h2>无权访问</h2>
        <p className="muted">该页面仅限管理员使用</p>
        <Link className="btn btn-primary" to="/">
          返回首页
        </Link>
      </div>
    );
  }

  const visible = (perms: string[]) =>
    isSuperAdmin || perms.some((p) => hasAdminPerm(user?.permissions, p));
  const links = LINKS.filter((l) => visible(l.perms));
  // 直达一个自己没权限的页面：不渲染页面内容（接口会 403），给出明确提示
  // 旧链接兼容：/admin/content?tab=videos 会由内容源管理页重定向到 /admin/videos；
  // 只有 content.upload / content.audit 的账号也要先放行这个地址，不能卡在「没有权限」
  const legacyVideosRedirect =
    location.pathname === "/admin/content" &&
    new URLSearchParams(location.search).get("tab") === "videos" &&
    visible(["content.upload", "content.audit"]);
  // 旧的「权限管理」页（/admin/rbac）已合并到「角色与权限」，保留重定向入口
  const legacyRbacRedirect = location.pathname === "/admin/rbac" && visible(["users.roles"]);
  const pageAllowed =
    isSuperAdmin ||
    legacyVideosRedirect ||
    legacyRbacRedirect ||
    LINKS.some(
      (l) =>
        visible(l.perms) &&
        (l.end ? location.pathname === l.to : location.pathname.startsWith(l.to)),
    );
  // 一条菜单都没有的受限管理员：至少能回到前台
  if (links.length === 0) {
    return (
      <div className="status-page">
        <span className="status-icon">🔒</span>
        <h2>后台没有分配给你的权限</h2>
        <p className="muted">请联系超级管理员在「角色与权限」里为你的账号分配角色</p>
        <Link className="btn btn-primary" to="/">
          返回首页
        </Link>
      </div>
    );
  }

  return (
    <div className="admin-layout">
      <aside className="admin-sidebar">
        {links.map((l) => (
          <NavLink key={l.to} to={l.to} end={l.end}>
            {l.label}
          </NavLink>
        ))}
        {jumpAdminUrl && isSuperAdmin && (
          <a
            href={jumpAdminUrl}
            target="_blank"
            rel="noopener noreferrer"
            data-testid="admin-jump-link"
            onClick={(e) => {
              e.preventDefault();
              const w = window.open("about:blank", "_blank");
              get<{ url?: string }>("/admin/jump-sso")
                .then((r) => {
                  if (!r?.url) throw new Error("短链跳转后台未配置");
                  if (w) w.location.href = r.url;
                  else window.location.href = r.url;
                })
                .catch((err: unknown) => {
                  w?.close();
                  window.alert(`打开短链跳转后台失败：${err instanceof Error ? err.message : "未知错误"}`);
                });
            }}
          >
            🔗 短链跳转
          </a>
        )}
      </aside>
      <main className="admin-content">
        {pageAllowed ? (
          <Outlet />
        ) : (
          <div className="status-page">
            <span className="status-icon">🚫</span>
            <h2>没有访问该页面的权限</h2>
            <p className="muted">如需使用请联系超级管理员分配对应权限</p>
            <Link className="btn btn-primary" to={links[0].to}>
              返回{links[0].label.replace(/^\S+\s/, "")}
            </Link>
          </div>
        )}
      </main>
    </div>
  );
}
