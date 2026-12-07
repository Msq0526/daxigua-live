import { genId } from "../common/audit";
import { exec, q, q1 } from "../common/mysql";

/**
 * 内容标签（B方案标签体系）—— MySQL 存储：
 *   tags          标签字典（管理员后台增删改名；6 个内置标签不可删改）
 *   content_tags  内容↔标签多对多映射（content_type: vod/external/tvbox_channel）
 * 安全约定：映射只存 id；前台展示只回标签 id+name，不回任何内容地址。
 */

export type ContentType = "vod" | "external" | "tvbox_channel";

export interface TagRow {
  id: string;
  name: string;
  createdAt: number;
}

export const CONTENT_TYPES: ContentType[] = ["vod", "external", "tvbox_channel"];

/** 标签名规范化：首尾空白去掉、中间连续的空白压成一个（「游戏  区」和「游戏区」是同一个标签） */
export function normalizeTagName(raw: unknown): string {
  return String(raw ?? "").replace(/\s+/g, " ").trim();
}

/**
 * 内置标签：已废弃——标签全动态（用户拍板：不再预置固定标签，添加源时自定义标签名）。
 * 保留空数组以兼容 import（tags.controller 引用），builtin 恒 false。
 */
export const BUILTIN_TAG_NAMES: string[] = [];

interface RawTag {
  id: string;
  name: string;
  created_at: string | number;
}

function mapTag(r: RawTag): TagRow {
  return { id: r.id, name: r.name, createdAt: Number(r.created_at ?? 0) };
}

export async function listTags(): Promise<TagRow[]> {
  const rows = await q<RawTag>("SELECT id, name, created_at FROM tags ORDER BY created_at ASC, id ASC");
  return rows.map(mapTag);
}

export async function getTagByName(name: string): Promise<TagRow | null> {
  const row = await q1<RawTag>("SELECT id, name, created_at FROM tags WHERE name = ? LIMIT 1", [name]);
  return row ? mapTag(row) : null;
}

export async function getTagById(id: string): Promise<TagRow | null> {
  const row = await q1<RawTag>("SELECT id, name, created_at FROM tags WHERE id = ? LIMIT 1", [id]);
  return row ? mapTag(row) : null;
}

export async function createTag(name: string): Promise<TagRow> {
  const id = genId("tag_").slice(0, 40);
  await exec("INSERT INTO tags (id, name, created_at) VALUES (?, ?, ?)", [id, normalizeTagName(name), Date.now()]);
  return (await getTagById(id))!;
}

export async function renameTag(id: string, name: string): Promise<TagRow | null> {
  const cur = await getTagById(id);
  if (!cur) return null;
  await exec("UPDATE tags SET name = ? WHERE id = ?", [name, id]);
  return getTagById(id);
}

/**
 * 把一个标签合并进另一个（改名成一个已存在的名字 = 合并）：
 * 这个标签下的内容全部改挂到目标标签上，然后删掉它。内容和目标标签原有的内容都不动。
 * 返回被合并的标签名；两个 id 相同或有一个不存在时返回 null。
 */
export async function mergeTagInto(fromId: string, toId: string): Promise<{ from: TagRow; to: TagRow } | null> {
  if (fromId === toId) return null;
  const [from, to] = await Promise.all([getTagById(fromId), getTagById(toId)]);
  if (!from || !to) return null;
  await exec(
    `INSERT IGNORE INTO content_tags (content_type, content_id, tag_id)
     SELECT content_type, content_id, ? FROM content_tags WHERE tag_id = ?`,
    [toId, fromId],
  );
  await deleteTag(fromId);
  return { from, to };
}

/** 删除标签并级联删 content_tags 映射；返回是否真的删了行 */
export async function deleteTag(id: string): Promise<boolean> {
  const res = await exec("DELETE FROM tags WHERE id = ?", [id]);
  await exec("DELETE FROM content_tags WHERE tag_id = ?", [id]);
  return res.affectedRows > 0;
}

/** 批量删除空标签（清理任务用）；返回真的删掉的个数 */
export async function deleteTagsByIds(ids: string[]): Promise<number> {
  let deleted = 0;
  for (const id of ids) {
    if (await deleteTag(id)) deleted += 1;
  }
  return deleted;
}

