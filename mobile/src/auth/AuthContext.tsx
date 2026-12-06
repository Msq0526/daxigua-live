import React, { createContext, useCallback, useContext, useEffect, useMemo, useState } from "react";
import {
  authApi,
  loadToken,
  loadUser,
  saveLastAccount,
  saveToken,
  saveUser,
  setUnauthorizedHandler,
  systemApi,
  type UserProfile,
} from "../api/client";
import { loadServerUrl, mergeServerUrls, serverConfigured } from "../config";

interface AuthState {
  ready: boolean;
  user: UserProfile | null;
  /**
   * 权限数据是否已就绪：启动恢复会话后 /auth/me 返回前为 false。
   * 开播入口用 user + permReady 双重判断，避免冷启动瞬间放行无权限用户。
   */
  permReady: boolean;
  /** 是否已经知道服务器地址；false 时首屏是「服务器设置」（没地址任何请求都不该发） */
  serverReady: boolean;
  /** 「服务器设置」保存后调用：重新判断地址，并按新服务器重新校验登录态 */
  recheckServer: () => Promise<void>;
  login: (account: string, password: string) => Promise<void>;
  /** 注册；inviteCode 选填（注册界面出了邀请码栏才传） */
  register: (
    username: string,
    password: string,
    email?: string,
    emailCode?: string,
    inviteCode?: string,
  ) => Promise<void>;
  logout: () => Promise<void>;
  refresh: () => Promise<void>;
}

const AuthContext = createContext<AuthState | null>(null);

export function AuthProvider({ children }: { children: React.ReactNode }) {
  const [ready, setReady] = useState(false);
  const [serverReady, setServerReady] = useState(false);
  const [user, setUser] = useState<UserProfile | null>(null);
  // 冷启动：缓存 user 先渲染，但权限未向服务端核实前不放行开播入口
  const [permReady, setPermReady] = useState(false);

  /** 读服务器地址 + 校验本地登录态；启动时与「服务器设置」保存后各跑一次 */
  const bootstrap = useCallback(async () => {
    try {
      // 先读「服务器设置」里保存的地址：后面的请求都要打到那里，而不是打包时的默认地址
      await loadServerUrl();
      setServerReady(serverConfigured());
      // 拉一次服务端下发的备用域名（后台可改）：合并进本地地址表，主域名打不开时自动切换
      if (serverConfigured()) {
        systemApi
          .endpoints()
          .then((r) => mergeServerUrls(r?.domains ?? []))
          .catch(() => undefined);
      }
      const [token, cached] = await Promise.all([loadToken(), loadUser()]);
      if (token) {
        setUser(cached);
        // 后台校验一次 token 是否还有效（顺带拉取 permissions）
        try {
          const r = await authApi.me();
          setUser(r.user);
          await saveUser(r.user);
        } catch {
          // 令牌失效（401）已由接口层的全局处理清掉令牌 → 回登录页；
          // 网络错误 / 超时不清令牌、保留缓存资料——不能因为启动时断一下网就把人登出
          if (!(await loadToken())) {
            await saveUser(null);
            setUser(null);
          }
        }
      }
    } finally {
      setPermReady(true);
      setReady(true);
    }
  }, []);

  useEffect(() => {
    void bootstrap();
  }, [bootstrap]);

  // 运行中任意请求返回 401（改密 / 被封禁 / 令牌过期）：接口层已清掉令牌，这里同步界面状态
  useEffect(() => {
    setUnauthorizedHandler(() => {
      setUser(null);
      void saveUser(null);
      setPermReady(true);
    });
    return () => setUnauthorizedHandler(null);
  }, []);

  const login = useCallback(async (account: string, password: string) => {
    const r = await authApi.login(account, password);
    await saveToken(r.token);
    await saveUser(r.user);
    // 登录响应不含 permissions：成功后立刻补拉 /auth/me
    try {
      const me = await authApi.me();
      if (me.user) {
        await saveUser(me.user);
        setUser(me.user);
      }
    } catch {
      /* 拉取失败不阻断登录，后续 refresh 兜底 */
    }
    // 记住账号：切换账号时登录页预填
    await saveLastAccount(account);
    setPermReady(true);
  }, []);

  const register = useCallback(
    async (username: string, password: string, email?: string, emailCode?: string, inviteCode?: string) => {
      const r = await authApi.register(username, password, email, emailCode, inviteCode);
      await saveToken(r.token);
      await saveUser(r.user);
      try {
        const me = await authApi.me();
        if (me.user) {
          await saveUser(me.user);
          setUser(me.user);
        }
      } catch {
        /* 同 login：失败不阻断 */
      }
      await saveLastAccount(username);
      setPermReady(true);
    },
    [],
  );

  const logout = useCallback(async () => {
    await saveToken(null);
    await saveUser(null);
    setUser(null);
    setPermReady(true); // 已登出，无权限可言，放行走登录页
  }, []);

  const refresh = useCallback(async () => {
    const r = await authApi.me();
    setUser(r.user);
    await saveUser(r.user);
    setPermReady(true);
  }, []);

  const value = useMemo(
    () => ({ ready, user, permReady, serverReady, recheckServer: bootstrap, login, register, logout, refresh }),
    [ready, user, permReady, serverReady, bootstrap, login, register, logout, refresh],
  );

  return <AuthContext.Provider value={value}>{children}</AuthContext.Provider>;
}

export function useAuth(): AuthState {
  const ctx = useContext(AuthContext);
  if (!ctx) throw new Error("useAuth 必须在 AuthProvider 内使用");
  return ctx;
}
