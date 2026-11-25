#!/usr/bin/env node
/**
 * 把备用域名写进后台配置（system_config 的 config JSON 里的 backup_domains）。
 * 部署脚本配好多个域名后调用它；运营也可以在后台「站点设置 → App 备用域名」手动填。
 *
 * 用法：node apps/server/scripts/set-backup-domains.mjs "https://a.com,https://b.com"
 * 行为：与已有值合并去重（不覆盖运营手动加的），只允许 http(s) 源地址。
 */
import fs from "node:fs";
import path from "node:path";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../..");
const req = createRequire(path.join(ROOT, "apps/server/package.json"));
const mysql = req("mysql2/promise");

const raw = process.argv[2] ?? "";
const env = Object.fromEntries(
  fs
    .readFileSync(path.join(ROOT, ".env"), "utf8")
    .split(/\r?\n/)
    .map((l) => l.match(/^\s*([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)\s*$/))
    .filter(Boolean)
    .map((m) => [m[1], m[2].replace(/^["']|["']$/g, "")]),
);

/** 与后端 config-store.parseBackupDomains 同一口径：补 https、只留源地址、去重 */
function parse(input) {
  const out = [];
  for (const piece of String(input ?? "").split(/[,，\s]+/)) {
    const s = piece.trim();
    if (!s) continue;
    const withScheme = /^https?:\/\//i.test(s) ? s : `https://${s}`;
    try {
      const u = new URL(withScheme);
      if (u.protocol !== "http:" && u.protocol !== "https:") continue;
      if (!u.hostname.includes(".")) continue;
      const origin = `${u.protocol}//${u.host}`;
      if (!out.includes(origin)) out.push(origin);
    } catch {
      /* 跳过非法条目 */
    }
  }
  return out;
}

const add = parse(raw);
if (add.length === 0) {
  console.log("   （没有新的备用域名）");
  process.exit(0);
}

const c = await mysql.createConnection({
  host: env.MYSQL_HOST || "127.0.0.1",
  port: Number(env.MYSQL_PORT || 3306),
  user: env.MYSQL_USER || "root",
  password: env.MYSQL_PASSWORD || "",
  database: env.MYSQL_DATABASE || "starlive",
});
try {
  const [[row]] = await c.query("SELECT v FROM system_config WHERE k = 'config' LIMIT 1");
  const cfg = row?.v ? (typeof row.v === "string" ? JSON.parse(row.v) : row.v) : {};
  const merged = [...parse(cfg.backup_domains), ...add.filter((d) => !parse(cfg.backup_domains).includes(d))];
  cfg.backup_domains = merged.join(",");
  await c.execute(
    "INSERT INTO system_config (k, v, updated_at) VALUES ('config', CAST(? AS JSON), ?) " +
      "ON DUPLICATE KEY UPDATE v = VALUES(v), updated_at = VALUES(updated_at)",
    [JSON.stringify(cfg), Date.now()],
  );
  console.log(`   App 备用域名：${cfg.backup_domains}`);
} finally {
  await c.end();
}
