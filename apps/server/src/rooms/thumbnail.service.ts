import { Injectable, Logger, OnModuleDestroy } from "@nestjs/common";
import { spawn } from "child_process";
import { createHash } from "crypto";
import { mkdirSync, promises as fs } from "fs";
import path from "path";
import { cached } from "../common/cache";
import { q1 } from "../common/mysql";
import { getRoom } from "../common/room-store";
import { config } from "../config/config";
import { isRestreamRoom } from "./on-demand-pull.service";

const TIMEOUT_MS = 10_000;
/** 现截一张最多让请求等这么久：超了先回 404（前端显示占位图），下一次轮询就能拿到 */
const WAIT_MS = 4000;
/** 同一时间最多截这么多张（每张是一个 ffmpeg 进程） */
const MAX_CONCURRENT = 4;
/**
 * 一场直播的封面在这几个时间点各截一次（毫秒，从本场开始算）：
 * 开播 5 秒先出一张能用的，40 秒再换一张更稳的，之后整场都不变；下播后重新开播才重新截。
 */
const CAPTURE_AT_MS = [5_000, 40_000];

/** 封面目录：没单独配就放录像目录下的 thumbnails/（跟录像数据卷走） */
export function thumbnailDir(): string {
  return path.resolve(config.thumbnailDir || path.join(config.recordingDir, "thumbnails"));
}

/** 房间对应的封面文件。房间 id 直接当文件名不安全（可能带路径字符），取哈希。 */
export function thumbnailFileFor(roomId: string): string {
  const safe = roomId.replace(/[^A-Za-z0-9_-]/g, "_").slice(0, 40);
  return path.join(thumbnailDir(), `${safe}_${createHash("sha1").update(roomId).digest("hex").slice(0, 12)}.jpg`);
}

/**
 * 直播封面：一场直播只截一两张，截好存成图片文件反复用。
 *
 * 截图来源是服务器自己的流（MediaMTX 的 HLS，本机读取）：导入频道的转推常驻，
 * 不用再去源站拉；主播开播的房间本来就在服务器上。
 * 「这一场」从什么时候开始 = rooms.last_ok_at（房间变成在播的时刻）；
 * 文件的修改时间不早于它就是这一场的封面，直接给，不起 ffmpeg。
 */
@Injectable()
export class ThumbnailService implements OnModuleDestroy {
  private readonly logger = new Logger(ThumbnailService.name);
  /** roomId → 正在截的那一茬（同一房间高频访问只起一个 ffmpeg） */
  private pending = new Map<string, Promise<Buffer | null>>();
  /** roomId → 这一场后面还要补截的那一次 */
  private timers = new Map<string, NodeJS.Timeout>();
  private concurrent = 0;
  private queue: Array<() => void> = [];
  /** 没截出来的日志别刷屏：每间房 5 分钟记一条 */
  private lastFailLog = new Map<string, number>();

  onModuleDestroy(): void {
    for (const t of this.timers.values()) clearTimeout(t);
    this.timers.clear();
  }

  /** 本场开始的时间（房间变成在播的时刻）；查不到 / 老数据没有这个字段 → 0 */
  private sessionStartAt(roomId: string): Promise<number> {
    return cached(`thumb:session:${roomId}`, 10_000, async () => {
      const row = await q1<{ last_ok_at: number | string | null }>(
        "SELECT last_ok_at FROM rooms WHERE id = ? LIMIT 1",
        [roomId],
      ).catch(() => null);
      return Number(row?.last_ok_at ?? 0) || 0;
    });
  }

  /** 这一场已有的封面文件；没有（还没截 / 是上一场留下的）返回 null */
  private async existingFile(roomId: string, since: number): Promise<string | null> {
    const file = thumbnailFileFor(roomId);
    try {
      // 留 3 秒余量：巡检是先记「这一场开始」再写房间状态，两者差几毫秒到几百毫秒
      const st = await fs.stat(file);
      return st.size > 0 && st.mtimeMs >= since - 3000 ? file : null;
    } catch {
      return null;
    }
  }

  /**
   * 房间现在能不能截、这一场从什么时候算、截哪一路流；没在播 / 不归这里截返回 null。
   * 导入频道截服务器转推出来的流；主播的房间截他自己的流。都是 MediaMTX 上的 HLS，本机读取。
   * 结果缓存 3 秒：广场一页几十张封面同时来查，不用每张都读一次库。
   */
  private liveInfo(roomId: string): Promise<{ since: number; src: string | null } | null> {
    return cached(`thumb:live:${roomId}`, 3000, async () => {
      const room = await getRoom(roomId);
      // Mux 房间由前端直连 image.mux.com，本接口仅服务自建流
      if (!room || room.provider === "mux" || room.status !== "active") return null;
      const base = config.hlsProxyTarget.replace(/\/+$/, "");
      let src: string | null = null;
      if (isRestreamRoom(room)) {
        src = `${base}/od_${roomId}/index.m3u8`;
      } else if (room.roomType === "redirect" && room.playbackUrl?.startsWith("/hls/")) {
        // 后台「外部直播源」建的房间：播放地址是平台自己的 /hls/ext_…，去掉 /hls 前缀就是流服务器上的路径
        src = `${base}${room.playbackUrl.slice(4)}`;
      } else {
        const key = room.streamKey ?? room.playbackId;
        if (key) src = `${base}/${key}/index.m3u8`;
      }
      return { since: await this.sessionStartAt(roomId), src };
    });
  }