/** 每个标签下有多少个直播间（导入频道，按房间 id 记）、多少个视频 */
export async function tagUsageCounts(): Promise<Map<string, { rooms: number; vod: number }>> {
  const out = new Map<string, { rooms: number; vod: number }>();
  const rows = await q<{ tag_id: string; rooms: string | number; vod: string | number }>(
    `SELECT ct.tag_id AS tag_id,
            COUNT(DISTINCT CASE WHEN ct.content_type = 'tvbox_channel' THEN r.id END) AS rooms,
            COUNT(DISTINCT CASE WHEN ct.content_type = 'vod' THEN v.id END) AS vod
       FROM content_tags ct
       LEFT JOIN rooms r ON ct.content_type = 'tvbox_channel' AND r.id = ct.content_id
       LEFT JOIN vod_sources v ON ct.content_type = 'vod' AND v.id = ct.content_id
      GROUP BY ct.tag_id`,
  );
  for (const r of rows) {
    const rooms = Number(r.rooms ?? 0);
    const vod = Number(r.vod ?? 0);
    if (rooms > 0 || vod > 0) out.set(r.tag_id, { rooms, vod });
  }
  return out;
}

/**
 * 空标签：下面既没有直播间也没有视频，也没有还在上传中的视频准备用它。
 * minCreatedAt 之前的才算——刚建的标签（管理员可能正准备用）先不动。
 */
export async function listEmptyTagIds(minCreatedAt: number): Promise<string[]> {
  const rows = await q<{ id: string }>(
    `SELECT t.id FROM tags t
      WHERE t.created_at <= ?
        AND NOT EXISTS (SELECT 1 FROM content_tags ct WHERE ct.tag_id = t.id)
        AND NOT EXISTS (
          SELECT 1 FROM vod_uploads vu
           WHERE FIND_IN_SET(t.id, vu.tag_ids) > 0 AND vu.status IN ('uploading', 'merging', 'processing'))
      ORDER BY t.created_at ASC`,
    [minCreatedAt],
  );
  return rows.map((r) => r.id);
}

/**
 * 导入的直播间按当前的自动归类规则重新打标签（后台「按规则重新归类」）。
 * 只动导入频道房（content_tags 里按 tvbox_channel、用房间 id 记的那些），原来的标签全部换成新算出来的。
 * 返回看了几个、改了几个。
 */
export async function reclassifyImportedRooms(): Promise<{ scanned: number; retagged: number }> {
  const rows = await q<{ id: string; title: string; playback_url: string | null; tags: string | null }>(
    `SELECT r.id, r.title, r.playback_url,
            (SELECT GROUP_CONCAT(t.name ORDER BY t.name SEPARATOR '|')
               FROM content_tags ct JOIN tags t ON t.id = ct.tag_id
              WHERE ct.content_type = 'tvbox_channel' AND ct.content_id = r.id) AS tags
       FROM rooms r
      WHERE r.room_type = 'redirect' AND r.banned = 0`,
  );
  const { classifyChannel } = await import("../content-import/auto-classify");
  const { ensureTag } = await import("../tvbox/tvbox.service");
  let retagged = 0;
  for (const r of rows) {
    const want = classifyChannel(r.title ?? "", r.playback_url ?? "", "");
    if (!want) continue;
    const have = String(r.tags ?? "").split("|").filter(Boolean);
    if (have.length === 1 && have[0] === want) continue;
    const tag = await ensureTag(want);
    await exec("DELETE FROM content_tags WHERE content_type = 'tvbox_channel' AND content_id = ?", [r.id]);
    await exec(
      "INSERT IGNORE INTO content_tags (content_type, content_id, tag_id) VALUES ('tvbox_channel', ?, ?)",
      [r.id, tag.id],
    );
    retagged += 1;
  }
  return { scanned: rows.length, retagged };
}

/* ---------------- 内容↔标签映射 ---------------- */

