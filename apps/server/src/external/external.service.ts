import { Injectable, Logger, OnModuleInit } from "@nestjs/common";
import { spawn, type ChildProcessWithoutNullStreams } from "child_process";
import { ErrorCode } from "@starlive/shared";
import { genId, writeAdminAuditLog } from "../common/audit";
import { BizException } from "../common/errors";
import { config } from "../config/config";
import {
  createRedirectRoom,
  deleteRoom,
  deleteRoomsBatch,
  getRoom,
  setRoomField,
  setRoomStatus,
} from "../common/room-store";
import { probePlayable } from "../rooms/room-health.service";
import { normalizeSourceUrl } from "./bili-resolver";
import { addContentTag, setContentTags } from "../tags/tag-store";
import {
  createExternalSource,
  deleteExternalSource,
  deleteExternalSources,
  getExternalSource,
  listAllExternalSources,
  listExternalSources,
  resetPullingToStopped,
  setExternalSourceStatus,
  updateExternalSource,
  type ExternalSource,
} from "./external-store";

/** svc 名 = ext_<sourceId>，MediaMTX 里的路径名，也用于拼播放地址 */
function svcName(id: string): string {
  return `ext_${id}`;
}

interface PullJob {
  pid: number;
  proc: ChildProcessWithoutNullStreams;
}

/**
 * 免费直播源（外部直播源）：
 * 管理员填 名称+源地址+授权 → 服务端自动创建 room_type=redirect 观看房并拉流转推，
 * 源的启停直接驱动房间 live/idle，观众在直播广场按普通房间观看（前端零引流露出）。
 */
@Injectable()
export class ExternalService implements OnModuleInit {
  private readonly logger = new Logger(ExternalService.name);
  /** sourceId -> ffmpeg 进程（重启即丢，onModuleInit 里把 DB 的 pulling 复位） */
  private readonly procs = new Map<string, PullJob>();

  async onModuleInit(): Promise<void> {
    // 重启后 ffmpeg 进程已丢：把 pulling 复位 stopped，其 redirect 房间同步置 idle
    const roomIds = await resetPullingToStopped();
    for (const roomId of roomIds) {
      await setRoomStatus(roomId, "idle").catch(() => undefined);
    }
  }

  /** HLS 播放地址（经服务端 /hls 反代到 MediaMTX） */
  playbackUrl(id: string): string {
    return `/hls/${svcName(id)}/index.m3u8`;
  }

  /** WebRTC(WHEP) 播放地址；未配置前缀则 undefined（前端回落 HLS） */
  whepUrl(id: string): string | undefined {
    const base = (config.webrtcBaseUrl ?? "").replace(/\/+$/, "");
    return base ? `${base}/${svcName(id)}/whep` : undefined;
  }

