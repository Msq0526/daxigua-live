import { Link } from "react-router-dom";

export default function Maintenance({ message }: { message?: string }) {
  return (
    <div className="status-page">
      <span className="status-icon">🔧</span>
      <h2>系统维护中</h2>
      <p className="muted" style={{ margin: 0, maxWidth: 420 }}>
        {message || "平台正在进行维护，请稍后再试"}
      </p>
      {/* 逃生通道：管理员若被困在本页（旧页面/缓存态），仍可从这里找到登录入口 */}
      <div
        className="card"
        style={{
          marginTop: 28,
          padding: "14px 22px",
          display: "flex",
          alignItems: "center",
          gap: 12,
          flexWrap: "wrap",
          justifyContent: "center",
        }}
      >
        <span className="small" style={{ color: "var(--text-dim)" }}>
          管理员？
        </span>
        <Link className="btn btn-sm btn-primary" to="/login" style={{ textDecoration: "none" }}>
          前往登录
        </Link>
      </div>
    </div>
  );
}
