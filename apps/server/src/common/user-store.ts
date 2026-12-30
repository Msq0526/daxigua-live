import type { UserProfile } from "@starlive/shared";
import { genId } from "./audit";
import { invalidateCache, cached } from "./cache";
import { eventBus, INTERNAL_EVENTS } from "./event-bus";
import { q, q1, exec } from "./mysql";

/**
 * 用户存储 —— MySQL 实现（P1 迁移）
 * 对外导出的函数签名与 Redis 版完全一致，调用方（auth/admin/danmaku/…）不需要改。
 * 注意：banned / muted 仍以字符串 "true"/"false" 对外暴露，因为上游多处直接 `=== "true"` 比较。
 */
export interface UserRecord {
  id: string;
  name: string;
  username: string;
  email?: string;
  passwordHash?: string;
  avatarUrl?: string;
  banned?: string;
  muted?: string;
  disabled?: string;
  roleId?: string | null;
  isSuperAdmin?: boolean;
  createdAt?: string;
  /** 注册时填写的邀请码（归属上级邀请人）；没填为空 */
  inviteCode?: string;
  /** 登录令牌版本：签发 JWT 时写入，版本变化即旧 token 全部失效 */
  tokenVersion: number;
  /** 密码强度核验结果：true 达标 / false 不达标 / undefined 待核验（旧账号或 OAuth 无密码） */
  passwordStrengthOk?: boolean;
  /** 密码强度最近核验时间（毫秒）；0 表示未核验 */
  passwordCheckedAt?: number;
}

interface UserRow {
  id: string;
  username: string;
  name: string;
  email: string | null;
  password_hash: string | null;
  avatar_url: string | null;
  oauth_id: string | null;
  oauth_name: string | null;
  banned: number;
  muted: number;
  disabled: number;
  role_id: string | null;
  is_super_admin: number;
  created_at: string | number;
  invite_code?: string | null;
  token_version?: number | string | null;
  password_strength?: number | string | null;
  password_checked_at?: number | string | null;
}

function rowToRecord(r: UserRow): UserRecord {
  return {
    id: r.id,
    name: r.name ?? r.username,
    username: r.username,
    email: r.email ?? undefined,
    passwordHash: r.password_hash ?? undefined,
    avatarUrl: r.avatar_url ?? undefined,
    banned: r.banned ? "true" : "false",
    muted: r.muted ? "true" : "false",
    disabled: r.disabled ? "true" : "false",
    roleId: r.role_id,
    isSuperAdmin: Number(r.is_super_admin) === 1 || r.role_id === "super_admin",
    createdAt: String(r.created_at),
    inviteCode: r.invite_code ?? undefined,
    tokenVersion: Number(r.token_version ?? 0),
    passwordStrengthOk:
      r.password_strength === null || r.password_strength === undefined
        ? undefined
        : Number(r.password_strength) === 1,
    passwordCheckedAt: Number(r.password_checked_at ?? 0) || 0,
  };
}

export function toProfile(u: UserRecord): UserProfile {
  return {
    id: u.id,
    name: u.name ?? u.username,
    username: u.username,
    email: u.email,
    avatarUrl: u.avatarUrl,
    banned: u.banned === "true" || u.banned === "1",
    muted: u.muted === "true" || u.muted === "1",
  };
}

export async function createUser(input: {
  username: string;
  email?: string;
  passwordHash: string;
  name?: string;
  /** 注册时填的邀请码（已经是规范化后的大写，见 invite-store）；没填不传 */
  inviteCode?: string;
}): Promise<UserRecord> {
  const id = genId("u_");
  const now = Date.now();
  const name = input.name ?? input.username;
  await exec(
    `INSERT INTO users (id, username, name, email, password_hash, banned, muted, is_super_admin, created_at, updated_at, invite_code)
     VALUES (?, ?, ?, ?, ?, 0, 0, 0, ?, ?, ?)`,
    [id, input.username, name, input.email ?? null, input.passwordHash, now, now, input.inviteCode ?? null],
  );
  return {
    id,
    username: input.username,
    email: input.email,
    name,
    passwordHash: input.passwordHash,
    banned: "false",
    muted: "false",
    createdAt: String(now),
    tokenVersion: 0,
  };
}

export async function getUserById(id: string): Promise<UserRecord | null> {
  const row = await q1<UserRow>("SELECT * FROM users WHERE id = ? LIMIT 1", [id]);
  return row ? rowToRecord(row) : null;
}

