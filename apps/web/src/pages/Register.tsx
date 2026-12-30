import { useEffect, useRef, useState, type FormEvent } from "react";
import { Link, useNavigate, useSearchParams } from "react-router-dom";
import { PASSWORD_POLICY_HINT, passwordMeetsPolicy } from "@starlive/shared";
import { useAuth } from "../context/AuthContext";
import { get, post } from "../lib/api";

export default function Register() {
  const { register } = useAuth();
  const navigate = useNavigate();
  const [search] = useSearchParams();
  const [username, setUsername] = useState("");
  const [email, setEmail] = useState("");
  const [code, setCode] = useState("");
  const [password, setPassword] = useState("");
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const [busy, setBusy] = useState(false);
  const [sending, setSending] = useState(false);
  const [regOpen, setRegOpen] = useState(true);
  // 注册要不要邮箱验证码：跟服务器的配置（.env 的 EMAIL_VERIFY_REQUIRED）走。关着时不出邮箱和验证码栏，
  // 只要用户名和密码。拿不到配置 / 老版本服务器不下发这一项 → 按要验证处理
  const [needVerify, setNeedVerify] = useState(true);
  // 邀请码一栏（选填）：后台的功能开关管；老版本服务器不下发这一项 → 不出这一栏（它也记不了邀请码）。
  // 从邀请链接进来（/register?invite=码）时先填好
  const [inviteOn, setInviteOn] = useState(false);
  const [passwordPolicyOn, setPasswordPolicyOn] = useState(false);
  const [inviteCode, setInviteCode] = useState(() => search.get("invite")?.trim().slice(0, 32) ?? "");
  // 从带邀请码的链接进来：邀请码自动填入且不可修改；不带邀请码进来时仍是选填可改
  const [inviteLocked, setInviteLocked] = useState(() => !!search.get("invite")?.trim());
  useEffect(() => {
    const fromUrl = search.get("invite")?.trim().slice(0, 32) ?? "";
    setInviteCode(fromUrl);
    setInviteLocked(!!fromUrl);
  }, [search]);
  const [countdown, setCountdown] = useState(0);
  const timer = useRef<ReturnType<typeof setInterval> | null>(null);

  useEffect(() => {
    get<{
      registrationEnabled: boolean;
      emailVerifyRequired?: boolean;
      inviteCodeEnabled?: boolean;
      passwordPolicyEnabled?: boolean;
    }>("/system/features")
      .then((f) => {
        setRegOpen(f.registrationEnabled !== false);
        setNeedVerify(f.emailVerifyRequired !== false);
        setInviteOn(f.inviteCodeEnabled === true);
        setPasswordPolicyOn(f.passwordPolicyEnabled === true);
      })
      .catch(() => undefined);
  }, []);

  useEffect(() => {
    // 组件卸载时清理倒计时，避免内存泄漏
    return () => {
      if (timer.current) clearInterval(timer.current);
    };
  }, []);

  const startCountdown = (secs: number) => {
    setCountdown(secs);
    if (timer.current) clearInterval(timer.current);
    timer.current = setInterval(() => {
      setCountdown((c) => {
        if (c <= 1) {
          if (timer.current) clearInterval(timer.current);
          return 0;
        }
        return c - 1;
      });
    }, 1000);
  };

  const sendCode = async () => {
    if (!email.trim()) {
      setError("请先输入邮箱");
      return;
    }
    setSending(true);
    setError("");
    setNotice("");
    try {
      const r = await post<{ ok: boolean; expireMinutes: number; devCode?: string }>(
        "/auth/send-code",
        { email: email.trim() },
      );
      startCountdown(60);
      setNotice(
        r.devCode
          ? `【仅开发环境】验证码已生成：${r.devCode}（邮件服务未配置，未真实发送）`
          : `验证码已发送到 ${email.trim()}，请在 ${r.expireMinutes} 分钟内完成注册`,
      );
      if (r.devCode) setCode(r.devCode); // 开发旁路：自动填入，方便联调
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setSending(false);
    }
  };

  const onSubmit = async (e: FormEvent) => {
    e.preventDefault();
    setBusy(true);
    setError("");
    try {
      if (passwordPolicyOn ? !passwordMeetsPolicy(password) : password.length < 6) {
        setError(passwordPolicyOn ? `密码需满足：${PASSWORD_POLICY_HINT}` : "密码至少 6 位");
        return;
      }
      // 不需要邮箱验证时邮箱和验证码都不传（服务端只要用户名和密码）；邀请码一栏没开时也不传
      await register(
        username,
        password,
        needVerify ? email.trim() : undefined,
        needVerify ? code.trim() : undefined,
        inviteOn ? inviteCode.trim() : undefined,
      );
      navigate("/");
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setBusy(false);
    }
  };

  const emailOk = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(email.trim());

  return (
    <div className="container">
      <div className="auth-wrap">
        <div className="auth-head">
          <span className="auth-mark">✨</span>
          <h2>创建账号</h2>
          <p>加入大西瓜直播，开启你的直播之旅</p>
        </div>
        {!regOpen ? (
          <div className="card" style={{ textAlign: "center", padding: "36px 24px" }}>
            <div style={{ fontSize: 36, marginBottom: 10 }}>🚪</div>
            <h3 style={{ marginBottom: 6 }}>注册暂未开放</h3>
            <p className="muted small" style={{ margin: "0 0 18px" }}>
              管理员已关闭新用户注册，如需账号请联系管理员
            </p>
            <Link className="btn" to="/login">
              已有账号？去登录
            </Link>
          </div>
        ) : (
        <div className="card">
          <form onSubmit={onSubmit}>
          {error && <div className="alert alert-error">{error}</div>}
          {notice && <div className="alert alert-success">{notice}</div>}
          <div className="field">
            <label>用户名（2-20 位）</label>
            <input
              className="input"
              name="username"
              autoComplete="username"
              spellCheck={false}
              value={username}
              onChange={(e) => setUsername(e.target.value)}
              required
            />
          </div>
          {needVerify && (
            <>
              <div className="field">
                <label>邮箱（必填，用于验证）</label>
                <input
                  className="input"
                  type="email"
                  name="email"
                  autoComplete="email"
                  spellCheck={false}
                  value={email}
                  onChange={(e) => setEmail(e.target.value)}
                  placeholder="用于接收验证码"
                  required
                />
              </div>
              <div className="field">
                <label>邮箱验证码</label>
                <div style={{ display: "flex", gap: 8 }}>
                  <input
                    className="input"
                    inputMode="numeric"
                    name="emailCode"
                    maxLength={6}
                    placeholder="6 位数字"
                    value={code}
                    onChange={(e) => setCode(e.target.value.replace(/\D/g, ""))}
                    style={{ flex: 1 }}
                    required
                  />
                  <button
                    type="button"
                    className="btn"
                    style={{ whiteSpace: "nowrap" }}
                    onClick={sendCode}
                    disabled={sending || countdown > 0 || !emailOk}
                  >
                    {countdown > 0 ? `${countdown}s 后重发` : sending ? "发送中…" : "发送验证码"}
                  </button>
                </div>
              </div>
            </>
          )}
          <div className="field">
            <label>
              {passwordPolicyOn ? "密码（至少 10 位，含大小写字母、数字、特殊符号）" : "密码（至少 6 位）"}
            </label>
            <input
              className="input"
              type="password"
              name="new-password"
              autoComplete="new-password"
              value={password}
              onChange={(e) => setPassword(e.target.value)}
              required
            />
            {passwordPolicyOn && (
              <p className="small muted" style={{ margin: "6px 0 0" }}>
                需同时包含：大写字母、小写字母、数字、特殊符号；至少 10 位。
              </p>
            )}
          </div>
          {inviteOn && (
            <div className="field">
              <label>{inviteLocked ? "邀请码" : "邀请码（选填）"}</label>
              <input
                className="input"
                name="inviteCode"
                autoComplete="off"
                spellCheck={false}
                maxLength={32}
                placeholder={inviteLocked ? undefined : "有邀请码就填，没有可以留空"}
                value={inviteCode}
                readOnly={inviteLocked}
                aria-readonly={inviteLocked}
                onChange={(e) => {
                  if (!inviteLocked) setInviteCode(e.target.value);
                }}
                data-testid="register-invite"
              />
            </div>
          )}
          <button className="btn btn-primary" style={{ width: "100%" }} disabled={busy}>
            {busy ? "注册中…" : "注册"}
          </button>
          </form>
          <p className="small muted" style={{ marginTop: 16, textAlign: "center" }}>
            已有账号？
            <Link to={inviteCode.trim() ? `/login?invite=${encodeURIComponent(inviteCode.trim())}` : "/login"}>
              登录
            </Link>
          </p>
        </div>
        )}
      </div>
    </div>
  );
}
