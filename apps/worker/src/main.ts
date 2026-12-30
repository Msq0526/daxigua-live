import "dotenv/config";
import { Redis } from "ioredis";
import { execFile } from "child_process";
import { randomBytes } from "crypto";
import { existsSync, mkdirSync, rmSync, statSync } from "fs";
import * as path from "path";
import { promisify } from "util";

const execFileAsync = promisify(execFile);

const QUEUES = ["queue:recording", "queue:transcode"] as const;
const FFMPEG_PATH = process.env.FFMPEG_PATH ?? "ffmpeg";
const FFPROBE_PATH = process.env.FFPROBE_PATH ?? "ffprobe";
const RECORDING_DIR = process.env.RECORDING_DIR ?? "./recordings";
const PV_DIR = path.join(RECORDING_DIR, "private-calls");
// 流服务器（MediaMTX）的录制源地址。默认走 RTSP：MediaMTX 的 RTMP 输出会丢弃 WebRTC 推流里的 Opus 音轨，
// 只有 RTSP 能同时拿到 H.264 视频 + Opus 音频（私密通话 / 普通直播都要求有声音）。
const RTMP_BASE_URL = (process.env.RTMP_BASE_URL ?? "rtmp://127.0.0.1:1935").replace(/\/+$/, "");
const RTSP_BASE_URL = (process.env.RTSP_BASE_URL ?? "rtsp://127.0.0.1:8554").replace(/\/+$/, "");
// 仍可显式切回 RTMP：RECORDING_SOURCE=rtmp（老环境 RTSP 没开时备用）
const SOURCE_BASE_URL = (process.env.RECORDING_SOURCE ?? "rtsp").toLowerCase() === "rtmp" ? RTMP_BASE_URL : RTSP_BASE_URL;
// 录播开始前等流上线：最多等这么多次、每次间隔这么久（合计约 30 秒）
const RECORDING_WAIT_STREAM_ATTEMPTS = 15;
const RECORDING_WAIT_STREAM_INTERVAL_MS = 2000;
// 失败时文件已经超过这个大小，说明已经录到内容了（不是「流还没上线」）
const RECORDING_MIN_BYTES = 32 * 1024;
// 同时录制的路数上限（普通直播 + 私密通话双方）。私密通话两侧必须同时录，不能串行。
const MAX_ACTIVE_RECORDINGS = Math.max(1, Number(process.env.WORKER_MAX_RECORDINGS ?? 8) || 8);

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

// 录播文件目录：不存在就建（容器 / 新机器上首次启动时目录还没人创建过）
mkdirSync(RECORDING_DIR, { recursive: true });
mkdirSync(PV_DIR, { recursive: true });

const redis = new Redis(process.env.REDIS_URL ?? "redis://localhost:6379", {
  maxRetriesPerRequest: 3,
});

interface Job {
  type: "recording" | "pv_recording" | "transcode";
  roomId: string;
  streamKey: string;
  outputPath?: string;
  /** 普通录播：房间标题 / 房主 */
  title?: string;
  ownerId?: string;
  /** 私密通话录播：通话 ID、所属端、发起者 / 主播 */
  callId?: string;
  side?: "caller" | "owner";
  userId?: string;
  userName?: string;
  roomTitle?: string;
  ownerName?: string;
  /** 录制最长时长（秒），防止通话结束后推流端还挂着导致无限录 */
  maxSeconds?: number;
}

function parseJob(raw: string): Job | null {
  try {
    return JSON.parse(raw) as Job;
  } catch {
    return null;
  }
}

function safeName(value: string): string {
  return (value || "x").replace(/[^A-Za-z0-9_.-]/g, "_").slice(0, 80) || "x";
}

async function probeDuration(file: string): Promise<number> {
  try {
    const { stdout } = await execFileAsync(
      FFPROBE_PATH,
      ["-v", "error", "-show_entries", "format=duration", "-of", "default=nw=1:nk=1", file],
      { maxBuffer: 1024 * 1024 },
    );
    const seconds = Number(String(stdout).trim());
    return Number.isFinite(seconds) && seconds > 0 ? Math.round(seconds) : 0;
  } catch {
    return 0;
  }
}

