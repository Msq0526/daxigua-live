import { Injectable, Logger, OnModuleInit } from "@nestjs/common";
import { spawn, type ChildProcessWithoutNullStreams } from "child_process";
import { ErrorCode } from "@starlive/shared";
import { genId } from "../common/audit";
import { BizException } from "../common/errors";
import { config } from "../config/config";
import {
  createExternalSource,
  getExternalSource,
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

@Injectable()
export class ExternalService implements OnModuleInit {
  private readonly logger = new Logger(ExternalService.name);
  /** sourceId -> ffmpeg 进程（重启即丢，onModuleInit 里把 DB 的 pulling 复位） */
  private readonly procs = new Map<string, PullJob>();

  async onModuleInit(): Promise<void> {
    await resetPullingToStopped();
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

  async create(
    userId: string,
    input: { roomId: string; sourceUrl: string; consent?: boolean },
  ): Promise<ExternalSource & { playbackUrl: string; whepUrl?: string }> {
    if (input.consent !== true) {
      throw new BizException(ErrorCode.FORBIDDEN, "必须勾选「本人自愿上传自己的直播源」");
    }
    const sourceUrl = (input.sourceUrl ?? "").trim();
    // 其他平台直播源通常是 http(s) 的 HLS/FLV，也可能是 rtmp(s) 拉流地址
    if (!/^(https?|rtmps?):\/\//i.test(sourceUrl)) {
      throw new BizException(ErrorCode.INVALID_AMOUNT, "源地址必须以 http(s):// 或 rtmp(s):// 开头");
    }
    if (sourceUrl.length > 512) {
      throw new BizException(ErrorCode.INVALID_AMOUNT, "源地址过长");
    }

    const room = await this.requireOwnedRoom(input.roomId, userId);

    const id = genId("src_");
    const source = await createExternalSource({
      id,
      roomId: room.id,
      sourceUrl,
      consent: true,
      createdBy: userId,
    });

    this.startPull(source.id, sourceUrl);
    return { ...source, playbackUrl: this.playbackUrl(id), whepUrl: this.whepUrl(id) };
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

  async stop(id: string, actorId: string): Promise<ExternalSource> {
    const source = await getExternalSource(id);
    if (!source) throw new BizException(ErrorCode.NOT_FOUND, "源不存在");
    const room = await this.requireOwnedRoom(source.roomId, actorId);
    void room;

    this.killProc(id);
    await setExternalSourceStatus(id, "stopped");
    return { ...source, status: "stopped" };
  }

  /** 启动 ffmpeg 拉流：外部源 -> 转 FLV 推回本机 MediaMTX 的 ext_<id> 路径 */
  private startPull(id: string, sourceUrl: string): void {
    const target = `rtmp://127.0.0.1:1935/${svcName(id)}`;
    const proc = spawn(config.ffmpegPath, [
      "-loglevel",
      "warning",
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
      void setExternalSourceStatus(id, "error");
    });
    proc.on("close", (code) => {
      // had===false 说明 job 已被 stop() 主动从 procs 移除并设 stopped，不再覆盖
      const had = this.procs.delete(id);
      if (!had) return;
      void setExternalSourceStatus(id, "error").then(() => {
        this.logger.warn(
          `[${id}] ffmpeg 退出 code=${code} tail=${stderrTail.slice(-300)}`,
        );
      });
    });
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

  private async requireOwnedRoom(roomId: string, userId: string) {
    const rows = await qRoom(roomId);
    if (!rows) throw new BizException(ErrorCode.NOT_FOUND, "房间不存在");
    if (!(await this.isOwnerOrAdmin(rows.ownerId, userId))) {
      throw new BizException(ErrorCode.FORBIDDEN, "只有房主可以操作");
    }
    return rows;
  }

  private async isOwnerOrAdmin(ownerId: string, actorId: string): Promise<boolean> {
    if (ownerId === actorId) return true;
    const { resolveAdmin } = await import("../common/admin");
    const admin = await resolveAdmin(actorId).catch(() => null);
    return Boolean(admin);
  }
}

async function qRoom(roomId: string): Promise<{ id: string; ownerId: string } | null> {
  const { q1 } = await import("../common/mysql");
  const row = await q1<{ id: string; owner_id: string }>(
    `SELECT id, owner_id FROM rooms WHERE id = ?`,
    [roomId],
  );
  return row ? { id: row.id, ownerId: row.owner_id } : null;
}
