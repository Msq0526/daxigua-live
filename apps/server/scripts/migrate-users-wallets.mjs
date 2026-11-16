/**
 * 一次性迁移：Redis → MySQL（用户 / 钱包 / 资金流水）
 *
 * 用法：
 *   cd live-platform
 *   REDIS_URL=redis://127.0.0.1:6379 MYSQL_USER=root node apps/server/scripts/migrate-users-wallets.mjs
 *
 * 幂等：全部使用 INSERT ... ON DUPLICATE KEY UPDATE，可重复执行。
 * 只读取 Redis，不删除任何数据（迁移完 Redis 里的旧数据留着做回滚备份）。
 */
import Redis from "ioredis";
import mysql from "mysql2/promise";

const redis = new Redis(process.env.REDIS_URL ?? "redis://127.0.0.1:6379");
const db = await mysql.createConnection({
  host: process.env.MYSQL_HOST ?? "127.0.0.1",
  port: Number(process.env.MYSQL_PORT ?? 3306),
  user: process.env.MYSQL_USER ?? "root",
  password: process.env.MYSQL_PASSWORD ?? "",
  database: process.env.MYSQL_DATABASE ?? "starlive",
  supportBigNumbers: true,
  bigNumberStrings: true,
});

const toInt = (v, d = 0) => {
  const n = Number(v);
  return Number.isFinite(n) ? n : d;
};
const toBool = (v) => (v === "true" || v === "1" ? 1 : 0);

async function migrateUsers() {
  const ids = await redis.smembers("users:set");
  let n = 0;
  for (const id of ids) {
    const u = await redis.hgetall(`user:${id}`);
    if (!u || !u.id) continue;
    await db.execute(
      `INSERT INTO users (id, username, name, email, password_hash, avatar_url, oauth_id, oauth_name,
                          banned, muted, role_id, is_super_admin, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON DUPLICATE KEY UPDATE
         username=VALUES(username), name=VALUES(name), email=VALUES(email),
         password_hash=VALUES(password_hash), avatar_url=VALUES(avatar_url),
         oauth_id=VALUES(oauth_id), oauth_name=VALUES(oauth_name),
         banned=VALUES(banned), muted=VALUES(muted), updated_at=VALUES(updated_at)`,
      [
        u.id,
        u.username ?? u.id,
        u.name ?? u.username ?? u.id,
        u.email || null,
        u.passwordHash || null,
        u.avatarUrl || null,
        u.oauthId || null,
        u.oauthName || null,
        toBool(u.banned),
        toBool(u.muted),
        u.roleId || null,
        toBool(u.isSuperAdmin),
        toInt(u.createdAt, Date.now()),
        Date.now(),
      ],
    );
    n++;
  }
  // 角色权限表（管理员）
  const userRoles = await redis.hgetall("admin:user_roles");
  for (const [userId, roleId] of Object.entries(userRoles ?? {})) {
    await db.execute("UPDATE users SET role_id = ? WHERE id = ?", [roleId, userId]);
  }
  const roles = await redis.hgetall("admin:roles");
  for (const [roleId, raw] of Object.entries(roles ?? {})) {
    let name = roleId;
    let perms = [];
    try {
      const parsed = JSON.parse(raw);
      name = parsed.name ?? roleId;
      perms = parsed.permissions ?? [];
    } catch {
      /* 旧格式忽略 */
    }
    await db.execute(
      `INSERT INTO roles (id, name, permissions, created_at) VALUES (?, ?, CAST(? AS JSON), ?)
       ON DUPLICATE KEY UPDATE name = VALUES(name), permissions = VALUES(permissions)`,
      [roleId, name, JSON.stringify(perms), Date.now()],
    );
  }
  return n;
}

async function migrateWallets() {
  const ids = await redis.smembers("users:set");
  let n = 0;
  for (const id of ids) {
    const b = await redis.hgetall(`user:balance:${id}`);
    if (!b || Object.keys(b).length === 0) continue;
    await db.execute(
      `INSERT INTO wallets (user_id, coins, frozen_coins, total_recharged, total_withdrawn, total_received, updated_at)
       VALUES (?, ?, ?, ?, ?, 0, ?)
       ON DUPLICATE KEY UPDATE
         coins = VALUES(coins), frozen_coins = VALUES(frozen_coins),
         total_recharged = VALUES(total_recharged), total_withdrawn = VALUES(total_withdrawn),
         updated_at = VALUES(updated_at)`,
      [
        id,
        toInt(b.coins),
        toInt(b.frozen_coins),
        toInt(b.total_recharged),
        toInt(b.total_withdrawn),
        Date.now(),
      ],
    );
    n++;
  }
  return n;
}

async function migrateTransactions() {
  const ids = await redis.smembers("users:set");
  let n = 0;
  for (const id of ids) {
    const txIds = await redis.zrange(`user:transactions:index:${id}`, 0, -1);
    for (const txId of txIds) {
      const t = await redis.hgetall(`user:transaction:${id}:${txId}`);
      if (!t || !t.id) continue;
      await db.execute(
        `INSERT INTO wallet_transactions (id, user_id, type, amount, balance_after, ref_id, meta, created_at)
         VALUES (?, ?, ?, ?, ?, NULL, ?, ?)
         ON DUPLICATE KEY UPDATE amount = VALUES(amount), balance_after = VALUES(balance_after)`,
        [t.id, id, t.type, toInt(t.amount), toInt(t.balanceAfter), t.meta || null, toInt(t.ts, Date.now())],
      );
      n++;
    }
  }
  return n;
}

const users = await migrateUsers();
const wallets = await migrateWallets();
const txs = await migrateTransactions();

const [[counts]] = await db.query(
  "SELECT (SELECT COUNT(*) FROM users) u, (SELECT COUNT(*) FROM wallets) w, (SELECT COUNT(*) FROM wallet_transactions) t, (SELECT COUNT(*) FROM roles) r",
);
console.log(`迁移完成：users=${users} wallets=${wallets} transactions=${txs}`);
console.log(`库内现有：users=${counts.u} wallets=${counts.w} transactions=${counts.t} roles=${counts.r}`);

await db.end();
redis.disconnect();