/** 写入录播元数据（管理后台 + 房主录播页都从这些 Redis key 读取） */
async function saveRecordingMeta(
  job: Job,
  file: string,
  startedAt: number,
  endedAt: number,
  durationSec: number,
): Promise<void> {
  const isPv = job.type === "pv_recording";
  const id = `${isPv ? "pvr" : "rec"}_${Date.now().toString(36)}_${randomBytes(4).toString("hex")}`;
  const fileName = path.relative(RECORDING_DIR, file).split(path.sep).join("/");
  const size = existsSync(file) ? statSync(file).size : 0;
  const base: Record<string, string> = {
    id,
    roomId: job.roomId,
    title: isPv
      ? `${job.roomTitle || job.roomId} · 私密通话（${job.side === "owner" ? "主播" : "发起者"}）`
      : job.title || job.roomId,
    downloadUrl: `/api/recording/file/${id}`,
    duration: String(durationSec),
    createdAt: String(startedAt),
    endedAt: String(endedAt),
    fileName,
    size: String(size),
    kind: isPv ? "pv_call" : "room",
  };

  if (isPv) {
    Object.assign(base, {
      callId: job.callId ?? "",
      side: job.side ?? "",
      userId: job.userId ?? "",
      userName: job.userName ?? "",
      ownerId: job.ownerId ?? "",
      ownerName: job.ownerName ?? "",
      roomTitle: job.roomTitle ?? "",
    });
  } else {
    base.ownerId = job.ownerId ?? "";
  }

  await redis.hset(`recording:${id}`, base);
  await redis.zadd(isPv ? "pv:recordings" : `room:recordings:${job.roomId}`, endedAt, id);
  // eslint-disable-next-line no-console
  console.log(`[recording] done ${isPv ? "pv" : "room"} ${id} -> ${fileName} (${durationSec}s, ${size}B)`);
}

async function runRecording(job: Job): Promise<void> {
  const isPv = job.type === "pv_recording";
  const startedAt = Date.now();
  const dir = isPv ? PV_DIR : RECORDING_DIR;
  mkdirSync(dir, { recursive: true });
  const stem = isPv
    ? `pv_${safeName(job.callId ?? "call")}_${job.side === "owner" ? "owner" : "caller"}_${startedAt}`
    : `${safeName(job.roomId)}_${startedAt}`;
  const output = path.join(dir, `${stem}.ts`);

  // -nostats：ffmpeg 默认每半秒往 stderr 写一行进度（约 200 字节/秒），execFile 的输出缓冲区（默认 1MB）
  // 撑 80 多分钟就满了，会把正在录制的 ffmpeg 杀掉。录播只需要报错信息，不要进度。
  const args = [
    "-y",
    "-nostats",
    "-loglevel",
    "error",
    "-i",
    `${SOURCE_BASE_URL}/${job.streamKey}`,
    "-c",
    "copy",
  ];
  if (job.maxSeconds && job.maxSeconds > 0) args.push("-t", String(job.maxSeconds));
  args.push(output);

  // eslint-disable-next-line no-console
  console.log(`[recording] start ${isPv ? `pv:${job.callId}:${job.side}` : job.roomId} -> ${output}`);
  let captured = false;
  for (let attempt = 1; ; attempt += 1) {
    try {
      // 缓冲区放大：源流时间戳异常时 ffmpeg 会连续告警，不能因为日志多就中断录制
      await execFileAsync(FFMPEG_PATH, args, { maxBuffer: 64 * 1024 * 1024 });
      captured = true;
      break;
    } catch (e) {
      // 已经写出内容才失败 = 录制中途断流之类的真实故障：保留已录的文件，按部分录制处理（不重试）
      const recorded = existsSync(output) ? statSync(output).size : 0;
      if (recorded > RECORDING_MIN_BYTES) {
        captured = true;
        break;
      }
      if (attempt >= RECORDING_WAIT_STREAM_ATTEMPTS) throw e;
      // 一个字节都没录到：录播任务是在推流「鉴权通过」那一刻入队的，比首帧到达早，
      // 流服务器上这路流要等首帧才上线，这时去拉会立刻报 Input/output error——等一下再试
      rmSync(output, { force: true });
      if (shuttingDown) return;
      // eslint-disable-next-line no-console
      console.log(
        `[recording] ${isPv ? `pv:${job.callId}:${job.side}` : job.roomId} 的流还没上线，` +
          `${RECORDING_WAIT_STREAM_INTERVAL_MS / 1000} 秒后重试（${attempt}/${RECORDING_WAIT_STREAM_ATTEMPTS - 1}）`,
      );
      await sleep(RECORDING_WAIT_STREAM_INTERVAL_MS);
    }
  }
  if (!captured) return;

  const endedAt = Date.now();
  // MPEG-TS 不适合浏览器直接播放；录完转封装成 MP4（-c copy，不重新编码，很快）。
  // 失败时保留 .ts，后台仍然可以下载。
  let finalFile = output;
  const mp4 = output.replace(/\.ts$/, ".mp4");
  try {
    await execFileAsync(
      FFMPEG_PATH,
      [
        "-y",
        "-nostats",
        "-loglevel",
        "error",
        "-i",
        output,
        // 视频直接拷贝；音频从 Opus 转成 AAC，浏览器 <video> 才能直接播放
        "-c:v",
        "copy",
        "-c:a",
        "aac",
        "-b:a",
        "128k",
        "-movflags",
        "+faststart",
        mp4,
      ],
      { maxBuffer: 64 * 1024 * 1024 },
    );
    if (existsSync(mp4) && statSync(mp4).size > 0) {
      rmSync(output, { force: true });
      finalFile = mp4;
    }
  } catch (e) {
    // eslint-disable-next-line no-console
    console.warn(`[recording] ${output} 转 MP4 失败，保留 TS 文件：${String(e)}`);
  }

  if (!existsSync(finalFile) || statSync(finalFile).size < 1024) {
    rmSync(finalFile, { force: true });
    return;
  }
  const probed = await probeDuration(finalFile);
  const duration = probed > 0 ? probed : Math.max(1, Math.round((endedAt - startedAt) / 1000));
  try {
    await saveRecordingMeta(job, finalFile, startedAt, endedAt, duration);
  } catch (e) {
    // eslint-disable-next-line no-console
    console.error(`[recording] 写元数据失败 ${finalFile}`, e);
  }
}

