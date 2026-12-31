import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useState,
  type ReactNode,
} from "react";
import { ErrorCode } from "@starlive/shared";
import { ApiError, get, post } from "../lib/api";

export interface User {
  id: string;
  name: string;
  username: string;
  email?: string;
  avatarUrl?: string;
  banned: boolean;
  muted: boolean;
  isSuperAdmin?: boolean;
  roleId?: string;
  roles?: { id: string; name: string; description?: string; auto?: boolean }[];
  permissions?: string[];
  levelBadge?: string;
}

interface AuthContextValue {
  user: User | null;
  loading: boolean;
  isAdmin: boolean;
  /** 超管（isSuperAdmin）：纯管理角色，前端据此隐藏主播/提现类入口 */
  isSuperAdmin: boolean;
  /** 用户级权限判断（broadcast / external_source）；超管恒 true */
  hasUserPerm: (perm: string) => boolean;
  refresh: () => Promise<void>;
  /** 密码强度不达标时不会签发会话，返回 passwordChangeRequired，由登录页引导先改密 */
  login: (account: string, password: string) => Promise<{ passwordChangeRequired: boolean }>;
  /** 强制改密并直接登录（旧密码 + 新密码）；仅密码策略开启且旧密码不达标时可用 */
  forceChangePassword: (account: string, oldPassword: string, newPassword: string) => Promise<void>;
  /** 注册；inviteCode 选填（后台生成了邀请码、注册界面出了这一栏才传） */
  register: (username: string, password: string, email?: string, emailCode?: string, inviteCode?: string) => Promise<void>;
  logout: () => Promise<void>;
}

const AuthContext = createContext<AuthContextValue | null>(null);

export function AuthProvider({ children }: { children: ReactNode }) {
  const [user, setUser] = useState<User | null>(null);
  const [loading, setLoading] = useState(true);

  const refresh = useCallback(async () => {
    try {
      const r = await get<{ user: User | null }>("/auth/me");
      setUser(r.user);
    } catch {
      setUser(null);
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void refresh();
  }, [refresh]);

  const login = useCallback(async (account: string, password: string) => {
    try {
      const r = await post<{ user: User }>("/auth/login", { account, password });
      setUser(r.user);
      // login 响应的 user 不含 isSuperAdmin/permissions（仅 /auth/me 合并下发）——立即补拉，
      // 否则 admin 登录后首屏看不到「管理后台」入口，需刷新页面才出现
      try {
        const me = await get<{ user: User | null }>("/auth/me");
        if (me.user) setUser(me.user);
      } catch {
        /* 补拉失败不阻断登录，refresh 兜底 */
      }
      return { passwordChangeRequired: false };
    } catch (err) {
      if (err instanceof ApiError && err.code === ErrorCode.PASSWORD_CHANGE_REQUIRED) {
        return { passwordChangeRequired: true };
      }
      throw err;
    }
  }, []);

  const forceChangePassword = useCallback(async (account: string, oldPassword: string, newPassword: string) => {
    const r = await post<{ user: User }>("/auth/password-force-change", {
      account,
      oldPassword,
      newPassword,
    });
    setUser(r.user);
    try {
      const me = await get<{ user: User | null }>("/auth/me");
      if (me.user) setUser(me.user);
    } catch {
      /* 补拉失败不阻断登录 */
    }
  }, []);

  const register = useCallback(
    async (username: string, password: string, email?: string, emailCode?: string, inviteCode?: string) => {
      const r = await post<{ user: User }>("/auth/register", {
        username,
        password,
        email,
        emailCode,
        inviteCode: inviteCode?.trim() || undefined,
      });
      setUser(r.user);
      // 同 login：注册响应缺 isSuperAdmin/permissions，补拉一次
      try {
        const me = await get<{ user: User | null }>("/auth/me");
        if (me.user) setUser(me.user);
      } catch {
        /* 忽略，refresh 兜底 */
      }
    },
    [],
  );

  const logout = useCallback(async () => {
    await post("/auth/logout");
    setUser(null);
  }, []);

  // 后台管理权限点（RBAC 分配）；用户业务权限（broadcast / external_source）和「房管」
  // （moderation.room，只在直播间里生效）混在同一个 permissions 数组里下发。
  // 判定「能否进管理后台」必须排除这两类，否则有开播权限的普通用户 / 房管会被误判成管理员
  const USER_PERMS = new Set(["broadcast", "external_source"]);
  const ROOM_ONLY_PERMS = new Set(["moderation.room"]);
  const adminPerms = (user?.permissions ?? []).filter(
    (p) => !USER_PERMS.has(p) && !ROOM_ONLY_PERMS.has(p),
  );
  const isAdmin = !!user?.isSuperAdmin || adminPerms.length > 0;
  const isSuperAdmin = !!user?.isSuperAdmin;
  // 用户级权限键（broadcast / external_source）由后端 /auth/me 合并进 permissions 下发
  const hasUserPerm = (perm: string): boolean =>
    !!user?.isSuperAdmin || (user?.permissions?.includes(perm) ?? false);

  // context value 用 useMemo 稳定引用：避免 Provider 因父级重渲染时
  // 生成新对象导致所有 useAuth 消费者无谓重渲染
  const value = useMemo(
    () => ({ user, loading, isAdmin, isSuperAdmin, hasUserPerm, refresh, login, forceChangePassword, register, logout }),
    [user, loading, isAdmin, isSuperAdmin, hasUserPerm, refresh, login, forceChangePassword, register, logout],
  );

  return <AuthContext.Provider value={value}>{children}</AuthContext.Provider>;
}

export function useAuth(): AuthContextValue {
  const ctx = useContext(AuthContext);
  if (!ctx) throw new Error("useAuth must be used within AuthProvider");
  return ctx;
}
