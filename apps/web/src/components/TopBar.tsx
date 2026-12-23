import { useEffect, useState } from "react";
import { NavLink, Link, useNavigate } from "react-router-dom";
import { useAuth } from "../context/AuthContext";
import { applyTheme, getTheme, type Theme } from "../lib/theme";
import { get, serverNow } from "../lib/api";

interface VipStatus {
  active?: boolean;
  isActive?: boolean;
  expiresAt?: number | string;
  expireAt?: number | string;
  expires?: number | string;
}

/** 归一化 VIP 状态：兼容 active/isActive 与多种到期时间字段命名 */
function normalizeVip(r: VipStatus | null | undefined): { active: boolean; expiresAt?: number | string } {
  if (!r) return { active: false };
  const active = r.active === true || r.isActive === true;
  const raw = r.expiresAt ?? r.expireAt ?? r.expires;
  const expiresAt = raw !== undefined && raw !== null ? raw : undefined;
  return { active: active || (expiresAt !== undefined && Number(expiresAt) > serverNow()), expiresAt };
}

function formatExpiry(v: number | string | undefined): string {
  if (v === undefined) return "";
  const t = typeof v === "number" ? (v < 1e12 ? v * 1000 : v) : Date.parse(v);
  if (!Number.isFinite(t)) return String(v);
  return new Date(t).toLocaleString("zh-CN", { hour12: false });
}

export default function TopBar() {
  const { user, isAdmin, isSuperAdmin, hasUserPerm, logout } = useAuth();
  const navigate = useNavigate();
  const [theme, setTheme] = useState<Theme>(getTheme);
  const [vip, setVip] = useState<{ active: boolean; expiresAt?: number | string }>({
    active: false,
  });
  const [menuOpen, setMenuOpen] = useState(false);
  // 影视库开没开（后台功能开关，默认关）：关着时导航里不出「影视」
  const [vodEnabled, setVodEnabled] = useState(false);
  const [momentsEnabled, setMomentsEnabled] = useState(true);

  useEffect(() => {
    let cancelled = false;
    get<{ vodEnabled?: boolean; momentsEnabled?: boolean }>("/system/features")
      .then((r) => {
        if (!cancelled) {
          setVodEnabled(r?.vodEnabled === true);
          setMomentsEnabled(r?.momentsEnabled !== false);
        }
      })
      .catch(() => undefined);
    return () => {
      cancelled = true;
    };
  }, []);

  // 会员状态：接口未就绪/未登录/请求失败时静默跳过，不影响顶栏
  useEffect(() => {
    if (!user) {
      setVip({ active: false });
      return;
    }
    let cancelled = false;
    get<VipStatus>("/vip/status")
      .then((r) => {
        if (!cancelled) setVip(normalizeVip(r));
      })
      .catch(() => undefined);
    return () => {
      cancelled = true;
    };
  }, [user]);

  const toggleTheme = () => {
    const next: Theme = theme === "dark" ? "light" : "dark";
    applyTheme(next);
    setTheme(next);
  };

  const onLogout = async () => {
    await logout();
    navigate("/");
  };

  return (
    <header className="topbar">
      <div className="topbar-inner">
        <Link to="/" className="logo">
          <span className="logo-mark">🍉</span>
          大西瓜直播
        </Link>
        <nav className="nav-links">
          <NavLink to="/live-list">直播广场</NavLink>
          {user && momentsEnabled && <NavLink to="/moments">瓜友圈</NavLink>}
          {vodEnabled && <NavLink to="/vod">影视</NavLink>}
          {/* 下载 App：公开入口，未登录游客同样可见 */}
          <NavLink to="/app">下载 App</NavLink>
          {isAdmin && <NavLink to="/admin">管理后台</NavLink>}
        </nav>
        <div className="flex">
          <button
            className="theme-toggle"
            onClick={toggleTheme}
            title={theme === "dark" ? "切换到浅色模式" : "切换到深色模式"}
            aria-label={theme === "dark" ? "切换到浅色模式" : "切换到深色模式"}
          >
            {theme === "dark" ? "☀️" : "🌙"}
          </button>
          {user ? (
            <div style={{ position: "relative" }}>
              <button
                className="flex"
                style={{ gap: 8, color: "inherit", background: "none", border: "none", cursor: "pointer", padding: 0 }}
                title="个人中心"
                onClick={() => setMenuOpen((o) => !o)}
              >
                <span className="avatar">
                  {user.avatarUrl ? <img src={user.avatarUrl} alt="" /> : user.name?.[0] ?? "U"}
                </span>
                <span className="small">
                  {user.name}
                  {user.isSuperAdmin && (
                    <span
                      title="管理员（平台最高权限）"
                      style={{ marginLeft: 6, padding: "1px 6px", borderRadius: 4, fontSize: 11, background: "var(--accent)", color: "#fff", cursor: "default" }}
                      aria-label="管理员"
                    >
                      管理员
                    </span>
                  )}
                  {user.levelBadge && (
                    <span
                      title="充值等级（累计充值定级）"
                      style={{ marginLeft: 4, cursor: "default" }}
                      aria-label="充值等级"
                    >
                      {user.levelBadge}
                    </span>
                  )}
                  {vip.active && (
                    <span
                      title={formatExpiry(vip.expiresAt) ? `会员到期：${formatExpiry(vip.expiresAt)}` : "会员生效中"}
                      style={{ marginLeft: 4, cursor: "default" }}
                      aria-label="会员"
                    >
                      👑
                    </span>
                  )}
                </span>
              </button>
              {menuOpen && (
                <nav className="topbar-menu" onMouseLeave={() => setMenuOpen(false)}>
                  {/* 主播类入口：超管是纯管理角色，不开播不房主；持权限的主播保留 */}
                  {!isSuperAdmin && <NavLink to="/dashboard" onClick={() => setMenuOpen(false)}>我的房间</NavLink>}
                  {!isSuperAdmin && hasUserPerm("external_source") && (
                    <NavLink to="/admin/content" onClick={() => setMenuOpen(false)}>免费直播源管理</NavLink>
                  )}
                  {/* 充值/提现/等级：从主导航瘦身移到用户下拉，路由保留；admin 不消费不充值，隐藏资金类入口 */}
                  {!isSuperAdmin && <NavLink to="/recharge" onClick={() => setMenuOpen(false)}>充值</NavLink>}
                  {!isSuperAdmin && <NavLink to="/withdrawal" onClick={() => setMenuOpen(false)}>提现</NavLink>}
                  {!isSuperAdmin && <NavLink to="/levels" onClick={() => setMenuOpen(false)}>充值等级</NavLink>}
                  <NavLink to="/profile" onClick={() => setMenuOpen(false)}>个人中心</NavLink>
                  <button
                    className="topbar-menu-logout"
                    onClick={() => {
                      setMenuOpen(false);
                      void onLogout();
                    }}
                  >
                    退出登录
                  </button>
                </nav>
              )}
            </div>
          ) : (
            <>
              <Link className="btn btn-sm" to="/login">
                登录
              </Link>
              <Link className="btn btn-sm btn-primary" to="/register">
                注册
              </Link>
            </>
          )}
        </div>
      </div>
    </header>
  );
}
