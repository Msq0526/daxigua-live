import { useEffect, useState, type FormEvent } from "react";
import { Link, useNavigate, useSearchParams } from "react-router-dom";
import { PASSWORD_POLICY_HINT, passwordMeetsPolicy } from "@starlive/shared";
import { useAuth } from "../context/AuthContext";
import { get } from "../lib/api";

export default function Login() {
  const { login, forceChangePassword } = useAuth();
  const navigate = useNavigate();
  const [searchParams, setSearchParams] = useSearchParams();
  const [account, setAccount] = useState("");
  const [password, setPassword] = useState("");
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const [oauth, setOauth] = useState<{ enabled: boolean; name: string } | null>(null);
  const [forceChange, setForceChange] = useState(false);
  const [newPassword, setNewPassword] = useState("");
  const [confirmPassword, setConfirmPassword] = useState("");

  useEffect(() => {
    get<{ enabled: boolean; name: string }>("/auth/oauth-status")
      .then(setOauth)
      .catch(() => undefined);
    // OAuth 回调失败时带回的错误信息
    const oauthError = searchParams.get("oauth_error");
    if (oauthError) {
      setError(oauthError);
      setSearchParams({}, { replace: true });
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const onSubmit = async (e: FormEvent) => {
    e.preventDefault();
    setBusy(true);
    setError("");
    try {
      // 仅允许站内路径回跳，防开放重定向
      const redirect = searchParams.get("redirect");
      const target = redirect && redirect.startsWith("/") && !redirect.startsWith("//") ? redirect : "/";
      if (forceChange) {
        if (newPassword !== confirmPassword) {
          setError("两次输入的新密码不一致");
          return;
        }
        if (!passwordMeetsPolicy(newPassword)) {
          setError(`新密码需满足：${PASSWORD_POLICY_HINT}`);
          return;
        }
        await forceChangePassword(account, password, newPassword);
        navigate(target);
        return;
      }
      const result = await login(account, password);
      if (result.passwordChangeRequired) {
        setForceChange(true);
        setNewPassword("");
        setConfirmPassword("");
        return;
      }
      navigate(target);
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="container">
      <div className="auth-wrap">
        <div className="auth-head">
          <span className="auth-mark">🍉</span>
          <h2>欢迎回来</h2>
          <p>登录大西瓜直播，继续你的直播之旅</p>
        </div>
        <div className="card">
          <form onSubmit={onSubmit}>
          {error && <div className="alert alert-error">{error}</div>}
          {forceChange && (
            <div className="alert alert-error">
              当前密码强度不达标，必须先修改密码后才能登录。
            </div>
          )}
          <div className="field">
            <label>用户名 / 邮箱</label>
            <input
              className="input"
              name="username"
              autoComplete="username"
              spellCheck={false}
              value={account}
              readOnly={forceChange}
              onChange={(e) => setAccount(e.target.value)}
              required
            />
          </div>
          <div className="field">
            <label>密码</label>
            <input
              className="input"
              type="password"
              name="password"
              autoComplete="current-password"
              value={password}
              readOnly={forceChange}
              onChange={(e) => setPassword(e.target.value)}
              required
            />
          </div>
          {forceChange && (
            <>
              <div className="field">
                <label>新密码（至少 10 位，含大小写字母、数字、特殊符号）</label>
                <input
                  className="input"
                  type="password"
                  name="new-password"
                  autoComplete="new-password"
                  value={newPassword}
                  onChange={(e) => setNewPassword(e.target.value)}
                  required
                />
              </div>
              <div className="field">
                <label>确认新密码</label>
                <input
                  className="input"
                  type="password"
                  name="confirm-password"
                  autoComplete="new-password"
                  value={confirmPassword}
                  onChange={(e) => setConfirmPassword(e.target.value)}
                  required
                />
                <p className="small muted" style={{ margin: "6px 0 0" }}>
                  需满足：{PASSWORD_POLICY_HINT}
                </p>
              </div>
            </>
          )}
          <button className="btn btn-primary" style={{ width: "100%" }} disabled={busy}>
            {busy ? (forceChange ? "修改中…" : "登录中…") : forceChange ? "修改密码并登录" : "登录"}
          </button>
          {forceChange && (
            <button
              type="button"
              className="btn"
              style={{ width: "100%", marginTop: 8 }}
              disabled={busy}
              onClick={() => {
                setForceChange(false);
                setNewPassword("");
                setConfirmPassword("");
                setError("");
              }}
            >
              返回登录
            </button>
          )}
          </form>
          {!forceChange && oauth?.enabled && (
            <>
              <div className="flex" style={{ gap: 10, margin: "16px 0" }}>
                <span style={{ flex: 1, height: 1, background: "var(--border)" }} />
                <span className="small muted">或</span>
                <span style={{ flex: 1, height: 1, background: "var(--border)" }} />
              </div>
              <a className="btn" style={{ width: "100%" }} href="/api/auth/oauth-initiate?redirect=/">
                使用 {oauth.name} 登录
              </a>
            </>
          )}
          <p className="small muted" style={{ marginTop: 16, textAlign: "center" }}>
            还没有账号？<Link to={{ pathname: "/register", search: window.location.search }}>立即注册</Link>
          </p>
        </div>
      </div>
    </div>
  );
}
