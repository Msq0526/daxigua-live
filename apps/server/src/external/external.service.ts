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
import { discoverBiliRooms } from "./bili-discovery";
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

/** 一键遍历 B站自动接入：任务进度快照（内存态，前端轮询） */
export interface AutoImportProgress {
  taskId: string;
  /** running | done | error（running 期间可重复查询，done/error 为终态） */
  state: "running" | "done" | "error";
  /** 已扫描的候选房间数 */
  scanned: number;
  /** 新增源数 */
  added: number;
  /** 幂等跳过数（已在库） */
  skipped: number;
  /** 处理失败数（单个失败不中断整体） */
  failed: number;
  /** 当前正在处理的房间名（空=空闲） */
  current: string;
  /** 本次共发现并确认在线的房间数 */
  total: number;
  error?: string;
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
  /** taskId -> 一键遍历进度（内存态；重启即清空，终态任务保留供轮询，最多保留 200 个） */
  private readonly autoImportTasks = new Map<string, AutoImportProgress>();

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

  /* ---------------- 一键遍历 B站自动接入 ---------------- */

  /** 触发一键遍历：后台任务（不阻塞请求），立即返回 taskId，前端轮询 getAutoImportStatus */
  startAutoImportBili(
    userId: string,
    opts: { pages?: number; concurrency?: number } = {},
  ): { taskId: string } {
    const taskId = genId("task_");
    const progress: AutoImportProgress = {
      taskId,
      state: "running",
      scanned: 0,
      added: 0,
      skipped: 0,
      failed: 0,
      current: "",
      total: 0,
    };
    this.autoImportTasks.set(taskId, progress);
    // 内存上限保护：终态任务保留供轮询，最多留 200 个（FIFO 淘汰最旧）
    if (this.autoImportTasks.size > 200) {
      const oldest = this.autoImportTasks.keys().next().value;
      if (oldest) this.autoImportTasks.delete(oldest);
    }
    void this.runAutoImportBili(taskId, userId, opts);
    return { taskId };
  }

  /** 查询一键遍历进度（终态保留；未知 taskId 返回 null → 前端 404） */
  getAutoImportStatus(taskId: string): AutoImportProgress | null {
    return this.autoImportTasks.get(taskId) ?? null;
  }

  /** 后台执行体：发现 → 逐房间幂等接入（失败跳过不中断），写进度快照 */
  private async runAutoImportBili(
    taskId: string,
    userId: string,
    opts: { pages?: number; concurrency?: number },
  ): Promise<void> {
    const progress = this.autoImportTasks.get(taskId);
    if (!progress) return;
    try {
      // 1) 发现在线房间（B站 API 有风控，内部已带重试+小并发）
      const rooms = await discoverBiliRooms({
        pages: opts.pages ?? 5,
        concurrency: opts.concurrency ?? 3,
      });
      progress.total = rooms.length;
      if (rooms.length === 0) {
        progress.current = "";
        progress.state = "done";
        return;
      }

      // 2) 预载已接入源（幂等判定用）：源名（room 标题）+ sourceUrl 双重口径
      const rows = await listAllExternalSources();
      const existingTitles = new Set<string>();
      const existingUrls = new Set<string>();
      for (const s of rows) {
        existingUrls.add(s.sourceUrl);
        const room = await getRoom(s.roomId).catch(() => null);
        if (room?.title) existingTitles.add(room.title);
      }

      // 3) 确保「哔哩哔哩」标签存在（全动态标签体系：不存在则新建）
      const biliTagId = await this.ensureBiliTag();

      // 4) 逐房间处理（并发上限信号量 + 限流延时）
      // 关键：B站源走 libx264 转码（极耗 CPU），同时活跃转码进程数必须封顶，
      // 否则 8 核机器跑 20+ 路转码 → Load 200 → 转码进程被饿死/批量失败。
      // MAX_CONCURRENT_TRANSCODE = 同时最多接入(启动转码)的房间数，其余排队等待。
      // ultrafast+720p 单路约 43% CPU，8 核可跑 18 路；上限 8 兼顾批量导入速度与安全余量。
      const MAX_CONCURRENT_TRANSCODE = 8;
      let active = 0;
      const queue: (() => void)[] = [];
      const acquire = () =>
        new Promise<void>((resolve) => {
          if (active < MAX_CONCURRENT_TRANSCODE) {
            active++;
            resolve();
          } else {
            queue.push(resolve);
          }
        });
      const release = () => {
        active--;
        const next = queue.shift();
        if (next) {
          active++;
          next();
        }
      };

      for (const room of rooms) {
        progress.scanned++;
        progress.current = room.title || `B站-${room.roomId}`;
        try {
          // 幂等：源名（房间标题）或 sourceUrl 已含该房间号 → 跳过
          if (existingTitles.has(room.title) || this.urlContainsRoomId(existingUrls, room.roomId)) {
            progress.skipped++;
            continue;
          }
          await acquire();
          try {
            // 复用现有 create() 逻辑：resolveBili→预检→建房→startPull(transcode=true)
            const created = await this.create(userId, {
              name: room.title || `B站-${room.roomId}`,
              sourceUrl: room.roomId, // 纯数字房间号，normalizeSourceUrl 会解析成 m3u8
              consent: true,
              tagIds: biliTagId ? [biliTagId] : [],
            });
            progress.added++;
            existingTitles.add(room.title);
            existingUrls.add(created.sourceUrl);
          } finally {
            release();
          }
        } catch (e) {
          progress.failed++;
          this.logger.warn(
            `[auto-import] 房间接入失败 roomId=${room.roomId}: ${e instanceof Error ? e.message : String(e)}`,
          );
        }
        // 限流：逐房间 500-1000ms 延时（B站 API 风控严格）
        await new Promise((r) => setTimeout(r, 500 + Math.floor(Math.random() * 500)));
      }
      progress.current = "";
      progress.state = "done";
    } catch (e) {
      progress.state = "error";
      progress.error = e instanceof Error ? e.message : String(e);
      this.logger.error(`[auto-import] 任务 ${taskId} 异常: ${progress.error}`);
    }
  }

  /** 确保「哔哩哔哩」标签存在；失败返回 null（不阻断接入） */
  private async ensureBiliTag(): Promise<string | null> {
    try {
      const { getTagByName, createTag } = await import("../tags/tag-store");
      let tag = await getTagByName("哔哩哔哩");
      if (!tag) {
        tag = await createTag("哔哩哔哩").catch(() => null);
      }
      return tag?.id ?? null;
    } catch {
      return null;
    }
  }

  /** sourceUrl 是否已引用某 B站房间号（幂等兜底：cid 参数或裸房间号出现即视为已接入） */
  private urlContainsRoomId(urls: Set<string>, roomId: string): boolean {
    if (!roomId) return false;
    for (const u of urls) {
      if (u.includes(roomId)) return true;
    }
    return false;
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
      args.push(
        "-c:v",
        "libx264",
        "-preset",
        "ultrafast", // 超快档：单路 CPU 43% vs veryfast 375%（降 88%），8 核可跑 18 路批量转码
        "-vf",
        "scale=-2:720", // 降分辨率到 720p（B站源多为 1080p/4K，直播转 720p 视觉差异小，CPU 大降）
        "-tune",
        "zerolatency",
        "-c:a",
        "aac",
        "-fps_mode",
        "cfr",
        "-f",
        "flv",
        target,
      );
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
