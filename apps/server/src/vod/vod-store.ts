import { genId } from "../common/audit";
import { exec, q, q1 } from "../common/mysql";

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

function toCard(r: VodSourceRow): VodCard {
  return { id: r.id, name: r.name, cover: r.cover, category: r.category, sort: r.sort, playCount: r.playCount };
}

/** SELECT 公共列清单（含 play_count） */
const COLS = "id, name, url, cover, category, sort, play_count, created_at";

export async function listVodSources(): Promise<VodSourceRow[]> {
  const rows = await q<RawVodSource>(
    `SELECT ${COLS} FROM vod_sources ORDER BY sort ASC, created_at ASC, id ASC`,
  );
  return rows.map(mapRow);
}

/** 前台卡片列表：按 sort 升序，映射时即剥离 url */
export async function listVodCards(): Promise<VodCard[]> {
  return (await listVodSources()).map(toCard);
}

/** 热门影视：按播放量降序取前 N（默认 100），用于广场「热门影视」分区 */
export async function listHotVodCards(limit = 100): Promise<VodCard[]> {
  const rows = await q<RawVodSource>(
    `SELECT ${COLS} FROM vod_sources ORDER BY play_count DESC, sort ASC, created_at ASC LIMIT ?`,
    [Math.max(1, Math.min(500, Math.floor(limit)))],
  );
  return rows.map(mapRow).map(toCard);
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
}

export async function createVodSource(input: VodSourceInput): Promise<VodSourceRow> {
  const id = genId("vod_").slice(0, 32);
  const now = Date.now();
  await exec(
    "INSERT INTO vod_sources (id, name, url, cover, category, sort, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)",
    [id, input.name, input.url, input.cover ?? null, input.category ?? "电视剧", Math.floor(input.sort ?? 0), now],
  );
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
  return getVodSource(id);
}

export async function deleteVodSource(id: string): Promise<boolean> {
  const res = await exec("DELETE FROM vod_sources WHERE id = ?", [id]);
  return res.affectedRows > 0;
}
