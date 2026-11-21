/**
 * 存量内容自动归类回填——给已入库的频道房（redirect）与点播（vod_sources）
 * 按 auto-classify 规则补打标签（INSERT IGNORE 幂等，可重复执行）。
 *
 * 用法：
 *   pnpm --filter @starlive/server build   （先编译，脚本引用 dist 的分类规则）
 *   node apps/server/scripts/classify-existing.mjs
 */
import mysql from "mysql2/promise";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import crypto from "node:crypto";

const __dirname = path.dirname(fileURLToPath(import.meta.url));

// 读项目根 .env（与 server 同源配置）
try {
  const envText = fs.readFileSync(path.resolve(__dirname, "../../../.env"), "utf8");
  for (const line of envText.split(/\r?\n/)) {
    const m = line.match(/^\s*([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)\s*$/);
    if (!m) continue;
    let v = m[2].trim();
    if ((v.startsWith('"') && v.endsWith('"')) || (v.startsWith("'") && v.endsWith("'"))) v = v.slice(1, -1);
    if (process.env[m[1]] === undefined) process.env[m[1]] = v;
  }
} catch {
  /* 无 .env 走默认值 */
}

const conn = await mysql.createConnection({
  host: process.env.MYSQL_HOST ?? "127.0.0.1",
  port: Number(process.env.MYSQL_PORT ?? 3306),
  user: process.env.MYSQL_USER ?? "root",
  password: process.env.MYSQL_PASSWORD ?? "",
  database: process.env.MYSQL_DATABASE ?? "starlive",
  supportBigNumbers: true,
  bigNumberStrings: true,
  dateStrings: true,
});

// 分类规则：编译产物（单一来源，避免复制两份规则）
const { classifyChannel } = await import("../dist/content-import/auto-classify.js");

const tagIdCache = new Map();
async function ensureTag(name) {
  if (tagIdCache.has(name)) return tagIdCache.get(name);
  const [rows] = await conn.execute("SELECT id FROM tags WHERE name = ? LIMIT 1", [name]);
  let id = rows[0]?.id;
  if (!id) {
    id = `tag_${crypto.randomBytes(12).toString("hex")}`.slice(0, 40);
    try {
      await conn.execute("INSERT INTO tags (id, name, created_at) VALUES (?, ?, ?)", [id, name, Date.now()]);
    } catch {
      // 并发撞名：重查
      const [again] = await conn.execute("SELECT id FROM tags WHERE name = ? LIMIT 1", [name]);
      id = again[0]?.id ?? id;
    }
  }
  tagIdCache.set(name, id);
  return id;
}

async function bindTag(contentType, contentId, tagId) {
  await conn.execute(
    "INSERT IGNORE INTO content_tags (content_type, content_id, tag_id) VALUES (?, ?, ?)",
    [contentType, contentId, tagId],
  );
}

// 1) redirect 频道房
const [rooms] = await conn.execute(
  "SELECT id, title, playback_url FROM rooms WHERE room_type = 'redirect' AND banned = 0",
);
let taggedRooms = 0;
for (const r of rooms) {
  const tag = classifyChannel(r.title, r.playback_url ?? "", "");
  const tagId = await ensureTag(tag);
  const [exists] = await conn.execute(
    "SELECT 1 FROM content_tags WHERE content_type = 'tvbox_channel' AND content_id = ? AND tag_id = ? LIMIT 1",
    [r.id, tagId],
  );
  if (exists.length > 0) continue;
  await bindTag("tvbox_channel", r.id, tagId);
  taggedRooms += 1;
}
console.log(`频道房：共 ${rooms.length}，新打标 ${taggedRooms}`);

// 2) vod 点播
const [vods] = await conn.execute("SELECT id, name, url FROM vod_sources");
let taggedVod = 0;
for (const v of vods) {
  const tag = classifyChannel(v.name, v.url, "");
  const tagId = await ensureTag(tag);
  const [exists] = await conn.execute(
    "SELECT 1 FROM content_tags WHERE content_type = 'vod' AND content_id = ? AND tag_id = ? LIMIT 1",
    [v.id, tagId],
  );
  if (exists.length > 0) continue;
  await bindTag("vod", v.id, tagId);
  taggedVod += 1;
}
console.log(`点播：共 ${vods.length}，新打标 ${taggedVod}`);

console.log("标签分布：");
for (const [name, id] of tagIdCache) {
  const [rows] = await conn.execute("SELECT COUNT(*) AS n FROM content_tags WHERE tag_id = ?", [id]);
  console.log(`  ${name}: ${rows[0].n} 条`);
}

await conn.end();
