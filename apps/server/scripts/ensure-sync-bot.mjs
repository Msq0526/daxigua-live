#!/usr/bin/env node
/**
 * 确保「同步机器人」超管账号存在，且密码与 SYNC_BOT_PASS 一致（幂等，每次部署 / 容器启动时执行）。
 *
 *   node apps/server/scripts/ensure-sync-bot.mjs
 *
 * - 没配置 SYNC_BOT_PASS：什么都不做（不会留下一个谁都知道密码的超管账号）；
 * - 账号不存在：创建（超管，用户名默认 sync-bot，ID 固定 u_sync_bot_1）；
 * - 账号已存在但密码与 SYNC_BOT_PASS 不一致：把密码改回 SYNC_BOT_PASS，并让旧登录态全部失效。
 *   也就是说机器人密码「以部署配置为准」——要换密码，改 .env 的 SYNC_BOT_PASS 再重启即可。
 *
 * 连接参数同 migrate.mjs（MYSQL_* 或 MYSQL_URL，缺失项从项目根 .env 补）。
 * 必须在 migrate.mjs 之后执行（依赖 users.token_version 列）。
 */
import fs from "node:fs";
import path from "node:path";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../..");
const req = createRequire(path.join(ROOT, "apps/server/package.json"));
const mysql = req("mysql2/promise");
const bcrypt = req("bcryptjs");

try {
  const envText = fs.readFileSync(path.join(ROOT, ".env"), "utf8");
  for (const line of envText.split(/\r?\n/)) {
    const m = line.match(/^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)\s*$/);
    if (!m) continue;
    let v = m[2].trim();
    if ((v.startsWith('"') && v.endsWith('"')) || (v.startsWith("'") && v.endsWith("'"))) v = v.slice(1, -1);
    if (process.env[m[1]] === undefined) process.env[m[1]] = v;
  }
} catch {
  /* 没有 .env */
}

const log = (msg) => console.log(`[sync-bot] ${msg}`);
const BOT_USER = (process.env.SYNC_BOT_USER || "sync-bot").trim();
const BOT_PASS = process.env.SYNC_BOT_PASS || "";
const BOT_ID = "u_sync_bot_1";

if (!BOT_PASS) {
  log("未配置 SYNC_BOT_PASS，跳过（没有创建机器人账号）");
  process.exit(0);
}
if (BOT_PASS.length < 12) {
  log("SYNC_BOT_PASS 少于 12 位：机器人是超管账号，请换一个强密码（部署脚本可用 openssl rand -hex 12 生成）");
  process.exit(1);
}

const conn = await mysql.createConnection({
  host: process.env.MYSQL_HOST || "127.0.0.1",
  port: Number(process.env.MYSQL_PORT || 3306),
  user: process.env.MYSQL_USER || "root",
  password: process.env.MYSQL_PASSWORD || "",
  database: process.env.MYSQL_DATABASE || "starlive",
});
try {
  const [rows] = await conn.query("SELECT id, password_hash FROM users WHERE id = ? OR username = ? LIMIT 1", [BOT_ID, BOT_USER]);
  const now = Date.now();
  let bot = rows[0] ?? null;
  if (!bot) {
    try {
      await conn.execute(
        "INSERT INTO users (id, username, name, email, password_hash, is_super_admin, role_id, created_at, updated_at) " +
          "VALUES (?, ?, '同步机器人', 'sync-bot@local.dev', ?, 1, 'super_admin', ?, ?)",
        [BOT_ID, BOT_USER, bcrypt.hashSync(BOT_PASS, 10), now, now],
      );
      log(`已创建机器人账号 ${BOT_USER}（超管）`);
    } catch (e) {
      // 多个容器同时启动、同时走到这里时，账号已被另一边建好：不算失败，读回来按密码对齐即可
      if (e?.code !== "ER_DUP_ENTRY") throw e;
      const [again] = await conn.query("SELECT id, password_hash FROM users WHERE id = ?", [BOT_ID]);
      if (!again.length) throw e;
      bot = again[0];
    }
  }
  if (bot) {
    if (!bot.password_hash || !bcrypt.compareSync(BOT_PASS, String(bot.password_hash))) {
      await conn.execute(
        "UPDATE users SET password_hash = ?, token_version = COALESCE(token_version, 0) + 1, updated_at = ? WHERE id = ?",
        [bcrypt.hashSync(BOT_PASS, 10), now, bot.id],
      );
      log(`机器人账号 ${BOT_USER} 的密码已与 SYNC_BOT_PASS 对齐（旧登录态已失效）`);
    } else {
      log(`机器人账号 ${BOT_USER} 已就绪`);
    }
  }
} finally {
  await conn.end().catch(() => undefined);
}
