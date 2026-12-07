import React, { useEffect, useRef, useState } from "react";
import {
  ActivityIndicator,
  KeyboardAvoidingView,
  Modal,
  Platform,
  Pressable,
  StyleSheet,
  Text,
  TextInput,
  View,
} from "react-native";
import { useAuth } from "../auth/AuthContext";
import { api, loadLastAccount, systemApi } from "../api/client";
import { hasBuiltInServer } from "../config";
import ServerScreen from "./ServerScreen";

/**
 * 注册界面跟服务器走的两件事（都在 /system/features 里）：
 *   needVerify 注册要不要邮箱验证码（部署方的 .env 里 EMAIL_VERIFY_REQUIRED）。关着时注册只要用户名和密码，
 *            不出邮箱和验证码栏。没问到 / 老版本服务器不下发 → 按要验证处理；
 *   inviteOn  出不出「邀请码（选填）」栏（后台的功能开关）。没问到 / 老版本服务器不下发 → 不出这一栏
 *            （那种服务器也记不了邀请码，填了白填）。
 */
interface RegisterFeatures {
  needVerify: boolean;
  inviteOn: boolean;
}
async function fetchRegisterFeatures(): Promise<RegisterFeatures> {
  const f = await systemApi.features().catch(() => null);
  return {
    needVerify: f ? f.emailVerifyRequired !== false : true,
    inviteOn: f?.inviteCodeEnabled === true,
  };
}

/** 长按 Logo 多久打开服务器设置（维护者的隐藏入口） */
const SERVER_LONG_PRESS_MS = 6000;

export default function LoginScreen() {
  const { login, register, recheckServer } = useAuth();
  const [mode, setMode] = useState<"login" | "register">("login");
  // 预填上一次登录的账号（异步读取，无记录则留空，不影响注册模式手动输入）
  const [account, setAccount] = useState("");
  const [password, setPassword] = useState("");
  // 注册时的邮箱 + 验证码（服务器要求邮箱验证时才出、才必填；与 Web 注册页一致）。
  // needVerify：null = 还没问到服务器
  const [email, setEmail] = useState("");
  const [emailCode, setEmailCode] = useState("");
  const [needVerify, setNeedVerify] = useState<boolean | null>(null);
  // 注册时的邀请码（选填；服务器开了这一栏才出、才传）
  const [inviteCode, setInviteCode] = useState("");
  const [inviteOn, setInviteOn] = useState(false);
  const [sending, setSending] = useState(false);
  const [countdown, setCountdown] = useState(0);
  const [devCode, setDevCode] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  /** 服务器设置弹窗（连别的部署实例不必重新打包） */
  const [serverOpen, setServerOpen] = useState(false);
  const timer = useRef<ReturnType<typeof setInterval> | null>(null);

  useEffect(() => {
    // 切换账号：登录页预填上一次用户名（可选辅助，读不到就留空）
    loadLastAccount().then((a) => {
      if (a) setAccount(a);
    });
    return () => {
      if (timer.current) clearInterval(timer.current);
    };
  }, []);

  // 进入注册模式时问一次服务器（换了服务器再进来会重新问）
  useEffect(() => {
    if (mode !== "register") return;
    let alive = true;
    void fetchRegisterFeatures().then((f) => {
      if (!alive) return;
      setNeedVerify(f.needVerify);
      setInviteOn(f.inviteOn);
    });
    return () => {
      alive = false;
    };
  }, [mode]);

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
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(email.trim())) {
      setError("请先输入正确的邮箱");
      return;
    }
    setSending(true);
    setError("");
    try {
      const r = await api.post<{ ok: boolean; expireMinutes: number; devCode?: string }>(
        "/auth/send-code",
        { email: email.trim() },
        false,
      );
      startCountdown(60);
      if (r.devCode) {
        setDevCode(r.devCode);
        setEmailCode(r.devCode); // 仅开发环境：服务端未配 SMTP，验证码直接回显
      } else {
        setDevCode("");
      }
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setSending(false);
    }
  };

  const submit = async () => {
    if (!account.trim() || !password) {
      setError("请填写账号和密码");
      return;
    }
    // 这次注册要不要邮箱验证 / 出不出邀请码栏：还没问到服务器（刚切到注册就点了按钮）就现问一次
    let verify = false;
    let withInvite = inviteOn;
    if (mode === "register") {
      let verifyNow = needVerify;
      if (verifyNow === null) {
        const f = await fetchRegisterFeatures();
        setNeedVerify(f.needVerify);
        setInviteOn(f.inviteOn);
        verifyNow = f.needVerify;
        withInvite = f.inviteOn;
      }
      verify = verifyNow === true;
      if (verify) {
        if (!/^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(email.trim())) {
          setError("请输入正确的邮箱（必填）");
          return;
        }
        if (!emailCode.trim()) {
          setError("请先获取邮箱验证码");
          return;
        }
      }
    }
    setBusy(true);
    setError("");
    try {
      if (mode === "login") await login(account.trim(), password);
      // 不要邮箱验证时邮箱和验证码都不传（服务端只要用户名和密码）；邀请码栏没开时邀请码也不传
      else {
        await register(
          account.trim(),
          password,
          verify ? email.trim() : undefined,
          verify ? emailCode.trim() : undefined,
          withInvite ? inviteCode.trim() : undefined,
        );
      }
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  };

  return (
    <KeyboardAvoidingView
      style={styles.wrap}
      behavior={Platform.OS === "ios" ? "padding" : undefined}
    >
      <View style={styles.card}>
        {/* 维护者的隐藏入口：长按 Logo 6 秒打开服务器设置（写死了服务器地址的包不显示下面的「服务器设置」） */}
        <Pressable delayLongPress={SERVER_LONG_PRESS_MS} onLongPress={() => setServerOpen(true)}>
          <Text style={styles.logo}>🍉 大西瓜直播</Text>
        </Pressable>
        <Text style={styles.sub}>
          {mode === "login" ? "登录你的账号" : needVerify ? "注册新账号（需邮箱验证）" : "注册新账号"}
        </Text>

        <TextInput
          style={styles.input}
          placeholder="用户名"
          placeholderTextColor="#7c8794"
          autoCapitalize="none"
          value={account}
          onChangeText={setAccount}
        />
        {/* 服务器要求邮箱验证时才出这两栏；关着时注册只要用户名和密码 */}
        {mode === "register" && needVerify ? (
          <>
            <TextInput
              style={styles.input}
              placeholder="邮箱（必填，用于接收验证码）"
              placeholderTextColor="#7c8794"
              autoCapitalize="none"
              keyboardType="email-address"
              value={email}
              onChangeText={setEmail}
            />
            <View style={styles.codeRow}>
              <TextInput
                style={[styles.input, styles.codeInput]}
                placeholder="6 位验证码"
                placeholderTextColor="#7c8794"
                keyboardType="number-pad"
                maxLength={6}
                value={emailCode}
                onChangeText={setEmailCode}
              />
              <Pressable
                style={[styles.sendBtn, countdown > 0 && styles.sendBtnDisabled]}
                onPress={sendCode}
                disabled={sending || countdown > 0}
              >
                <Text style={styles.sendBtnText}>
                  {countdown > 0 ? `${countdown}s` : sending ? "发送中" : "发送验证码"}
                </Text>
              </Pressable>
            </View>
            {devCode ? (
              <Text style={styles.devCode}>【仅开发环境】验证码：{devCode}（未配置邮件服务，未真实发送）</Text>
            ) : null}
          </>
        ) : null}
        <TextInput
          style={styles.input}
          placeholder="密码"
          placeholderTextColor="#7c8794"
          secureTextEntry
          value={password}
          onChangeText={setPassword}
        />
        {/* 注册模式下服务器开了才出：邀请码选填，不填也能注册；填了必须是后台生成的有效码 */}
        {mode === "register" && inviteOn ? (
          <TextInput
            style={styles.input}
            placeholder="邀请码（选填）"
            placeholderTextColor="#7c8794"
            autoCapitalize="none"
            maxLength={32}
            value={inviteCode}
            onChangeText={setInviteCode}
            testID="register-invite"
          />
        ) : null}

        {error ? <Text style={styles.error}>{error}</Text> : null}

        <Pressable style={styles.btn} onPress={submit} disabled={busy}>
          {busy ? (
            <ActivityIndicator color="#fff" />
          ) : (
            <Text style={styles.btnText}>{mode === "login" ? "登录" : "注册并登录"}</Text>
          )}
        </Pressable>

        <Pressable onPress={() => setMode(mode === "login" ? "register" : "login")}>
          <Text style={styles.switch}>
            {mode === "login" ? "没有账号？去注册" : "已有账号？去登录"}
          </Text>
        </Pressable>
        {/* 写死了服务器地址的包不显示这个入口（维护者长按 Logo 进）；从源码自己编的通用包照旧显示 */}
        {!hasBuiltInServer() ? (
          <Pressable style={styles.serverLink} onPress={() => setServerOpen(true)}>
            <Text style={styles.serverLinkText}>⚙ 服务器设置</Text>
          </Pressable>
        ) : null}
      </View>
      <ServerScreen
        visible={serverOpen}
        onClose={() => setServerOpen(false)}
        onSaved={() => void recheckServer()}
      />
    </KeyboardAvoidingView>
  );
}