  /**
   * 添加源并自动建房：
   * 1. 建 room_type=redirect 房间（owner=操作管理员，title=源名称，status=idle）
   * 2. 写 external_sources.room_id = 新房间 id
   * 3. 启动 ffmpeg 拉流 → 拉流即置房间 active
   */
  async create(
    userId: string,
    input: { name: string; sourceUrl: string; consent?: boolean; tagIds?: string[] },
  ): Promise<ExternalSource & { playbackUrl: string; whepUrl?: string }> {
    if (input.consent !== true) {
      throw new BizException(ErrorCode.FORBIDDEN, "必须勾选「本人自愿上传自己的直播源」");
    }
    const name = (input.name ?? "").trim();
    if (!name || name.length > 120) {
      throw new BizException(ErrorCode.INVALID_AMOUNT, "请填写源名称（≤120 字）");
    }
    const sourceUrl = (input.sourceUrl ?? "").trim();
    // 支持 B站直播间号/链接：自动解析成真实 m3u8（其余 http(s)/rtmp 原样）
    const normalized = await normalizeSourceUrl(sourceUrl);
    const resolvedUrl = normalized.sourceUrl;
    if (!/^(https?|rtmps?):\/\//i.test(resolvedUrl)) {
      throw new BizException(ErrorCode.INVALID_AMOUNT, "源地址必须以 http(s):// 或 rtmp(s):// 开头");
    }
    // B站解析出的 m3u8 带签名参数可能 >512 字；上限放宽到 2048（仅对解析后的地址）
    if (resolvedUrl.length > 2048) {
      throw new BizException(ErrorCode.INVALID_AMOUNT, "源地址过长");
    }

    // 添加前预检（用户核心需求）：源不可达 → 拒绝创建（防止死链房上架后才暴露）
    const reachable = await probePlayable(resolvedUrl, 8000);
    if (!reachable) {
      throw new BizException(ErrorCode.INVALID_AMOUNT, "源无法访问，已取消添加");
    }

    // 自动创建 redirect 观看房：owner=操作管理员（不占用其「一账号一房」普通房额度）；
    // 房间行直接带 ext 播放地址（观众房间页/列表无需再查源表）
    const id = genId("src_");
    const roomId = genId("room_");
    await createRedirectRoom({
      id: roomId,
      title: name,
      ownerId: userId,
      playbackUrl: this.playbackUrl(id),
    });

    const source = await createExternalSource({
      id,
      roomId,
      sourceUrl: resolvedUrl,
      consent: true,
      createdBy: userId,
    });
    // 标签绑定（可多选可不选）：external 源与对应 redirect 房各绑一份（两处过滤口径都要用）
    const tagIds = Array.isArray(input.tagIds) ? input.tagIds : [];
    for (const t of tagIds) await addContentTag("external", id, t);
    for (const t of tagIds) await addContentTag("tvbox_channel", roomId, t);

    this.startPull(source.id, resolvedUrl, roomId, normalized.platform === "bilibili");
    return { ...source, playbackUrl: this.playbackUrl(id), whepUrl: this.whepUrl(id) };
  }

  /** 全量源列表（admin 内容源管理页）：附对应房间标题与状态 + 标签（编辑表单回显用） */
  async listAll(): Promise<
    Array<
      ExternalSource & {
        playbackUrl: string;
        whepUrl?: string;
        roomTitle?: string;
        roomStatus?: string;
        tagIds?: string[];
      }
    >
  > {
    const rows = await listAllExternalSources();
    const { listContentTagsBatch } = await import("../tags/tag-store");
    const tagMap = await listContentTagsBatch(
      "external",
      rows.map((s) => s.id),
    ).catch(() => new Map<string, string[]>());
    return Promise.all(
      rows.map(async (s) => {
        const room = await getRoom(s.roomId).catch(() => null);
        return {
          ...s,
          playbackUrl: this.playbackUrl(s.id),
          whepUrl: this.whepUrl(s.id),
          roomTitle: room?.title,
          roomStatus: room?.status,
          tagIds: tagMap.get(s.id) ?? [],
        };
      }),
    );
  }

  async list(
    roomId: string,
  ): Promise<(ExternalSource & { playbackUrl: string; whepUrl?: string })[]> {
    const rows = await listExternalSources(roomId);
    return rows.map((s) => ({
      ...s,
      playbackUrl: this.playbackUrl(s.id),
      whepUrl: this.whepUrl(s.id),
    }));
  }

  /** 停止拉流：源 → stopped，对应 redirect 房间 → idle */
  async stop(id: string, actorId: string): Promise<ExternalSource> {
    const source = await getExternalSource(id);
    if (!source) throw new BizException(ErrorCode.NOT_FOUND, "源不存在");
    await this.requireOwnerOrAdmin(source.createdBy, actorId);

    this.killProc(id);
    await setExternalSourceStatus(id, "stopped");
    await setRoomStatus(source.roomId, "idle").catch(() => undefined);
    return { ...source, status: "stopped" };
  }

