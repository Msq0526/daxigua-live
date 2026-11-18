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
          <Link to="/levels">充值等级</Link>
          {/*
            按用户要求收敛页脚入口：
            - 充值/提现/电视频道等涉及资金与内部功能的入口不再对全站访客（含未登录）暴露，
              收入登录后的用户下拉菜单与个人中心，页脚只保留公开、无资金属性的入口。
          */}
        </nav>
        <span className="muted small">
          大西瓜直播 · 西瓜币经济 · © {new Date().getFullYear()} 大西瓜直播
        </span>
      </div>
    </footer>
  );
}
