import { Injectable, Logger, OnModuleInit } from "@nestjs/common";
import { spawn, type ChildProcessWithoutNullStreams } from "child_process";
import { ErrorCode } from "@starlive/shared";
import { genId } from "../common/audit";
import { BizException } from "../common/errors";
import { config } from "../config/config";
import {
  createRedirectRoom,
  getRoom,
  setRoomStatus,
} from "../common/room-store";
import {
  createExternalSource,
  getExternalSource,
  listAllExternalSources,
  listExternalSources,
  resetPullingToStopped,
  setExternalSourceStatus,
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
    input: { name: string; sourceUrl: string; consent?: boolean },
  ): Promise<ExternalSource & { playbackUrl: string; whepUrl?: string }> {
    if (input.consent !== true) {
      throw new BizException(ErrorCode.FORBIDDEN, "必须勾选「本人自愿上传自己的直播源」");
    }
    const name = (input.name ?? "").trim();
    if (!name || name.length > 120) {
      throw new BizException(ErrorCode.INVALID_AMOUNT, "请填写源名称（≤120 字）");
    }
    const sourceUrl = (input.sourceUrl ?? "").trim();
    // 其他平台直播源通常是 http(s) 的 HLS/FLV，也可能是 rtmp(s) 拉流地址
    if (!/^(https?|rtmps?):\/\//i.test(sourceUrl)) {
      throw new BizException(ErrorCode.INVALID_AMOUNT, "源地址必须以 http(s):// 或 rtmp(s):// 开头");
    }
    if (sourceUrl.length > 512) {
      throw new BizException(ErrorCode.INVALID_AMOUNT, "源地址过长");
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
      sourceUrl,
      consent: true,
      createdBy: userId,
    });

    this.startPull(source.id, sourceUrl, roomId);
    return { ...source, playbackUrl: this.playbackUrl(id), whepUrl: this.whepUrl(id) };
  }

  /** 全量源列表（admin 内容源管理页）：附对应房间标题与状态 */
  async listAll(): Promise<
    Array<ExternalSource & { playbackUrl: string; whepUrl?: string; roomTitle?: string; roomStatus?: string }>
  > {
    const rows = await listAllExternalSources();
    return Promise.all(
      rows.map(async (s) => {
        const room = await getRoom(s.roomId).catch(() => null);
        return {
          ...s,
          playbackUrl: this.playbackUrl(s.id),
          whepUrl: this.whepUrl(s.id),
          roomTitle: room?.title,
          roomStatus: room?.status,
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

  /** 启动 ffmpeg 拉流：外部源 -> 转 FLV 推回本机 MediaMTX 的 ext_<id> 路径；起流即置房间 live */
  private startPull(id: string, sourceUrl: string, roomId?: string): void {
    const target = `rtmp://127.0.0.1:1935/${svcName(id)}`;
    // 伪装浏览器头：部分源（尤其 m3u8）校验 Referer/UA，缺失直接 403
    const proc = spawn(config.ffmpegPath, [
      "-loglevel",
      "warning",
      "-user_agent",
      "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Safari/537.36",
      "-referer",
      sourceUrl,
      "-i",
      sourceUrl,
      "-c",
      "copy",
      "-f",
      "flv",
      target,
    ]) as ChildProcessWithoutNullStreams;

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
      // had===false 说明 job 已被 stop() 主动从 procs 移除并设 stopped，不再覆盖
      const had = this.procs.delete(id);
      if (!had) return;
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