  /** 编辑源（名称→redirect 房间标题；地址→重新拉流）：合并页直播编辑单次提交 */
  async update(
    id: string,
    actorId: string,
    input: { name?: string; sourceUrl?: string; tagIds?: string[] },
  ): Promise<ExternalSource & { playbackUrl: string; whepUrl?: string }> {
    const source = await getExternalSource(id);
    if (!source) throw new BizException(ErrorCode.NOT_FOUND, "源不存在");
    await this.requireOwnerOrAdmin(source.createdBy, actorId);

    const name = (input?.name ?? "").trim();
    if (input?.name !== undefined && (!name || name.length > 120)) {
      throw new BizException(ErrorCode.INVALID_AMOUNT, "源名称必填且 ≤120 字");
    }
    const sourceUrl = (input?.sourceUrl ?? "").trim();
    let resolvedUrl = sourceUrl;
    let normalized: { sourceUrl: string; platform?: "bilibili"; roomId?: string } = { sourceUrl };
    if (input?.sourceUrl !== undefined) {
      // 支持 B站房间号/链接：解析成真实 m3u8（其余原样）
      normalized = await normalizeSourceUrl(sourceUrl);
      resolvedUrl = normalized.sourceUrl;
      if (!/^(https?|rtmps?):\/\//i.test(resolvedUrl) || resolvedUrl.length > 2048) {
        throw new BizException(ErrorCode.INVALID_AMOUNT, "源地址必须以 http(s):// 或 rtmp(s):// 开头且 ≤2048 字");
      }
    }

    if (name) await setRoomField(source.roomId, "title", name).catch(() => undefined);
    // 标签编辑：传了 tagIds 才覆盖（未传保持原绑定）
    if (Array.isArray(input?.tagIds)) {
      await setContentTags("external", id, input.tagIds);
      await setContentTags("tvbox_channel", source.roomId, input.tagIds);
    }
    let updated = source;
    if (sourceUrl) {
      // 改地址同样先预检：新地址不可达 → 拒绝修改（保留旧地址可用状态）
      const reachable = await probePlayable(resolvedUrl, 8000);
      if (!reachable) {
        throw new BizException(ErrorCode.INVALID_AMOUNT, "源无法访问，已取消修改");
      }
      this.killProc(id);
      updated = (await updateExternalSource(id, { sourceUrl: resolvedUrl })) ?? source;
      // 重新拉流：仅当原状态为 pulling（用户主动停止的不自动重启）
      if (source.status === "pulling") {
        this.startPull(id, resolvedUrl, source.roomId, normalized.platform === "bilibili");
      }
    }
    return { ...updated, playbackUrl: this.playbackUrl(id), whepUrl: this.whepUrl(id) };
  }

  /** 删除源：kill ffmpeg → 删 redirect 房间 → 删源行（合并页点播/直播统一删除用），写审计日志 */
  async remove(id: string, actorId: string): Promise<{ ok: true; removedRooms: number }> {
    const source = await getExternalSource(id);
    if (!source) throw new BizException(ErrorCode.NOT_FOUND, "源不存在");
    await this.requireOwnerOrAdmin(source.createdBy, actorId);

    this.killProc(id);
    await deleteRoom(source.roomId).catch(() => undefined);
    await deleteExternalSource(id);
    // 级联删标签映射（源与对应 redirect 房两份）
    const { deleteContentTags } = await import("../tags/tag-store");
    await deleteContentTags("external", id).catch(() => undefined);
    await deleteContentTags("tvbox_channel", source.roomId).catch(() => undefined);
    await writeAdminAuditLog("external.source_delete", actorId, {
      id,
      roomId: source.roomId,
      sourceUrl: source.sourceUrl,
    }).catch(() => undefined);
    return { ok: true, removedRooms: 1 };
  }

  /**
   * 批量删除源：逐个 kill ffmpeg → 批量删 redirect 房间 → 批量删源行，写一条审计日志。
   * 语义与单个删除一致；不存在的 id 静默跳过（前端勾选后批量提交，部分已删不阻断）。
   */
  async removeBatch(
    ids: string[],
    actorId: string,
  ): Promise<{ ok: true; removed: number; removedRooms: number }> {
    const uniq = [...new Set((ids ?? []).map((s) => String(s ?? "").trim()).filter(Boolean))];
    if (uniq.length === 0) {
      throw new BizException(ErrorCode.INVALID_AMOUNT, "请选择要删除的直播源");
    }
    if (uniq.length > 200) {
      throw new BizException(ErrorCode.INVALID_AMOUNT, "单次最多删除 200 个直播源");
    }
    // 逐个校验存在+权限（权限口径与单个删除一致：创建者或管理员）
    const found: ExternalSource[] = [];
    for (const id of uniq) {
      const source = await getExternalSource(id);
      if (!source) continue;
      await this.requireOwnerOrAdmin(source.createdBy, actorId);
      found.push(source);
    }

    for (const source of found) this.killProc(source.id);
    const roomIds = found.map((s) => s.roomId);
    await deleteRoomsBatch(roomIds);
    await deleteExternalSources(found.map((s) => s.id));
    // 级联删标签映射（源与对应 redirect 房两份）
    const { deleteContentTags } = await import("../tags/tag-store");
    for (const source of found) {
      await deleteContentTags("external", source.id).catch(() => undefined);
      await deleteContentTags("tvbox_channel", source.roomId).catch(() => undefined);
    }

    await writeAdminAuditLog("external.source_delete_batch", actorId, {
      ids: found.map((s) => s.id),
      count: found.length,
      removedRooms: roomIds.length,
    }).catch(() => undefined);
    return { ok: true, removed: found.length, removedRooms: roomIds.length };
  }