async function runTranscode(job: Job): Promise<void> {
  // P1 接入多码率转码
  void job;
}

async function processJob(raw: string): Promise<void> {
  const job = parseJob(raw);
  if (!job) return;
  if (job.type === "recording" || job.type === "pv_recording") await runRecording(job);
  else if (job.type === "transcode") await runTranscode(job);
}

let shuttingDown = false;

function installShutdown(): void {
  const onSignal = (sig: string) => {
    // eslint-disable-next-line no-console
    console.log(`[worker] ${sig} 收到，停止取新任务，等待当前任务完成…`);
    shuttingDown = true;
  };
  process.on("SIGTERM", () => onSignal("SIGTERM"));
  process.on("SIGINT", () => onSignal("SIGINT"));
}

async function main(): Promise<void> {
  installShutdown();
  // eslint-disable-next-line no-console
  console.log(`StarLive worker started (queues: ${QUEUES.join(", ")}, max recordings: ${MAX_ACTIVE_RECORDINGS})`);

  const active = new Set<Promise<void>>();
  const heartbeat = async () => {
    try {
      await redis.set("worker:recording:last_seen", String(Date.now()));
    } catch {
      /* Redis 不可达时不影响主循环 */
    }
  };

  while (!shuttingDown) {
    // Worker 心跳：admin 侧开录播时用它判断「Worker 是否在跑」
    await heartbeat();
    // 并发录制到上限时先等任意一路结束；期间仍保持心跳（否则管理后台会误报 Worker 掉线）
    if (active.size >= MAX_ACTIVE_RECORDINGS) {
      await Promise.race([...active, sleep(2000)]);
      continue;
    }
    // BRPOP 阻塞消费，超时 2s 后继续循环（收到停机信号时至多等 2s 即退出）
    const res = await redis.brpop(...QUEUES, 2);
    if (!res) continue;
    const [, raw] = res;
    const task = processJob(raw).catch((err) => {
      // eslint-disable-next-line no-console
      console.error("[worker] job failed", err);
    });
    active.add(task);
    void task.then(
      () => active.delete(task),
      () => active.delete(task),
    );
  }

  // 等正在录制的任务收尾（SIGTERM 后 ffmpeg 会随流结束退出；没有流时会等重试超时）
  if (active.size > 0) {
    // eslint-disable-next-line no-console
    console.log(`[worker] 等待 ${active.size} 路录制结束…`);
    await Promise.allSettled([...active]);
  }
  // eslint-disable-next-line no-console
  console.log("[worker] 已优雅退出");
  await redis.quit();
}

main().catch((err) => {
  // eslint-disable-next-line no-console
  console.error("[worker] fatal", err);
  process.exit(1);
});