/** 覆盖式绑定：先清旧映射再写入（多选提交语义；tagIds 空数组=清空标签） */
export async function setContentTags(contentType: ContentType, contentId: string, tagIds: string[]): Promise<void> {
  await exec("DELETE FROM content_tags WHERE content_type = ? AND content_id = ?", [contentType, contentId]);
  const uniq = [...new Set(tagIds.map((s) => String(s ?? "").trim()).filter(Boolean))];
  for (const tagId of uniq) {
    // 标签不存在时跳过（防脏引用）；单条失败不阻断其余绑定
    const tag = await getTagById(tagId);
    if (!tag) continue;
    await exec(
      "INSERT IGNORE INTO content_tags (content_type, content_id, tag_id) VALUES (?, ?, ?)",
      [contentType, contentId, tagId],
    );
  }
}

/** 给内容追加标签（存在则忽略）；TVBox 逐条频道建房时用 */
export async function addContentTag(contentType: ContentType, contentId: string, tagId: string): Promise<void> {
  const tag = await getTagById(tagId);
  if (!tag) return;
  await exec(
    "INSERT IGNORE INTO content_tags (content_type, content_id, tag_id) VALUES (?, ?, ?)",
    [contentType, contentId, tagId],
  );
}

/** 单条内容的标签 id 列表 */
export async function listContentTagIds(contentType: ContentType, contentId: string): Promise<string[]> {
  const rows = await q<{ tag_id: string }>(
    "SELECT tag_id FROM content_tags WHERE content_type = ? AND content_id = ?",
    [contentType, contentId],
  );
  return rows.map((r) => r.tag_id);
}

/**
 * 批量取一组内容的标签（一次 IN 查询）：contentId → tagId[]
 * 列表接口附标签用；非法 contentType 抛错（防拼 SQL）。
 */
export async function listContentTagsBatch(
  contentType: ContentType,
  contentIds: string[],
): Promise<Map<string, string[]>> {
  const out = new Map<string, string[]>();
  if (contentIds.length === 0) return out;
  if (!CONTENT_TYPES.includes(contentType)) throw new Error(`非法内容类型 ${contentType}`);
  const ph = contentIds.map(() => "?").join(",");
  const rows = await q<{ content_id: string; tag_id: string }>(
    `SELECT content_id, tag_id FROM content_tags
      WHERE content_type = ? AND content_id IN (${ph})
      ORDER BY tag_id ASC`,
    [contentType, ...contentIds],
  );
  for (const r of rows) {
    const list = out.get(r.content_id) ?? [];
    list.push(r.tag_id);
    out.set(r.content_id, list);
  }
  return out;
}

/**
 * 批量取一组内容的标签名（一次 IN 查询）：contentId → 标签名[]（按名字排序，输出稳定）。
 * 直播广场卡片上显示用；非法 contentType 抛错（防拼 SQL）。
 */
export async function listContentTagNamesBatch(
  contentType: ContentType,
  contentIds: string[],
): Promise<Map<string, string[]>> {
  const out = new Map<string, string[]>();
  if (contentIds.length === 0) return out;
  if (!CONTENT_TYPES.includes(contentType)) throw new Error(`非法内容类型 ${contentType}`);
  const ph = contentIds.map(() => "?").join(",");
  const rows = await q<{ content_id: string; name: string }>(
    `SELECT ct.content_id, t.name FROM content_tags ct JOIN tags t ON t.id = ct.tag_id
      WHERE ct.content_type = ? AND ct.content_id IN (${ph})
      ORDER BY t.name ASC`,
    [contentType, ...contentIds],
  );
  for (const r of rows) {
    const list = out.get(r.content_id) ?? [];
    list.push(r.name);
    out.set(r.content_id, list);
  }
  return out;
}

/** 删除内容的全部标签映射（内容删除时级联调用） */
export async function deleteContentTags(contentType: ContentType, contentId: string): Promise<void> {
  await exec("DELETE FROM content_tags WHERE content_type = ? AND content_id = ?", [contentType, contentId]);
}

/**
 * 标签过滤：返回该标签下的 content_id 集合（用于列表接口 ?tag= 过滤）。
 * tagId 为空/未命中任何内容时返回空集合（调用方按「无结果」处理，不回退全量）。
 */
export async function listContentIdsByTag(contentType: ContentType, tagId: string): Promise<Set<string>> {
  const rows = await q<{ content_id: string }>(
    "SELECT content_id FROM content_tags WHERE content_type = ? AND tag_id = ?",
    [contentType, tagId],
  );
  return new Set(rows.map((r) => r.content_id));
}