  /** 启动 ffmpeg 拉流：外部源 -> 转 FLV 推回本机 MediaMTX 的 ext_<id> 路径；起流即置房间 live */
  private startPull(id: string, sourceUrl: string, roomId?: string, transcode = false): void {
    const target = `rtmp://127.0.0.1:1935/${svcName(id)}`;
    // B站等带 B 帧的 HLS 源：-c copy 直拷会让 MediaMTX HLS muxer 报「unable to extract DTS: too many reordered frames」
    // → 视频转码（libx264）彻底消除 DTS 重排；普通源仍 -c copy 零转码省 CPU。
    const args = [
      "-loglevel",
      "warning",
      "-user_agent",
      "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Safari/537.36",
      "-referer",
      sourceUrl,
      "-i",
      sourceUrl,
    ];
    if (transcode) {
      args.push("-c:v", "libx264", "-preset", "veryfast", "-tune", "zerolatency", "-c:a", "aac", "-fps_mode", "cfr", "-f", "flv", target);
    } else {
      args.push("-c", "copy", "-fps_mode", "cfr", "-f", "flv", target);
    }
    const proc = spawn(config.ffmpegPath, args) as ChildProcessWithoutNullStreams;

    this.procs.set(id, { pid: proc.pid ?? 0, proc });
    this.logger.log(`[${id}] ffmpeg 拉流启动 pid=${proc.pid} -> ${target}`);

    let stderrTail = "";
    proc.stderr.on("data", (chunk: Buffer) => {
      stderrTail = (stderrTail + chunk.toString()).slice(-2000);
      // ffmpeg 对普通输入也会打 warning 级别的 'Error' 字样（如非致命的错误解析），
      // 这里只在进程已退出时才判 error，避免误杀
    });
    proc.on("error", (err) => {
      this.logger.error(`[${id}] ffmpeg 启动失败: ${err.message}`);
      this.procs.delete(id);
      void setExternalSourceStatus(id, "error").then(() =>
        roomId ? setRoomStatus(roomId, "idle").catch(() => undefined) : undefined,
      );
    });
    proc.on("close", (code) => {
      // had===false 说明 job 已被 stop()/remove() 主动从 procs 移除并处理，不再覆盖
      const had = this.procs.delete(id);
      if (!had) return;
      // 拉流退出/失败即「下线自动关房」：源置 error + redirect 房间立即置 idle
      // （广场对 normal 房只显示 active，下线房随即从「娱乐直播」消失；Reconciler 仍有对账兜底）
      void setExternalSourceStatus(id, "error").then(() => {
        if (roomId) void setRoomStatus(roomId, "idle").catch(() => undefined);
        this.logger.warn(
          `[${id}] ffmpeg 退出 code=${code} tail=${stderrTail.slice(-300)}`,
        );
      });
    });

    // 拉流已启动：房间置 live（状态对账仍由 RoomReconciler 兜底）
    if (roomId) void setRoomStatus(roomId, "active").catch(() => undefined);
  }

  private killProc(id: string): void {
    const job = this.procs.get(id);
    if (!job) return;
    this.procs.delete(id);
    try {
      job.proc.kill("SIGTERM");
    } catch {
      /* 进程可能已退出 */
    }
  }

  private async requireOwnerOrAdmin(createdBy: string | null, actorId: string): Promise<void> {
    if (createdBy === actorId) return;
    const { resolveAdmin } = await import("../common/admin");
    const admin = await resolveAdmin(actorId).catch(() => null);
    if (!admin) throw new BizException(ErrorCode.FORBIDDEN, "只有创建者或管理员可以操作", 403);
  }
}
