import { Injectable, Logger, OnModuleInit } from "@nestjs/common";
import { spawn, type ChildProcessWithoutNullStreams } from "child_process";
import { ErrorCode } from "@starlive/shared";
import { genId, writeAdminAuditLog } from "../common/audit";
import { BizException } from "../common/errors";
import { q } from "../common/mysql";
import { config } from "../config/config";
import { normalizePlaybackUrl } from "../tvbox/channel-dedupe";
import {
  createRedirectRoom,
  deleteRoom,
  deleteRoomsBatch,
  getRoom,
  listRooms,
  setRoomField,
  setRoomStatus,
} from "../common/room-store";
import { probePlayable } from "../rooms/room-health.service";
import { normalizeSourceUrl, needsTranscode } from "./stream-resolver";
import type { SourcePlatform } from "./stream-resolver";
import { discoverBiliRooms } from "./bili-discovery";
import { discoverHuyaRooms } from "./huya-discovery";
import { discoverDouyuRooms } from "./douyu-discovery";
import { discoverDouyinRooms } from "./douyin-discovery";
import {
  IMPORT_PLATFORMS,
  effectiveImportConcurrency,
  effectiveMaxTotalPulls,
  importRoomDelayMs,
  isImportPlatform,
  type ImportPlatform,
} from "./import-platforms";
import { addContentTag, setContentTags } from "../tags/tag-store";
import {
  createExternalSource,
  deleteExternalSource,
  deleteExternalSources,
  DuplicateExternalSourceError,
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
  /** 源平台（bilibili/huya/douyu/douyin），决定转码策略与 Referer */
  platform?: SourcePlatform;
  /** 源平台对应的 Referer（普通源用源地址本身） */
  referer?: string;
  /** huya/douyu 首次 -c copy 触发 DTS 重排报错后置 true，重拉时升级为转码 */
  upgradeTranscode?: boolean;
}

/** 一键遍历自动接入：任务进度快照（内存态，前端轮询；多平台共用） */
export interface AutoImportProgress {
  taskId: string;
  /** 本任务的平台（huya|douyu|douyin|bili；旧快照无此字段视为 bili） */
  platform?: ImportPlatform;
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
  /** 断流自动重拉计数（源 id → 已重试次数；startPull 成功启动即清零） */
  private readonly pullRetries = new Map<string, number>();

  async onModuleInit(): Promise<void> {
    // 重启后 ffmpeg 进程已丢：把 pulling 复位 stopped，其 redirect 房间同步置 idle
    const roomIds = await resetPullingToStopped();
    for (const roomId of roomIds) {
      await setRoomStatus(roomId, "idle").catch(() => undefined);
    }
    // error 源周期恢复：主播恢复开播/风控解除后自动复活（0 关闭）
    if (config.externalRecoverMinutes > 0) {
      const ms = config.externalRecoverMinutes * 60_000;
      const timer = setInterval(() => {
        void this.recoverErrorSources().catch((e) =>
          this.logger.warn(`error 源恢复轮询失败: ${e instanceof Error ? e.message : String(e)}`),
        );
      }, ms);
      timer.unref(); // 不阻止进程退出
      this.logger.log(`error 源周期恢复已启动（每 ${config.externalRecoverMinutes} 分钟一轮，每轮最多 10 个）`);
    }
  }

