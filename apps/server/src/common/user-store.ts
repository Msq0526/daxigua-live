import type { UserProfile } from "@starlive/shared";
import { genId } from "./audit";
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
}): Promise<UserRecord> {
  const id = genId("u_");
  const now = Date.now();
  const name = input.name ?? input.username;
  await exec(
    `INSERT INTO users (id, username, name, email, password_hash, banned, muted, is_super_admin, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, 0, 0, 0, ?, ?)`,
    [id, input.username, name, input.email ?? null, input.passwordHash, now, now],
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
}
