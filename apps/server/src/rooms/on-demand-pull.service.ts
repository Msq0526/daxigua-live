/**
 * 按需转推（on-demand pull）：观众打开「直链透传」频道房（redirect 房，源为
 * flv/m3u8 直链）时，服务端即时起一个 ffmpeg 把源流转推进 MediaMTX，
 * 观众改为播放平台自己的 HLS 输出（/hls/od_<roomId>/index.m3u8）。
 *
 * 为什么要转推：
 * 1) 协议统一——App 端播放器（expo-video）只支持 HLS，flv 直链在 App 上无法播放；
 * 2) 签名/时效——聚合站直链带短时效签名，直链透传过期即黑屏；转推在启动时
 *    使用当下签名，流固化到 MediaMTX 后观众侧与签名无关；
 * 3) CORS/跨域——服务端拉流不受浏览器跨域限制。
 *
 * 生命周期：观众打开房间 → ensurePull（有进程复用，无则 spawn）；
 * 清理由 sweep 定时器负责：MediaMTX 上该路径 readersCount==0 持续超过
 * OD_IDLE_KILL_MINUTES（默认 5 分钟）即 kill 进程，不占常驻资源。
 *
 * 路径命名 od_<roomId>，鉴权钩子（stream.controller hook）对 od_ 前缀放行
 * （校验 roomId 对应 redirect 房存在）。
 */
import { Injectable, Logger, type OnModuleDestroy } from "@nestjs/common";
import { spawn, type ChildProcessByStdio } from "child_process";
import type { Readable } from "stream";
import { ErrorCode } from "@starlive/shared";
import { BizException } from "../common/errors";
import { getRoom } from "../common/room-store";
import { config } from "../config/config";

const UA =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Safari/537.36";

/** stdout 忽略（flv 无尽输出防内存积压），stderr 保留供 DTS 检测 */
type PullProc = ChildProcessByStdio<null, null, Readable>;

@Injectable()
export class OnDemandPullService implements OnModuleDestroy {
  private readonly logger = new Logger(OnDemandPullService.name);
  /** roomId → 转推进程 */
  private readonly procs = new Map<string, { proc: PullProc; startedAt: number; transcode: boolean }>();
  /** roomId → 最后一次观众触发时间（ensurePull 刷新） */
  private readonly lastActive = new Map<string, number>();
  /** roomId → 是否已自动升级转码（直拷 DTS 报错后升级一次，防循环升级） */
  private readonly upgraded = new Set<string>();
  private sweepTimer: NodeJS.Timeout | null = null;
  private readonly maxPulls = Number(process.env.OD_MAX_PULLS ?? config.maxTotalPulls ?? 8);
  private readonly idleKillMs = Number(process.env.OD_IDLE_KILL_MINUTES ?? 5) * 60_000;

  onModuleDestroy(): void {
    if (this.sweepTimer) clearInterval(this.sweepTimer);
    for (const [id, v] of this.procs) {
      try {
        v.proc.kill("SIGKILL");
      } catch {
        /* 忽略 */
      }
    }
    this.procs.clear();
    this.lastActive.clear();
  }

  /** 观众打开直链频道房：确保转推在跑，返回平台 HLS 播放地址 */
  async ensurePull(roomId: string): Promise<{ playUrl: string; reused: boolean }> {
    const room = await getRoom(roomId);
    if (!room || room.roomType !== "redirect" || !room.playbackUrl) {
      throw new BizException(ErrorCode.NOT_FOUND, "频道不存在或无可用播放源", 404);
    }
    this.lastActive.set(roomId, Date.now());

    const playUrl = `/hls/od_${roomId}/index.m3u8`;
    if (this.procs.has(roomId)) return { playUrl, reused: true };

    if (this.procs.size >= this.maxPulls) {
      throw new BizException(ErrorCode.RATE_LIMITED, "当前转推路数已满，请稍后再试", 429);
    }

    const src = /^https?:\/\//i.test(room.playbackUrl)
      ? room.playbackUrl
      : `${(config.appBaseUrl ?? "http://127.0.0.1:3000").replace(/\/+$/, "")}${room.playbackUrl}`;
    const target = `rtmp://127.0.0.1:1935/od_${roomId}`;
    const transcode = this.upgraded.has(roomId);

    const proc = this.spawnPull(src, target, transcode);
    this.procs.set(roomId, { proc, startedAt: Date.now(), transcode });
    logProc(this.logger, roomId, proc.pid, src, transcode);

    // stderr：DTS 错误（B帧流直拷必报）→ kill 并标记升级转码，观众重试时用转码拉起
    proc.stderr.on("data", (c: Buffer) => {
      const errText = String(c);
      if (errText.trim()) this.logger.warn(`[od:${roomId}] ffmpeg: ${errText.slice(0, 300)}`);
      if (!transcode && /Non-monotonous DTS|Invalid DTS/i.test(errText)) {
        if (!this.upgraded.has(roomId)) {
          this.upgraded.add(roomId);
          this.logger.warn(`[od:${roomId}] 直拷 DTS 报错，标记升级转码后由本次/下次观众触发重拉`);
          this.stopPull(roomId);
        }
      }
    });

    // 退出：源断流/签名过期/被 sweep 清理 → 登记移除（观众下次打开会重新 ensurePull）
    proc.on("close", (code) => {
      if (this.procs.get(roomId)?.proc === proc) {
        this.procs.delete(roomId);
        this.logger.log(`[od:${roomId}] 转推进程退出 code=${code}`);
      }
    });
    proc.on("error", (e) => {
      this.logger.warn(`[od:${roomId}] ffmpeg 错误: ${e.message}`);
      if (this.procs.get(roomId)?.proc === proc) this.procs.delete(roomId);
    });

    this.startSweep();
    return { playUrl, reused: false };
  }

