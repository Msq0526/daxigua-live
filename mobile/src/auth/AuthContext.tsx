import React, { createContext, useCallback, useContext, useEffect, useMemo, useState } from "react";
import {
  authApi,
  loadToken,
  loadUser,
  saveLastAccount,
  saveToken,
  saveUser,
  type UserProfile,
} from "../api/client";

interface AuthState {
  ready: boolean;
  user: UserProfile | null;
  /**
   * 权限数据是否已就绪：启动恢复会话后 /auth/me 返回前为 false。
   * 开播入口用 user + permReady 双重判断，避免冷启动瞬间放行无权限用户。
   */
  permReady: boolean;
  login: (account: string, password: string) => Promise<void>;
  register: (
    username: string,
    password: string,
    email?: string,
    emailCode?: string,
  ) => Promise<void>;
  logout: () => Promise<void>;
  refresh: () => Promise<void>;
}

const AuthContext = createContext<AuthState | null>(null);

export function AuthProvider({ children }: { children: React.ReactNode }) {
  const [ready, setReady] = useState(false);
  const [user, setUser] = useState<UserProfile | null>(null);
  // 冷启动：缓存 user 先渲染，但权限未向服务端核实前不放行开播入口
  const [permReady, setPermReady] = useState(false);

  useEffect(() => {
    (async () => {
      try {
        const [token, cached] = await Promise.all([loadToken(), loadUser()]);
        if (token) {
          setUser(cached);
          // 后台校验一次 token 是否还有效（顺带拉取 permissions）
          try {
            const r = await authApi.me();
            setUser(r.user);
            await saveUser(r.user);
          } catch {
            await saveToken(null);
            await saveUser(null);
            setUser(null);
          }
        }
      } finally {
        setPermReady(true);
        setReady(true);
      }
    })();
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
    async (username: string, password: string, email?: string, emailCode?: string) => {
      const r = await authApi.register(username, password, email, emailCode);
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
    () => ({ ready, user, permReady, login, register, logout, refresh }),
    [ready, user, permReady, login, register, logout, refresh],
  );

  return <AuthContext.Provider value={value}>{children}</AuthContext.Provider>;
}

export function useAuth(): AuthState {
  const ctx = useContext(AuthContext);
  if (!ctx) throw new Error("useAuth 必须在 AuthProvider 内使用");
  return ctx;
}
