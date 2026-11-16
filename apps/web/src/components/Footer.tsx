import { Link } from "react-router-dom";

export default function Footer() {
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
          <Link to="/withdrawal">提现</Link>
        </nav>
        <span className="muted small">
          大西瓜直播 · 西瓜币经济 · © {new Date().getFullYear()} 大西瓜直播
        </span>
      </div>
    </footer>
  );
}
