import { q, q1, exec } from "./mysql";

/**
 * 关注关系 —— MySQL 实现（P1 迁移）
 * 表 follows(follower_id, streamer_id) 主键联合，天然幂等。
 */
export async function addFollow(followerId: string, streamerId: string): Promise<void> {
  if (followerId === streamerId) return;
  await exec(
    `INSERT INTO follows (follower_id, streamer_id, created_at) VALUES (?, ?, ?)
     ON DUPLICATE KEY UPDATE created_at = created_at`,
    [followerId, streamerId, Date.now()],
  );
}

export async function removeFollow(followerId: string, streamerId: string): Promise<void> {
  await exec("DELETE FROM follows WHERE follower_id = ? AND streamer_id = ?", [
    followerId,
    streamerId,
  ]);
}

/** 某主播的粉丝数 */
export async function countFollowers(streamerId: string): Promise<number> {
  const row = await q1<{ n: string | number }>(
    "SELECT COUNT(*) AS n FROM follows WHERE streamer_id = ?",
    [streamerId],
  );
  return Number(row?.n ?? 0);
}

/** 某用户关注了多少人 */
export async function countFollowing(followerId: string): Promise<number> {
  const row = await q1<{ n: string | number }>(
    "SELECT COUNT(*) AS n FROM follows WHERE follower_id = ?",
    [followerId],
  );
  return Number(row?.n ?? 0);
}

export async function isFollowing(followerId: string, streamerId: string): Promise<boolean> {
  const row = await q1<{ x: number }>(
    "SELECT 1 AS x FROM follows WHERE follower_id = ? AND streamer_id = ? LIMIT 1",
    [followerId, streamerId],
  );
  return Boolean(row);
}

/** 我关注的人（按关注时间倒序） */
export async function listFollowingIds(followerId: string, limit = 200): Promise<string[]> {
  const rows = await q<{ streamer_id: string }>(
    "SELECT streamer_id FROM follows WHERE follower_id = ? ORDER BY created_at DESC LIMIT ?",
    [followerId, limit],
  );
  return rows.map((r) => r.streamer_id);
}

export async function followStatus(
  viewerId: string | undefined,
  streamerId: string,
): Promise<{ followers: number; following: boolean }> {
  const [followers, following] = await Promise.all([
    countFollowers(streamerId),
    viewerId ? isFollowing(viewerId, streamerId) : Promise.resolve(false),
  ]);
  return { followers, following };
}