  /**
   * error 源周期恢复（兜底）：断流重拉只有 2 次（指数退避），主播下播几小时后恢复开播、
   * 风控临时失败、签名过期等场景最终会停留 error——这里周期性重解析重拉。
   * 复用重拉的保守语义：重解析失败（大概率仍在下播/风控）静默跳过本轮，不反复打源。
   */
  private async recoverErrorSources(): Promise<void> {
    const all = await listAllExternalSources().catch(() => [] as ExternalSource[]);
    const dead = all.filter((s) => s.status === "error" && s.roomId && !this.procs.has(s.id));
    const batch = dead.slice(0, 10);
    for (const src of batch) {
      try {
        // 平台源签名直链会过期（B站约 40min）：必须用管理员原始输入重新解析拿新签名，
        // 对签名直链本身重解析只会被 resolver 透传 → 403 秒退死循环
        const normalized = await normalizeSourceUrl(src.originUrl || src.sourceUrl);
        const still = await getExternalSource(src.id).catch(() => null);
        if (!still || still.status !== "error" || this.procs.has(src.id)) continue; // 期间被删/手动处理
        if (normalized.sourceUrl !== src.sourceUrl) {
          await updateExternalSource(src.id, { sourceUrl: normalized.sourceUrl }).catch(() => undefined);
        }
        await setExternalSourceStatus(src.id, "pulling").catch(() => undefined);
        this.startPull(src.id, normalized.sourceUrl, src.roomId, normalized.platform, normalized.referer);
      } catch {
        // 重解析失败 = 大概率仍在下播/风控，静默跳过，等下一轮
      }
    }
    if (batch.length) {
      this.logger.log(`error 源恢复轮询：本轮尝试 ${batch.length}/${dead.length} 个`);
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
   * 同一路流是否已接入：归一化地址（忽略 query/hash/大小写/末尾斜杠）后，
   * 比对 ① 已接入的外部源（当前生效地址 + 管理员原始输入）② 所有 redirect 房的源地址
   * （tvbox / 内容导入建的房 playback_url 就是第三方直链）。
   * 外部源房的 playback_url 是平台自己的 /hls/ext_…（每源唯一），不会误判。
   */
  private async findDuplicateSource(
    resolvedUrl: string,
    originInput: string,
  ): Promise<{ roomId?: string; title?: string } | null> {
    const keys = new Set(
      [resolvedUrl, originInput].map((u) => normalizePlaybackUrl(u)).filter(Boolean),
    );
    if (keys.size === 0) return null;

    const [sources, rooms] = await Promise.all([
      listAllExternalSources().catch(() => [] as ExternalSource[]),
      q<{ id: string; title: string; playback_url: string | null }>(
        `SELECT id, title, playback_url FROM rooms
          WHERE room_type = 'redirect' AND banned = 0
            AND playback_url IS NOT NULL AND playback_url <> ''`,
      ).catch(() => []),
    ]);
    for (const s of sources) {
      if (keys.has(normalizePlaybackUrl(s.sourceUrl)) || keys.has(normalizePlaybackUrl(s.originUrl))) {
        return { roomId: s.roomId };
      }
    }
    for (const r of rooms) {
      if (r.playback_url && keys.has(normalizePlaybackUrl(r.playback_url))) {
        return { roomId: r.id, title: r.title };
      }
    }
    return null;
  }

  /**
   * 添加源并自动建房：
   * 1. 按推流/播放地址全局去重（同一路流已有房 → DuplicateExternalSourceError）
   * 2. 建 room_type=redirect 房间（owner=操作管理员，title=源名称，status=idle）
   * 3. 写 external_sources.room_id = 新房间 id
   * 4. 启动 ffmpeg 拉流 → 拉流即置房间 active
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

    // 全局按地址去重（用户需求：同一条流被不同名称重复接入会让广场出现重复房间）：
    // 归一化后比对已有的 external_sources 与所有 redirect 房（含 tvbox 导入频道）。
    // 放在探活之前：重复源不必再打一次源站。
    const duplicate = await this.findDuplicateSource(resolvedUrl, sourceUrl);
    if (duplicate) throw new DuplicateExternalSourceError(duplicate.title);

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
      // 原始输入单存一份：平台源签名直链有效期短（B站约 40min），断流重拉/恢复轮询
      // 必须用原始输入重新解析拿新签名——对签名直链重解析只会透传过期地址
      originUrl: sourceUrl,
      consent: true,
      createdBy: userId,
    });
    // 标签绑定（可多选可不选）：external 源与对应 redirect 房各绑一份（两处过滤口径都要用）
    const tagIds = Array.isArray(input.tagIds) ? input.tagIds : [];
    for (const t of tagIds) await addContentTag("external", id, t);
    for (const t of tagIds) await addContentTag("tvbox_channel", roomId, t);

    this.startPull(source.id, resolvedUrl, roomId, normalized.platform, normalized.referer);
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
    let normalized: {
      sourceUrl: string;
      platform?: SourcePlatform;
      roomId?: string;
      referer?: string;
    } = { sourceUrl };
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
      updated = (await updateExternalSource(id, { sourceUrl: resolvedUrl, originUrl: sourceUrl })) ?? source;
      // 重新拉流：仅当原状态为 pulling（用户主动停止的不自动重启）
      if (source.status === "pulling") {
        this.startPull(id, resolvedUrl, source.roomId, normalized.platform, normalized.referer);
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

  /* ---------------- 一键遍历自动接入（多平台：虎牙/斗鱼/抖音/B站） ---------------- */

  /** 触发一键遍历：后台任务（不阻塞请求），立即返回 taskId，前端轮询 getAutoImportStatus */
  startAutoImport(
    platform: ImportPlatform,
    userId: string,
    opts: { pages?: number; concurrency?: number } = {},
  ): { taskId: string } {
    const taskId = genId("task_");
    const progress: AutoImportProgress = {
      taskId,
      platform,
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
    // 快照持久化：server 重启后前端仍能看到最近一次任务（问题：重开 tab 后进度消失）
    void this.persistLastImport(progress);
    void this.runAutoImport(taskId, platform, userId, opts);
    return { taskId };
  }

  /** 兼容旧调用方：B站一键遍历（= startAutoImport("bili", …)） */
  startAutoImportBili(
    userId: string,
    opts: { pages?: number; concurrency?: number } = {},
  ): { taskId: string } {
    return this.startAutoImport("bili", userId, opts);
  }

  /**
   * 抖音批量直链接入（降级）：逐个 normalizeSourceUrl → 建源建房（与 runAutoImport 同口径）。
   * 复用 AutoImportProgress 协议与每平台 Redis 快照（ext:autoimport:last:douyin）；
   * 走与遍历相同的并发信号量 + 总量熔断（经 runAutoImportRooms 共享实现）。
   */
  startDouyinBatchImport(userId: string, urls: string[]): { taskId: string } {
    const taskId = genId("task_");
    const progress: AutoImportProgress = {
      taskId,
      platform: "douyin",
      state: "running",
      scanned: 0,
      added: 0,
      skipped: 0,
      failed: 0,
      current: "",
      total: urls.length,
    };
    this.autoImportTasks.set(taskId, progress);
    if (this.autoImportTasks.size > 200) {
      const oldest = this.autoImportTasks.keys().next().value;
      if (oldest) this.autoImportTasks.delete(oldest);
    }
    void this.persistLastImport(progress);
    void this.runBatchImport(taskId, userId, urls);
    return { taskId };
  }

  /** 批量直链共享执行体：直链即候选（无需发现），走 runAutoImportRooms 同口径接入 */
  private async runBatchImport(
    taskId: string,
    userId: string,
    urls: string[],
  ): Promise<void> {
    const progress = this.autoImportTasks.get(taskId);
    if (!progress) return;
    const saveSnap = (): void => void this.persistLastImport(progress);
    try {
      const rooms = urls.map((url, i) => ({ roomId: `u${i}`, title: "", url }));
      await this.runAutoImportRooms(taskId, "douyin", userId, rooms, saveSnap, progress, IMPORT_PLATFORMS.douyin);
    } catch (e) {
      progress.state = "error";
      progress.error = e instanceof Error ? e.message : String(e);
      this.logger.error(`[auto-import:douyin] 批量任务 ${taskId} 异常: ${progress.error}`);
      saveSnap();
    }
  }

  /** 最近一次遍历任务快照写入 Redis（每平台独立 key，永久保留，重启可恢复展示） */
  private async persistLastImport(p: AutoImportProgress): Promise<void> {
    try {
      const { redis } = await import("../common/redis");
      const { Keys } = await import("@starlive/shared");
      const key = p.platform
        ? Keys.extAutoImportLast(p.platform)
        : Keys.biliAutoImportLast(); // 旧快照兜底
      await redis().set(key, JSON.stringify(p));
    } catch {
      /* Redis 不可用不影响主流程 */
    }
  }

  /** 最近一次遍历任务（内存终态优先，重启后回落 Redis 快照；可按平台过滤） */
  async getLastAutoImport(
    platform?: ImportPlatform,
  ): Promise<AutoImportProgress | null> {
    // 内存中该平台最新任务（Map 按插入序，从后往前找）
    const mem = platform
      ? [...this.autoImportTasks.values()].reverse().find((p) => p.platform === platform) ?? null
      : [...this.autoImportTasks.values()].at(-1) ?? null;
    if (mem) return mem;
    try {
      const { redis } = await import("../common/redis");
      const { Keys } = await import("@starlive/shared");
      const key = platform ? Keys.extAutoImportLast(platform) : Keys.biliAutoImportLast();
      const raw = await redis().get(key);
      return raw ? (JSON.parse(raw) as AutoImportProgress) : null;
    } catch {
      return null;
    }
  }

  /** 按 taskId 查任务（内存 miss 回落该平台 Redis 快照，重启后轮询旧 taskId 仍有效） */
  async getLastAutoImportById(taskId: string): Promise<AutoImportProgress | null> {
    if (!taskId) return null;
    // 1) 内存命中（全平台范围找）
    const mem = [...this.autoImportTasks.values()].find((p) => p.taskId === taskId);
    if (mem) return mem;
    // 2) Redis：逐平台快照找 taskId 匹配
    for (const platform of Object.keys(IMPORT_PLATFORMS) as ImportPlatform[]) {
      try {
        const { redis } = await import("../common/redis");
        const { Keys } = await import("@starlive/shared");
        const raw = await redis().get(Keys.extAutoImportLast(platform));
        if (!raw) continue;
        const snap = JSON.parse(raw) as AutoImportProgress;
        if (snap.taskId === taskId) return snap;
      } catch {
        /* 该平台读不到继续下一个 */
      }
    }
    // 3) 旧版 B站键兜底（历史快照无 platform 字段）
    try {
      const { redis } = await import("../common/redis");
      const { Keys } = await import("@starlive/shared");
      const raw = await redis().get(Keys.biliAutoImportLast());
      if (!raw) return null;
      const snap = JSON.parse(raw) as AutoImportProgress;
      return snap.taskId === taskId ? snap : null;
    } catch {
      return null;
    }
  }

  /**
   * 已接入外部源统计：总数 / 转推中 / 异常（供前端恢复展示「当前共有多少直播间」）。
   * 转推中按房间当前的状态算（在播 = 服务器正在转推）；源表上的 pulling 只是一开始拉起时写的，之后不跟着变
   */
  async getBiliImportStats(): Promise<{ total: number; pulling: number; error: number }> {
    const rows = await listAllExternalSources();
    const ids = rows.map((r) => r.roomId).filter(Boolean);
    const live = ids.length > 0 ? await listRooms({ status: "active", ids, limit: 500 }) : [];
    const liveIds = new Set(live.map((r) => r.id));
    return {
      total: rows.length,
      pulling: rows.filter((r) => liveIds.has(r.roomId)).length,
      error: rows.filter((r) => r.status === "error").length,
    };
  }

  /** 查询一键遍历进度（终态保留；未知 taskId 返回 null → 前端 404） */
  getAutoImportStatus(taskId: string): AutoImportProgress | null {
    return this.autoImportTasks.get(taskId) ?? null;
  }

  /** 平台 → 在线房间发现（抖音恒抛错：无公开列表接口，走批量直链降级） */
  private async discoverRooms(
    platform: ImportPlatform,
    opts: { pages?: number; concurrency?: number },
  ): Promise<Array<{ roomId: string; title: string; cover?: string; owner?: string }>> {
    switch (platform) {
      case "huya":
        return discoverHuyaRooms(opts);
      case "douyu":
        return discoverDouyuRooms(opts);
      case "douyin":
        // 抖音列表接口被风控（调研结论见 douyin-discovery.ts）：明确报错，前端展示批量直链降级 UI
        return discoverDouyinRooms(opts);
      case "bili":
        return discoverBiliRooms(opts);
    }
  }

  /** 后台执行体：发现 → 逐房间幂等接入（失败跳过不中断），写进度快照（多平台共用） */
  private async runAutoImport(
    taskId: string,
    platform: ImportPlatform,
    userId: string,
    opts: { pages?: number; concurrency?: number },
  ): Promise<void> {
    const meta = IMPORT_PLATFORMS[platform];
    const progress = this.autoImportTasks.get(taskId);
    if (!progress) return;
    // 进度变化写 Redis（每房间一次，量小无害；server 重启后仍可展示最近任务）
    const saveSnap = (): void => void this.persistLastImport(progress);
    try {
      // 1) 发现在线房间（各平台列表 API 内部已带重试+小并发）
      const rooms = await this.discoverRooms(platform, {
        pages: opts.pages ?? (platform === "bili" ? 10 : 1),
        concurrency: opts.concurrency ?? (platform === "bili" ? 3 : 2),
      });
      progress.total = rooms.length;
      await this.runAutoImportRooms(taskId, platform, userId, rooms, saveSnap, progress, meta);
    } catch (e) {
      progress.state = "error";
      progress.error = e instanceof Error ? e.message : String(e);
      this.logger.error(`[auto-import:${platform}] 任务 ${taskId} 异常: ${progress.error}`);
      saveSnap();
    }
  }

  /**
   * 逐房间幂等接入的共享执行体（遍历与抖音批量直链共用）：
   * 预载已接入源 → 平台标签 → 并发信号量 + 总量熔断（排队分批，候选不丢）→ 建源建房。
   */
  private async runAutoImportRooms(
    taskId: string,
    platform: ImportPlatform,
    userId: string,
    rooms: Array<{ roomId: string; title: string; cover?: string; owner?: string; url?: string }>,
    saveSnap: () => void,
    progress: AutoImportProgress,
    meta: { titlePrefix: string; tagName: string },
  ): Promise<void> {
    if (rooms.length === 0) {
      progress.current = "";
      progress.state = "done";
      saveSnap();
      return;
    }

    // 预载已接入源（幂等判定用）：源名（room 标题）+ sourceUrl 双重口径
    const rows = await listAllExternalSources();
    const existingTitles = new Set<string>();
    const existingUrls = new Set<string>();
    for (const s of rows) {
      existingUrls.add(s.sourceUrl);
      const room = await getRoom(s.roomId).catch(() => null);
      if (room?.title) existingTitles.add(room.title);
    }

    // 确保平台标签存在（虎牙/斗鱼/抖音/哔哩哔哩；全动态标签体系：不存在则新建）
    const platformTagId = await this.ensurePlatformTag(meta.tagName);

    // 逐房间处理（并发上限信号量 + 限流延时）
    // 关键：平台源走 libx264 转码（极耗 CPU），同时活跃转码进程数必须封顶，
    // 否则 8 核机器跑 20+ 路转码 → Load 200 → 转码进程被饿死/批量失败。
    // MAX_CONCURRENT_TRANSCODE = 同时最多接入(启动转码)的房间数，其余排队等待。
    // 性能自适应（不硬编码低性能）：env > config > CPU 自适应（0.5 核/路），见 import-platforms.ts。
    const MAX_CONCURRENT_TRANSCODE = effectiveImportConcurrency();
    // 总量熔断：每路转码常驻进程会累积（实测 8 核机 20 路 → Load 200+）。
    // 档位：env MAX_TOTAL_PULLS > 显式配置 > CPU 自适应，默认至少 50 路。
    // 这是**服务器资源上限**，与观众数无关：不会因为没人看就停推；
    // 达到上限后剩余候选进入等待队列分批拉完（不丢候选），而非按跳过丢弃。
    const MAX_TOTAL_PULLS = effectiveMaxTotalPulls();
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
      progress.current = room.title || `${meta.titlePrefix}-${room.roomId}`;
      saveSnap();
      try {
        // create() 的源地址入参：批量直链自带 url，遍历走各平台房间链接形态
        const sourceInput = room.url ?? this.discoverySourceInput(platform, room.roomId);
        // 幂等：源名（房间标题）或 sourceUrl 已含该房间号 → 跳过
        const idemRoomId = this.extractRoomIdForIdem(platform, sourceInput);
        if (
          (room.title && existingTitles.has(room.title)) ||
          (idemRoomId && this.urlContainsRoomId(existingUrls, idemRoomId))
        ) {
          progress.skipped++;
          saveSnap();
          continue;
        }
        // 总量熔断（排队版）：活跃拉流达到机器容量上限 → 挂起等待槽位释放，
        // 候选不丢（分批拉完）；任务仍 running，前端轮询能看到排队进度。
        while (this.procs.size >= MAX_TOTAL_PULLS) {
          await new Promise((r) => setTimeout(r, 2000));
        }
        await acquire();
        try {
          // 复用现有 create() 逻辑：resolve(按平台)→预检→建房→startPull
          const created = await this.create(userId, {
            name: room.title || `${meta.titlePrefix}-${idemRoomId || room.roomId}`,
            sourceUrl: sourceInput,
            consent: true,
            tagIds: platformTagId ? [platformTagId] : [],
          });
          progress.added++;
          if (room.title) existingTitles.add(room.title);
          existingUrls.add(created.sourceUrl);
        } finally {
          release();
        }
      } catch (e) {
        // 同一路流（归一化地址相同）已接入：按幂等跳过计数，不算失败
        if ((e as { duplicateSource?: boolean } | null)?.duplicateSource === true) {
          progress.skipped++;
        } else {
          progress.failed++;
          this.logger.warn(
            `[auto-import:${platform}] 房间接入失败 roomId=${room.roomId}: ${e instanceof Error ? e.message : String(e)}`,
          );
        }
      }
      saveSnap();
      // 限流：逐房间小随机延时（对列表/解析接口友好）
      await new Promise((r) => setTimeout(r, importRoomDelayMs()));
    }
    progress.current = "";
    progress.state = "done";
    saveSnap();
  }

  /** 从 sourceUrl 入参提取房间号（幂等口径用；解析不出返回 null → 只按标题幂等） */
  private extractRoomIdForIdem(platform: ImportPlatform, sourceInput: string): string | null {
    if (platform === "bili") return /^\d+$/.test(sourceInput) ? sourceInput : null;
    const m = /(\d+)\s*$/.exec(sourceInput);
    return m ? m[1] : null;
  }

  /** 发现器输出 → create() 的 sourceUrl 入参（各平台可被 normalizeSourceUrl 解析的形态） */
  private discoverySourceInput(platform: ImportPlatform, roomId: string): string {
    switch (platform) {
      case "huya":
        return `https://www.huya.com/${roomId}`;
      case "douyu":
        return `https://www.douyu.com/${roomId}`;
      case "douyin":
        return `https://live.douyin.com/${roomId}`;
      case "bili":
        return roomId; // 纯数字房间号，normalizeSourceUrl 会解析成 m3u8
    }
  }

  /** 确保平台标签存在（虎牙/斗鱼/抖音/哔哩哔哩）；失败返回 null（不阻断接入） */
  private async ensurePlatformTag(name: string): Promise<string | null> {
    try {
      const { getTagByName, createTag } = await import("../tags/tag-store");
      let tag = await getTagByName(name);
      if (!tag) {
        tag = await createTag(name).catch(() => null);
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

  /**
   * 启动 ffmpeg 拉流：外部源 -> 转 FLV 推回本机 MediaMTX 的 ext_<id> 路径；起流即置房间 live。
   * 转码策略按平台：B站/抖音带 B 帧必须转码（否则 MediaMTX HLS muxer 报 DTS 重排）；
   * 虎牙/斗鱼先试 -c copy，若 stderr 出现 DTS 重排报错 → 自动升级转码重拉。
   */
  private startPull(
    id: string,
    sourceUrl: string,
    roomId?: string,
    platform?: SourcePlatform,
    referer?: string,
  ): void {
    const target = `rtmp://127.0.0.1:1935/${svcName(id)}`;
    const existing = this.procs.get(id);
    const upgrade = existing?.upgradeTranscode === true;
    // B站/抖音必须转码；虎牙/斗鱼首次 -c copy，DTS 报错后升级
    const transcode = upgrade || needsTranscode(platform);
    const effReferer = referer || sourceUrl;
    const args = [
      "-loglevel",
      "warning",
      // 断流自保：源断/签名过期/CDN 抖动时快速退出（默认无超时会永久挂死 → 状态 pulling 但无流）
      "-rw_timeout",
      "15000000", // 15s 读写超时（微秒）
      // HLS 输入断线自动重连（签名内的分片地址有效期内网络抖动可自愈）
      "-reconnect",
      "1",
      "-reconnect_streamed",
      "1",
      "-reconnect_delay_max",
      "2",
      "-user_agent",
      "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Safari/537.36",
      "-referer",
      effReferer,
      "-i",
      sourceUrl,
    ];
    if (transcode) {
      // 转码档位（config.transcodeProfile）：low=ultrafast+720p / high=veryfast+1080p / copy=直拷
      // 服务器多核跑 high 画质帧率优先；本地跑 low 控 CPU。B站/抖音源必须转码（B 帧 DTS 重排）。
      const prof = config.transcodeProfile;
      const preset = prof === "high" ? "veryfast" : "ultrafast";
      const height = prof === "high" ? 1080 : prof === "low" ? 720 : config.transcodeHeight;
      const fps = prof === "high" ? 30 : prof === "low" ? 25 : config.transcodeFps;
      // 视频码率上限（导入源转推是源站出网的大头）：不加限制时 libx264 会把高动态画面
      // 压到 4~8 Mbps，多个频道同时在播就把源站上行打满，观众端表现为卡顿。
      // 默认 2.5 Mbps（720p/1080p 直播足够），可用 TRANSCODE_MAX_BITRATE 覆盖（单位 k，写 0 关闭限制）。
      const maxKbps = config.transcodeMaxBitrateKbps;
      if (prof === "copy") {
        // copy 档：仅直拷（适用无 B 帧源；B站/抖音等带 B 帧源禁用此档，否则 DTS 报错）
        args.push("-c", "copy", "-fps_mode", "cfr", "-f", "flv", target);
      } else {
        args.push(
          "-c:v",
          "libx264",
          "-preset",
          preset, // low=ultrafast（43% CPU） / high=veryfast（画质优）
          "-vf",
          `scale=-2:${height}`, // low=720p / high=1080p
          "-r",
          String(fps), // low=25fps / high=30fps（服务器可调更高）
          "-tune",
          "zerolatency",
          ...(maxKbps > 0
            ? ["-maxrate", `${maxKbps}k`, "-bufsize", `${maxKbps * 2}k`]
            : []),
          "-c:a",
          "aac",
          "-fps_mode",
          "cfr",
          "-f",
          "flv",
          target,
        );
      }
    } else {
      args.push("-c", "copy", "-fps_mode", "cfr", "-f", "flv", target);
    }
    const proc = spawn(config.ffmpegPath, args) as ChildProcessWithoutNullStreams;

    this.procs.set(id, { pid: proc.pid ?? 0, proc, platform, referer: effReferer });
    this.pullRetries.delete(id); // 成功启动即清零重试计数
    this.logger.log(
      `[${id}] ffmpeg 拉流启动 pid=${proc.pid} -> ${target} (${platform ?? "普通源"}, ${transcode ? "转码" : "直拷"})`,
    );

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
      void setExternalSourceStatus(id, "error").then(async () => {
        if (roomId) await setRoomStatus(roomId, "idle").catch(() => undefined);
        this.logger.warn(`[${id}] ffmpeg 退出 code=${code} tail=${stderrTail.slice(-300)}`);
        // DTS 重排升级：虎牙/斗鱼首次 -c copy 若报 DTS 错 → 标记升级并立即重拉（不占重试额度）
        if (!transcode && /unable to extract DTS|too many reordered frames/i.test(stderrTail)) {
          this.logger.warn(`[${id}] 检测到 DTS 重排（${platform ?? "源"} 带 B 帧），升级为转码重拉`);
          this.procs.set(id, {
            pid: 0,
            proc: proc as ChildProcessWithoutNullStreams,
            platform,
            referer: effReferer,
            upgradeTranscode: true,
          });
          setTimeout(() => {
            void (async () => {
              const cur = await getExternalSource(id).catch(() => null);
              if (!cur || cur.status !== "error") return;
              this.startPull(id, cur.sourceUrl, roomId, platform, referer);
            })();
          }, 1000);
          return;
        }
        // 自动重拉：B站 m3u8 签名约 1h 过期 / CDN 偶发断流，重 resolve 新签名即可恢复；
        // 指数退避（30s/90s）最多 2 次，仍失败则停留 error（下轮遍历/手动可再拉起）。
        const retries = this.pullRetries.get(id) ?? 0;
        if (retries >= 2) {
          this.pullRetries.delete(id);
          return;
        }
        this.pullRetries.set(id, retries + 1);
        const delay = retries === 0 ? 30_000 : 90_000;
        this.logger.log(`[${id}] ${delay / 1000}s 后自动重拉（第 ${retries + 1}/2 次）`);
        setTimeout(() => {
          void (async () => {
            const cur = await getExternalSource(id).catch(() => null);
            if (!cur || cur.status !== "error") return; // 期间被删/手动处理 → 放弃
            let url = cur.sourceUrl;
            // 平台源重解析拿新签名（旧签名可能已过期）：必须用 originUrl（管理员原始输入）——
            // 对签名直链本身重解析会被 resolver 透传，拿不到新签名。
            // 解析失败（主播下播/风控）→ 直接放弃重拉（停留 error），等恢复轮询/手动处理。
            try {
              const { normalizeSourceUrl } = await import("./stream-resolver");
              const n = await normalizeSourceUrl(cur.originUrl || cur.sourceUrl);
              url = n.sourceUrl;
              if (url !== cur.sourceUrl) await updateExternalSource(id, { sourceUrl: url });
            } catch (e) {
              // 签名直链重解析失败 = 主播大概率下播/风控，重试无意义，停留 error 等下轮遍历
              this.logger.warn(
                `[${id}] 重拉前重解析失败（${e instanceof Error ? e.message : String(e)}），取消本次重拉`,
              );
              return;
            }
            const still = await getExternalSource(id).catch(() => null);
            if (!still || still.status !== "error") return;
            this.startPull(id, url, roomId, platform, referer);
          })();
        }, delay);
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
    const { isAdminUser } = await import("../common/admin");
    if (!(await isAdminUser(actorId))) {
      throw new BizException(ErrorCode.FORBIDDEN, "只有创建者或管理员可以操作", 403);
    }
  }
}
