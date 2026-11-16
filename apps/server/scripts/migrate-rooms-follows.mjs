/**
 * 一次性迁移：Redis → MySQL（直播间 / 关注关系）
 *
 * 用法：
 *   cd live-platform
 *   REDIS_URL=redis://127.0.0.1:6379 MYSQL_USER=root node apps/server/scripts/migrate-rooms-follows.mjs
 *
 * 幂等：INSERT ... ON DUPLICATE KEY UPDATE，可重复执行；只读 Redis，不删数据。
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

async function migrateRooms() {
  const ids = await redis.smembers("rooms:set");
  let n = 0;
  for (const id of ids) {
    const r = await redis.hgetall(`room:${id}`);
    if (!r || !r.id) continue;
    await db.execute(
      `INSERT INTO rooms (id, title, announcement, owner_id, is_public, password_hash, category, tags,
                          status, stream_id, stream_key, playback_id, playback_url, provider, banned,
                          created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, CAST(? AS JSON), ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON DUPLICATE KEY UPDATE
         title = VALUES(title), announcement = VALUES(announcement),
         is_public = VALUES(is_public), category = VALUES(category), tags = VALUES(tags),
         status = VALUES(status), stream_id = VALUES(stream_id), stream_key = VALUES(stream_key),
         playback_id = VALUES(playback_id), playback_url = VALUES(playback_url),
         provider = VALUES(provider), banned = VALUES(banned), updated_at = VALUES(updated_at)`,
      [
        r.id,
        r.title ?? "",
        r.announcement ?? "",
        r.ownerId ?? "",
        toBool(r.isPublic),
        r.passwordHash || null,
        r.category || null,
        r.tags && r.tags !== "" ? r.tags : "[]",
        ["idle", "connected", "active"].includes(r.status) ? r.status : "idle",
        r.streamId || null,
        r.streamKey || null,
        r.playbackId || null,
        r.playbackUrl || null,
        r.provider || "selfhosted",
        toBool(r.banned),
        toInt(r.createdAt, Date.now()),
        Date.now(),
      ],
    );
    n++;
  }
  return n;
}

async function migrateFollows() {
  const userIds = await redis.smembers("users:set");
  let n = 0;
  for (const follower of userIds) {
    const targets = await redis.smembers(`user:following:${follower}`);
    for (const streamer of targets) {
      if (!streamer || streamer === follower) continue;
      await db.execute(
        `INSERT INTO follows (follower_id, streamer_id, created_at) VALUES (?, ?, ?)
         ON DUPLICATE KEY UPDATE created_at = created_at`,
        [follower, streamer, Date.now()],
      );
      n++;
    }
  }
  return n;
}

const rooms = await migrateRooms();
const follows = await migrateFollows();

const [[c]] = await db.query(
  "SELECT (SELECT COUNT(*) FROM rooms) r, (SELECT COUNT(*) FROM follows) f",
);
console.log(`迁移完成：rooms=${rooms} follows=${follows}`);
console.log(`库内现有：rooms=${c.r} follows=${c.f}`);

await db.end();
redis.disconnect();