/** 批量取用户：一条 IN 查询 */
export async function getUsersByIds(ids: string[]): Promise<Map<string, UserRecord>> {
  const map = new Map<string, UserRecord>();
  if (ids.length === 0) return map;
  const placeholders = ids.map(() => "?").join(",");
  const rows = await q<UserRow>(`SELECT * FROM users WHERE id IN (${placeholders})`, ids);
  for (const row of rows) map.set(row.id, rowToRecord(row));
  return map;
}

export async function getUserByUsername(username: string): Promise<UserRecord | null> {
  const row = await q1<UserRow>("SELECT * FROM users WHERE username = ? LIMIT 1", [username]);
  return row ? rowToRecord(row) : null;
}

export async function getUserByEmail(email: string): Promise<UserRecord | null> {
  const row = await q1<UserRow>("SELECT * FROM users WHERE email = ? LIMIT 1", [email]);
  return row ? rowToRecord(row) : null;
}

/** 字段白名单：只有这里列出的字段能被写入（防 SQL 注入式字段拼接） */
const FIELD_MAP: Record<string, string> = {
  name: "name",
  email: "email",
  avatarUrl: "avatar_url",
  passwordHash: "password_hash",
  oauthId: "oauth_id",
  oauthName: "oauth_name",
  banned: "banned",
  muted: "muted",
  disabled: "disabled",
  roleId: "role_id",
  isSuperAdmin: "is_super_admin",
};

export async function setUserField(id: string, field: string, value: string): Promise<void> {
  const column = FIELD_MAP[field];
  if (!column) throw new Error(`setUserField: 不支持的字段 ${field}`);

  let v: unknown = value;
  if (field === "banned" || field === "muted" || field === "disabled" || field === "isSuperAdmin") {
    v = value === "true" || value === "1" ? 1 : 0;
  }
  await exec(`UPDATE users SET ${column} = ?, updated_at = ? WHERE id = ?`, [v, Date.now(), id]);

  // 会话快照（版本 / 封禁 / 禁用）有 3s 进程内缓存：这几个字段一变就清掉，
  // 否则「刚解封立刻登录」会被旧的 banned 快照再拒 3 秒。
  if (
    field === "banned" ||
    field === "disabled" ||
    field === "muted" ||
    field === "passwordHash" ||
    field === "isSuperAdmin" ||
    field === "roleId"
  ) {
    invalidateCache(`session:${id}`);
  }
  // 登录态吊销统一收口在写入口：封禁 / 禁用 / 任何密码变更都让该用户已有 token 立即失效。
  // （此前 JWT 7 天内无法吊销，被封禁的账号靠旧 token 仍能送礼、抢红包、买会员）
  // 用户自己改密的场景由调用方在吊销后给当前设备换发新 token。
  if ((field === "banned" && v === 1) || (field === "disabled" && v === 1) || field === "passwordHash") {
    await revokeUserSessions(id);
  }
}

/** 会话有效性快照：令牌版本 + 封禁/禁用状态（进程内缓存 3s，吊销时主动失效） */
export interface SessionGuard {
  tokenVersion: number;
  banned: boolean;
  disabled: boolean;
}

export async function getSessionGuard(id: string): Promise<SessionGuard | null> {
  return cached<SessionGuard | null>(`session:${id}`, 3000, async () => {
    const row = await q1<Pick<UserRow, "token_version" | "banned" | "disabled">>(
      "SELECT token_version, banned, disabled FROM users WHERE id = ? LIMIT 1",
      [id],
    );
    if (!row) return null;
    return {
      tokenVersion: Number(row.token_version ?? 0),
      banned: Number(row.banned) === 1,
      disabled: Number(row.disabled) === 1,
    };
  });
}

/**
 * 记录一次密码强度核验结果（不吊销登录态）。
 * 注册 / 改密 / 管理员重置密码时写真实结果；登录时对旧账号补核验。
 */
export async function recordPasswordStrength(id: string, ok: boolean): Promise<void> {
  const now = Date.now();
  await exec(
    "UPDATE users SET password_strength = ?, password_checked_at = ?, updated_at = ? WHERE id = ?",
    [ok ? 1 : 0, now, now, id],
  );
}

/**
 * 让某用户的全部登录态立即失效：令牌版本 +1（旧 JWT 的 tv 对不上即被守卫拒绝），
 * 并断开其全部 WebSocket 连接。
 */
export async function revokeUserSessions(id: string): Promise<void> {
  await exec("UPDATE users SET token_version = token_version + 1, updated_at = ? WHERE id = ?", [
    Date.now(),
    id,
  ]);
  invalidateCache(`session:${id}`);
  eventBus.emit(INTERNAL_EVENTS.SESSIONS_REVOKED, { userId: id });
}