  /** 手动停止某个房间的转推（可选运维） */
  stopPull(roomId: string): void {
    const v = this.procs.get(roomId);
    if (!v) return;
    this.procs.delete(roomId);
    try {
      v.proc.kill("SIGKILL");
    } catch {
      /* 忽略 */
    }
    this.logger.log(`[od:${roomId}] 转推已停止`);
  }

  /** spawn ffmpeg：直拷优先（参数与 external 管道一致），升级转码时用 libx264 */
  private spawnPull(src: string, target: string, transcode: boolean): PullProc {
    const base = [
      "-hide_banner",
      "-loglevel",
      "warning",
      "-rw_timeout",
      "15000000", // 15s 读写超时（微秒）：源断/签名过期快速退出
      "-reconnect",
      "1",
      "-reconnect_streamed",
      "1",
      "-reconnect_delay_max",
      "2",
      "-user_agent",
      UA,
      "-referer",
      src,
      "-i",
      src,
    ];
    const out = ["-c:v", "copy", "-c:a", "copy", "-f", "flv", target];
    const transcodeOut = [
      "-c:v",
      "libx264",
      "-preset",
      "veryfast",
      "-b:v",
      "2000k",
      "-maxrate",
      "2500k",
      "-bufsize",
      "5000k",
      "-c:a",
      "copy",
      "-f",
      "flv",
      target,
    ];
    return spawn(config.ffmpegPath, [...base, ...(transcode ? transcodeOut : out)], {
      stdio: ["ignore", "ignore", "pipe"],
      // ⚠️ 清掉代理环境变量（.env 的 HTTP_PROXY 被 dotenv 灌入 process.env 并被
      // spawn 继承）——ffmpeg 的 http 协议会读 http_proxy 走代理：代理软件没运行时
      // flv 源拉流直接失败（实测 Connection to 127.0.0.1:7897 failed）。
      // 聚合站/源站的 CDN 直连可达，转推不走代理。
      env: Object.fromEntries(
        Object.entries(process.env).filter(
          ([k]) => !/^(http_proxy|https_proxy|HTTP_PROXY|HTTPS_PROXY|all_proxy|ALL_PROXY)$/i.test(k),
        ),
      ),
    });
  }

  /** sweep：无人观看的转推自动回收（MediaMTX readers==0 持续超时限 → kill） */
  private startSweep(): void {
    if (this.sweepTimer) return;
    this.sweepTimer = setInterval(() => void this.sweep(), 60_000);
    this.sweepTimer.unref?.();
  }

  private async sweep(): Promise<void> {
    if (this.procs.size === 0) return;
    let readers: Map<string, number> | null = null;
    try {
      const api = (config.mediamtxApi ?? "").replace(/\/+$/, "");
      if (api) {
        const resp = await fetch(`${api}/v3/paths/list`, { signal: AbortSignal.timeout(4000) });
        const body = (await resp.json()) as { items?: { name: string; readersCount?: number }[] };
        readers = new Map((body.items ?? []).map((it) => [it.name, it.readersCount ?? 0]));
      }
    } catch {
      /* MediaMTX 不可达时跳过本轮 readers 判定，仅按时间兜底 */
    }
    const now = Date.now();
    for (const [roomId, v] of [...this.procs]) {
      const rc = readers?.get(`od_${roomId}`);
      const idleFor = now - Math.max(this.lastActive.get(roomId) ?? v.startedAt, v.startedAt);
      // 有观众 → 刷新活跃；无观众且(运行超过 idle 时限 或 观众 30 分钟未活动) → 回收
      const hasReader = readers === null ? true : (rc ?? 0) > 0;
      if (hasReader) {
        this.lastActive.set(roomId, now);
        continue;
      }
      if (idleFor >= this.idleKillMs || now - v.startedAt > 30 * 60_000) {
        this.logger.log(`[od:${roomId}] 无观众超过 ${Math.round(idleFor / 60_000)} 分钟，回收转推`);
        this.stopPull(roomId);
      }
    }
  }
}

function logProc(
  logger: Logger,
  roomId: string,
  pid: number | undefined,
  src: string,
  transcode: boolean,
): void {
  logger.log(
    `[od:${roomId}] 按需转推启动 pid=${pid ?? "?"} ← ${src.slice(0, 60)}… (${transcode ? "转码" : "直拷"})`,
  );
}
