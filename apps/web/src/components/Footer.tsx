import { Link } from "react-router-dom";
import { useAuth } from "../context/AuthContext";

export default function Footer() {
  const { isAdmin } = useAuth();
  return (
    <footer className="footer">
      <div className="footer-inner">
        <div className="footer-brand">
          <span className="logo-mark" style={{ width: 24, height: 24, fontSize: 13 }}>
            🍉
          </span>
          <span>大西瓜直播</span>
        </div>
        <nav className="footer-links">
          <Link to="/live-list">直播广场</Link>
          <Link to="/recharge">充值</Link>
          <Link to="/levels">充值等级</Link>
          <Link to="/withdrawal">提现</Link>
          {/* 从主导航瘦身的入口：页脚保底 */}
          <Link to="/tv">电视频道</Link>
          {isAdmin && <Link to="/external">免费直播源管理</Link>}
        </nav>
        <span className="muted small">
          大西瓜直播 · 西瓜币经济 · © {new Date().getFullYear()} 大西瓜直播
        </span>
      </div>
    </footer>
  );
}
