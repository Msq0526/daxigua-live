import { useEffect, useState } from "react";
import { NavLink, Link, useNavigate } from "react-router-dom";
import { useAuth } from "../context/AuthContext";
import { applyTheme, getTheme, type Theme } from "../lib/theme";
import { get } from "../lib/api";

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
  return { active: active || (expiresAt !== undefined && Number(expiresAt) > Date.now()), expiresAt };
}

function formatExpiry(v: number | string | undefined): string {
  if (v === undefined) return "";
  const t = typeof v === "number" ? (v < 1e12 ? v * 1000 : v) : Date.parse(v);
  if (!Number.isFinite(t)) return String(v);
  return new Date(t).toLocaleString("zh-CN", { hour12: false });
}

export default function TopBar() {
  const { user, isAdmin, hasUserPerm, logout } = useAuth();
  const navigate = useNavigate();
  const [theme, setTheme] = useState<Theme>(getTheme);
  const [vip, setVip] = useState<{ active: boolean; expiresAt?: number | string }>({
    active: false,
  });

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
          <NavLink to="/" end>
            首页
          </NavLink>
          <NavLink to="/live-list">直播广场</NavLink>
          <NavLink to="/vod">🎬 影视</NavLink>
          {user && <NavLink to="/dashboard">我的房间</NavLink>}
          {/* 免费直播入口：仅管理员或持有 external_source 权限者可见 */}
          {user && (isAdmin || hasUserPerm("external_source")) && (
            <NavLink to="/external">免费直播</NavLink>
          )}
          <NavLink to="/recharge">充值</NavLink>
          <NavLink to="/levels">充值等级</NavLink>
          <NavLink to="/app">📱 下载 App</NavLink>
          <NavLink to="/tv">📺 电视频道</NavLink>
          <NavLink to="/withdrawal">提现</NavLink>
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
            <>
              <Link to="/profile" className="flex" style={{ gap: 8, color: "inherit" }} title="个人中心">
                <span className="avatar">
                  {user.avatarUrl ? <img src={user.avatarUrl} alt="" /> : user.name?.[0] ?? "U"}
                </span>
                <span className="small">
                  {user.name}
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
              </Link>
              <button className="btn btn-sm btn-ghost" onClick={onLogout}>
                退出
              </button>
            </>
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
