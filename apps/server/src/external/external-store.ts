import { ErrorCode } from "@starlive/shared";
import { BizException } from "../common/errors";
import { exec, q, q1 } from "../common/mysql";

export type ExternalSourceStatus = "pulling" | "stopped" | "error";

/**
 * 同一推流/播放地址已经接入过（用户需求：同一条流不要重复建直播间）。
 * 单独成类便于批量导入把它计成「跳过」而不是「失败」。
 */
export class DuplicateExternalSourceError extends BizException {
  /** 标记位：批量导入靠它区分「跳过」与「失败」（跨 mock 比 instanceof 稳） */
  readonly duplicateSource = true;

  constructor(roomTitle?: string) {
    super(
      ErrorCode.INVALID_AMOUNT,
      roomTitle
        ? `该直播源已存在（与「${roomTitle}」是同一推流地址），已跳过重复添加`
        : "该直播源已存在（同一推流地址），已跳过重复添加",
    );
  }
}

export interface ExternalSource {
  id: string;
  roomId: string;
  /** 当前生效的拉流地址（平台源为带签名的直链，会随重解析更新） */
  sourceUrl: string;
  /** 管理员原始输入（房间号/直播间链接/直链）——断流重拉与恢复轮询用它重新解析拿新签名 */
  originUrl: string;
  consent: boolean;
  status: ExternalSourceStatus;
  createdBy: string | null;
  createdAt: number;
}

interface Row {
  id: string;
  room_id: string;
  source_url: string;
  origin_url: string;
  consent: number;
  status: ExternalSourceStatus;
  created_by: string | null;
  created_at: number | string;
}

function toSource(r: Row): ExternalSource {
  return {
    id: r.id,
    roomId: r.room_id,
    sourceUrl: r.source_url,
    // 迁移 024 前的旧行 origin_url 恒空：回填前防御性兜底为 source_url
    originUrl: r.origin_url || r.source_url,
    consent: Number(r.consent) === 1,
    status: r.status,
    createdBy: r.created_by,
    createdAt: Number(r.created_at),
  };
}

const COLS = `id, room_id, source_url, origin_url, consent, status, created_by, created_at`;

export async function createExternalSource(input: {
  id: string;
  roomId: string;
  sourceUrl: string;
  /** 管理员原始输入；缺省视为直链（与 sourceUrl 相同） */
  originUrl?: string;
  consent: boolean;
  createdBy: string;
}): Promise<ExternalSource> {
  const origin = input.originUrl ?? input.sourceUrl;
  await exec(
    `INSERT INTO external_sources (id, room_id, source_url, origin_url, consent, status, created_by, created_at)
     VALUES (?, ?, ?, ?, ?, 'pulling', ?, ?)`,
    [input.id, input.roomId, input.sourceUrl, origin, input.consent ? 1 : 0, input.createdBy, Date.now()],
  );
  const row = await q1<Row>(`SELECT ${COLS} FROM external_sources WHERE id = ?`, [input.id]);
  return toSource(row!);
}

export async function getExternalSource(id: string): Promise<ExternalSource | null> {
  const row = await q1<Row>(`SELECT ${COLS} FROM external_sources WHERE id = ?`, [id]);
  return row ? toSource(row) : null;
}

export async function listExternalSources(roomId: string): Promise<ExternalSource[]> {
  const rows = await q<Row>(
    `SELECT ${COLS} FROM external_sources WHERE room_id = ? ORDER BY created_at DESC`,
    [roomId],
  );
  return rows.map(toSource);
}

/** 全量列表（admin 内容源管理页）：按创建时间倒序 */
export async function listAllExternalSources(): Promise<ExternalSource[]> {
  const rows = await q<Row>(
    `SELECT ${COLS} FROM external_sources ORDER BY created_at DESC LIMIT 500`,
  );
  return rows.map(toSource);
}

export async function setExternalSourceStatus(
  id: string,
  status: ExternalSourceStatus,
): Promise<void> {
  await exec(`UPDATE external_sources SET status = ? WHERE id = ?`, [status, id]);
}

/** 更新源地址（拉流地址变更后由 service 重启拉流）；originUrl 仅在管理员改原始输入时同步 */
export async function updateExternalSource(
  id: string,
  patch: { sourceUrl?: string; originUrl?: string },
): Promise<ExternalSource | null> {
  const cur = await getExternalSource(id);
  if (!cur) return null;
  await exec("UPDATE external_sources SET source_url = ?, origin_url = ? WHERE id = ?", [
    patch.sourceUrl ?? cur.sourceUrl,
    patch.originUrl ?? cur.originUrl,
    id,
  ]);
  return getExternalSource(id);
}

/** 删除源行（service 先 kill ffmpeg + 删 redirect 房间） */
export async function deleteExternalSource(id: string): Promise<boolean> {
  const res = await exec("DELETE FROM external_sources WHERE id = ?", [id]);
  return res.affectedRows > 0;
}

/** 批量删除源行（service 先逐个 kill ffmpeg + 批量删 redirect 房间） */
export async function deleteExternalSources(ids: string[]): Promise<number> {
  if (ids.length === 0) return 0;
  const ph = ids.map(() => "?").join(",");
  const res = await exec(`DELETE FROM external_sources WHERE id IN (${ph})`, ids);
  return res.affectedRows ?? 0;
}

/** 重启后内存里的 ffmpeg pid 已丢失：把 DB 里的 pulling 全部诚实地标为 stopped；返回被复位行的 roomId 供房间状态同步 */
export async function resetPullingToStopped(): Promise<string[]> {
  const rows = await q<Row>(`SELECT ${COLS} FROM external_sources WHERE status = 'pulling'`);
  if (rows.length > 0) {
    const ids = rows.map((r) => r.id);
    const ph = ids.map(() => "?").join(",");
    await exec(`UPDATE external_sources SET status = 'stopped' WHERE id IN (${ph})`, ids);
  }
  return rows.map((r) => r.room_id);
}