  /**
   * 取封面文件路径（给接口 sendFile 用）。这一场已经有了直接返回；
   * 没有就现截一张，最多等 waitMs；截不出来返回 null（接口回 404，前端显示占位图）。
   */
  async resolve(roomId: string, waitMs = 0): Promise<string | null> {
    const info = await this.liveInfo(roomId);
    if (!info) return null;
    const { since } = info;
    const hit = await this.existingFile(roomId, since);
    if (hit) return hit;
    const job = this.captureNow(roomId, since);
    if (waitMs <= 0) return null;
    const ok = await Promise.race([
      job.then((buf) => buf !== null),
      new Promise<null>((resolve) => setTimeout(() => resolve(null), waitMs)),
    ]);
    return ok ? this.existingFile(roomId, since) : null;
  }

  /** 巡检确认频道出画面了 / 主播开播了：把这一场的封面排上（先 5 秒后一张，40 秒后再一张） */
  onLive(roomId: string, since = Date.now()): void {
    this.scheduleNext(roomId, since);
  }

  /** 下播：后面补截的那一次不用了 */
  onOffline(roomId: string): void {
    const t = this.timers.get(roomId);
    if (t) clearTimeout(t);
    this.timers.delete(roomId);
  }

  private scheduleNext(roomId: string, since: number): void {
    const next = CAPTURE_AT_MS.find((ms) => since + ms > Date.now() + 500);
    if (next === undefined) return;
    const prev = this.timers.get(roomId);
    if (prev) clearTimeout(prev);
    const timer = setTimeout(() => {
      this.timers.delete(roomId);
      void this.captureNow(roomId, since).catch(() => null);
    }, since + next - Date.now());
    timer.unref?.();
    this.timers.set(roomId, timer);
  }

  /** 现截一张存成文件；同一房间同时只截一次（别人也在等这张的话共用同一个进程） */
  private captureNow(roomId: string, since: number): Promise<Buffer | null> {
    let job = this.pending.get(roomId);
    if (!job) {
      job = this.run(roomId, since).finally(() => this.pending.delete(roomId));
      this.pending.set(roomId, job);
    }
    return job;
  }

  private async run(roomId: string, since: number): Promise<Buffer | null> {
    const info = await this.liveInfo(roomId).catch(() => null);
    if (!info?.src) return null; // 已经下播 / 说不出截哪一路
    try {
      const buf = await this.grab(info.src);
      await fs.mkdir(thumbnailDir(), { recursive: true });
      // 先写临时文件再改名：接口可能正在读旧封面，不能让它读到写了一半的
      const file = thumbnailFileFor(roomId);
      await fs.writeFile(`${file}.tmp`, buf);
      await fs.rename(`${file}.tmp`, file);
      this.lastFailLog.delete(roomId);
      this.scheduleNext(roomId, since);
      return buf;
    } catch (e) {
      const now = Date.now();
      if (now - (this.lastFailLog.get(roomId) ?? 0) > 5 * 60_000) {
        this.lastFailLog.set(roomId, now);
        this.logger.warn(`[${roomId}] 封面没截出来: ${e instanceof Error ? e.message : String(e)}`);
      }
      return null;
    }
  }

  /** 从服务器自己的 HLS 流里抓一帧 JPEG（并发上限 MAX_CONCURRENT，多的排队） */
  private grab(src: string): Promise<Buffer> {
    return new Promise<Buffer>((resolve, reject) => {
      const startGrab = () => {
        this.concurrent += 1;
        let done = false;
        const finish = (err: Error | null, buf?: Buffer) => {
          if (done) return;
          done = true;
          this.concurrent -= 1;
          this.queue.shift()?.();
          if (err) reject(err);
          else resolve(buf!);
        };
        const ff = spawn(
          config.ffmpegPath,
          [
            "-hide_banner",
            "-loglevel", "error",
            // 源还没出分片 / 流断了：8 秒读不到数据就退出，别挂到超时
            "-rw_timeout", "8000000",
            "-i", src,
            "-frames:v", "1",
            "-vf", "scale=640:-2",
            "-q:v", "5",
            "-f", "mjpeg",
            "pipe:1",
          ],
          { stdio: ["ignore", "pipe", "ignore"] },
        );
        const chunks: Buffer[] = [];
        const timer = setTimeout(() => ff.kill("SIGKILL"), TIMEOUT_MS);
        ff.stdout.on("data", (c: Buffer) => chunks.push(c));
        ff.on("error", (e) => {
          clearTimeout(timer);
          finish(e);
        });
        ff.on("close", (code) => {
          clearTimeout(timer);
          const buf = Buffer.concat(chunks);
          if (code === 0 && buf.length > 0) finish(null, buf);
          else finish(new Error(`ffmpeg exited ${code}`));
        });
      };
      if (this.concurrent < MAX_CONCURRENT) startGrab();
      else this.queue.push(startGrab);
    });
  }
}
