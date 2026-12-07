import { genId } from "../common/audit";
import { exec, q, q1 } from "../common/mysql";
import { getAppBaseUrl } from "../common/runtime-config";
import { addContentTag, deleteContentTags, listContentTagsBatch, setContentTags } from "../tags/tag-store";

/**
 * 影视点播源（TVBox-lite 直连版）—— MySQL 存储。
 * 安全约定：列表接口永不返回 url；url 只在 play 接口按需下发。
 */
export interface VodSourceRow {
  id: string;
  name: string;
  url: string;
  cover: string | null;
  category: string;
  sort: number;
  playCount: number;
  createdAt: number;
}

/** 列表/卡片投影：绝不包含 url（普通用户不该看到「源/地址」概念） */
export interface VodCard {
  id: string;
  name: string;
  cover: string | null;
  category: string;
  sort: number;
  playCount: number;
  /** 命中的标签 id 列表（前台按 id 高亮筛选；仅 ?tag= 查询路径下发，普通列表为空省流量） */
  tagIds?: string[];
}

interface RawVodSource {
  id: string;
  name: string;
  url: string;
  cover: string | null;
  category: string;
  sort: string | number;
  play_count?: string | number;
  created_at: string | number;
}

function mapRow(r: RawVodSource): VodSourceRow {
  return {
    id: r.id,
    name: r.name,
    url: r.url,
    cover: r.cover ?? null,
    category: r.category,
    sort: Number(r.sort ?? 0),
    playCount: Number(r.play_count ?? 0),
    createdAt: Number(r.created_at ?? 0),
  };
}

function toCard(r: VodSourceRow, tagIds?: string[]): VodCard {
  return {
    id: r.id,
    name: r.name,
    cover: r.cover,
    category: r.category,
    sort: r.sort,
    playCount: r.playCount,
    ...(tagIds ? { tagIds } : {}),
  };
}

/** SELECT 公共列清单（含 play_count） */
const COLS = "id, name, url, cover, category, sort, play_count, created_at";

export async function listVodSources(): Promise<VodSourceRow[]> {
  const rows = await q<RawVodSource>(
    `SELECT ${COLS} FROM vod_sources ORDER BY sort ASC, created_at ASC, id ASC`,
  );
  return rows.map(mapRow);
}

/**
 * 后台「直链」管理列表：只含直链，不含后台上传的视频（它们的 url 是 local:// 占位，由视频库管理）
 */
export async function listVodLinkSources(): Promise<VodSourceRow[]> {
  const rows = await q<RawVodSource>(
    `SELECT ${COLS} FROM vod_sources WHERE url NOT LIKE 'local://%' ORDER BY sort ASC, created_at ASC, id ASC`,
  );
  return rows.map(mapRow);
}

/**
 * 站内相对路径的封面（后台上传的视频是 /api/vod-cover/…）补成完整地址：
 * 网页同源无所谓，App 的图片组件只认完整地址。
 * base 是站点地址：调用方按「这次请求访问的主机」给（见 site-base.ts），走备用域名进来的封面才加载得了；不传用配置的站点地址。
 */
async function absolutizeCovers<T extends { cover: string | null }>(items: T[], base?: string): Promise<T[]> {
  if (!items.some((i) => i.cover?.startsWith("/"))) return items;
  const origin = (base ?? (await getAppBaseUrl())).replace(/\/+$/, "");
  return items.map((i) => (i.cover?.startsWith("/") ? { ...i, cover: `${origin}${i.cover}` } : i));
}

/** 前台卡片列表：按 sort 升序，映射时即剥离 url */
export async function listVodCards(base?: string): Promise<VodCard[]> {
  return absolutizeCovers((await listVodSources()).map((r) => toCard(r)), base);
}

/** 没打任何标签的视频在影视页归到这个伪标签下（用户拍板：影视页不要「全部」，只留细分标签） */
export const VOD_UNTAGGED_TAG_ID = "__untagged";

/** 影视页标签行：只列下面还有视频的标签；有没打标签的视频时追加「未分类」 */
export async function listVodTags(): Promise<{ id: string; name: string; count: number }[]> {
  const rows = await q<{ id: string; name: string; n: string | number }>(
    `SELECT t.id, t.name, COUNT(*) AS n
       FROM tags t JOIN content_tags ct ON ct.tag_id = t.id AND ct.content_type = 'vod'
      GROUP BY t.id, t.name
      ORDER BY t.created_at ASC, t.id ASC`,
  );
  const out = rows.map((r) => ({ id: r.id, name: r.name, count: Number(r.n ?? 0) }));
  const untagged = await q1<{ n: string | number }>(
    `SELECT COUNT(*) AS n FROM vod_sources v
      WHERE NOT EXISTS (SELECT 1 FROM content_tags ct WHERE ct.content_type = 'vod' AND ct.content_id = v.id)`,
  );
  if (Number(untagged?.n ?? 0) > 0) {
    out.push({ id: VOD_UNTAGGED_TAG_ID, name: "未分类", count: Number(untagged!.n) });
  }
  return out;
}

/** 没打任何标签的视频（影视页「未分类」） */
export async function listUntaggedVodCards(base?: string): Promise<VodCard[]> {
  const rows = await q<RawVodSource>(
    `SELECT ${COLS} FROM vod_sources v
      WHERE NOT EXISTS (SELECT 1 FROM content_tags ct WHERE ct.content_type = 'vod' AND ct.content_id = v.id)
      ORDER BY sort ASC, created_at ASC, id ASC`,
  );
  return absolutizeCovers(rows.map(mapRow).map((r) => toCard(r)), base);
}

/**
 * 标签过滤卡片列表（影视页 ?tag= 筛选）：先取标签下内容 id 集合，再在内存过滤 +
 * 批量附 tagIds（前台高亮当前命中标签用）。标签下无内容 → 空数组（不回退全量）。
 */