const styles = StyleSheet.create({
  wrap: { flex: 1, backgroundColor: "#0b0f17", justifyContent: "center", padding: 24 },
  card: { backgroundColor: "#141a24", borderRadius: 16, padding: 22 },
  logo: { color: "#fff", fontSize: 24, fontWeight: "700", textAlign: "center" },
  sub: { color: "#8b97a8", textAlign: "center", marginTop: 6, marginBottom: 20 },
  input: {
    backgroundColor: "#0f1520",
    borderRadius: 10,
    paddingHorizontal: 14,
    paddingVertical: 12,
    color: "#fff",
    marginBottom: 12,
    borderWidth: 1,
    borderColor: "#22303f",
  },
  codeRow: { flexDirection: "row", alignItems: "center", gap: 8 },
  codeInput: { flex: 1 },
  sendBtn: {
    backgroundColor: "#1f2937",
    borderRadius: 10,
    paddingHorizontal: 14,
    paddingVertical: 13,
    marginBottom: 12,
  },
  sendBtnDisabled: { opacity: 0.5 },
  sendBtnText: { color: "#60a5fa", fontSize: 13, fontWeight: "600" },
  devCode: { color: "#fbbf24", fontSize: 12, marginBottom: 10 },
  btn: {
    backgroundColor: "#2563eb",
    borderRadius: 10,
    paddingVertical: 13,
    alignItems: "center",
    marginTop: 6,
  },
  btnText: { color: "#fff", fontWeight: "600", fontSize: 16 },
  error: { color: "#f87171", marginBottom: 10 },
  switch: { color: "#60a5fa", textAlign: "center", marginTop: 16 },
  serverLink: { alignItems: "center", marginTop: 10, paddingVertical: 4 },
  serverLinkText: { color: "#64748b", fontSize: 13 },
});