export async function listVodCardsByTag(tagId: string, base?: string): Promise<VodCard[]> {
  const { listContentIdsByTag } = await import("../tags/tag-store");
  const ids = await listContentIdsByTag("vod", tagId);
  if (ids.size === 0) return [];
  const all = await listVodSources();
  const tagMap = await listContentTagsBatch(
    "vod",
    all.filter((r) => ids.has(r.id)).map((r) => r.id),
  );
  return absolutizeCovers(
    all.filter((r) => ids.has(r.id)).map((r) => toCard(r, tagMap.get(r.id) ?? [])),
    base,
  );
}

/** 热门影视：按播放量降序取前 N（默认 100），用于广场「热门影视」分区 */
export async function listHotVodCards(limit = 100, base?: string): Promise<VodCard[]> {
  const rows = await q<RawVodSource>(
    `SELECT ${COLS} FROM vod_sources ORDER BY play_count DESC, sort ASC, created_at ASC LIMIT ?`,
    [Math.max(1, Math.min(500, Math.floor(limit)))],
  );
  return absolutizeCovers(rows.map(mapRow).map((r) => toCard(r)), base);
}

/** 播放计数自增（play 接口成功下发后调用） */
export async function incrVodPlayCount(id: string): Promise<void> {
  await exec("UPDATE vod_sources SET play_count = play_count + 1 WHERE id = ?", [id]);
}

export async function getVodSource(id: string): Promise<VodSourceRow | null> {
  const row = await q1<RawVodSource>(
    "SELECT id, name, url, cover, category, sort, created_at FROM vod_sources WHERE id = ? LIMIT 1",
    [id],
  );
  return row ? mapRow(row) : null;
}

export interface VodSourceInput {
  name: string;
  url: string;
  cover?: string | null;
  category?: string;
  sort?: number;
  /** 标签 id 列表（可多选可不选；创建时写入 content_tags 映射） */
  tagIds?: string[];
  /** 由哪条订阅的自动同步带入（源目录里的清单）；手动添加的不传 */
  subId?: string | null;
}

export async function createVodSource(input: VodSourceInput): Promise<VodSourceRow> {
  const id = genId("vod_").slice(0, 32);
  const now = Date.now();
  await exec(
    "INSERT INTO vod_sources (id, name, url, cover, category, sort, created_at, sub_id) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
    [
      id,
      input.name,
      input.url,
      input.cover ?? null,
      input.category ?? "电视剧",
      Math.floor(input.sort ?? 0),
      now,
      input.subId ?? null,
    ],
  );
  // 标签绑定（可空）：创建后写入映射
  const tagIds = Array.isArray(input.tagIds) ? input.tagIds : [];
  for (const t of tagIds) await addContentTag("vod", id, t);
  return (await getVodSource(id))!;
}

export async function updateVodSource(
  id: string,
  patch: Partial<VodSourceInput>,
): Promise<VodSourceRow | null> {
  const cur = await getVodSource(id);
  if (!cur) return null;
  const next = {
    name: patch.name ?? cur.name,
    url: patch.url ?? cur.url,
    cover: patch.cover === undefined ? cur.cover : patch.cover,
    category: patch.category ?? cur.category,
    sort: patch.sort === undefined ? cur.sort : Math.floor(patch.sort),
  };
  await exec(
    "UPDATE vod_sources SET name = ?, url = ?, cover = ?, category = ?, sort = ? WHERE id = ?",
    [next.name, next.url, next.cover, next.category, next.sort, id],
  );
  // 标签编辑：传了 tagIds 才覆盖（未传保持原绑定）
  if (Array.isArray(patch.tagIds)) await setContentTags("vod", id, patch.tagIds);
  return getVodSource(id);
}

export async function deleteVodSource(id: string): Promise<boolean> {
  const res = await exec("DELETE FROM vod_sources WHERE id = ?", [id]);
  // 级联删标签映射（删源后映射成脏引用）
  await deleteContentTags("vod", id);
  return res.affectedRows > 0;
}

/* ---------------- 源目录自动同步：订阅带进来的点播条目 ---------------- */

/** 某条订阅带进来的点播条目（同步时和源清单对比用；手动添加的 sub_id 为空，不会出现在这里） */
export async function listVodBySub(subId: string): Promise<Array<{ id: string; name: string; url: string }>> {
  const rows = await q<{ id: string; name: string; url: string }>(
    "SELECT id, name, url FROM vod_sources WHERE sub_id = ? ORDER BY created_at ASC, id ASC",
    [subId],
  );
  return rows.map((r) => ({ id: r.id, name: r.name, url: r.url }));
}

/** 这些地址里，平台上已经有哪些点播条目（不管是谁加的——重复的不建第二份） */
export async function listExistingVodUrls(urls: string[]): Promise<Set<string>> {
  const out = new Set<string>();
  // 分批 IN，防清单很长时语句过长
  for (let i = 0; i < urls.length; i += 500) {
    const batch = urls.slice(i, i + 500);
    if (batch.length === 0) continue;
    const ph = batch.map(() => "?").join(",");
    const rows = await q<{ url: string }>(`SELECT url FROM vod_sources WHERE url IN (${ph})`, batch);
    for (const r of rows) out.add(r.url);
  }
  return out;
}

/** 删除某条订阅带进来的全部点播条目（删除订阅时级联，和它带进来的直播间同一口径）；返回删掉的条数 */
export async function deleteVodBySub(subId: string): Promise<number> {
  const rows = await listVodBySub(subId);
  let removed = 0;
  for (const r of rows) {
    if (await deleteVodSource(r.id).catch(() => false)) removed += 1;
  }
  return removed;
}
