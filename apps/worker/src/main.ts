import "dotenv/config";
import { Redis } from "ioredis";
import { execFile } from "child_process";
import { existsSync, mkdirSync, rmSync, statSync } from "fs";
import { promisify } from "util";

const execFileAsync = promisify(execFile);

const QUEUES = ["queue:recording", "queue:transcode"] as const;
const FFMPEG_PATH = process.env.FFMPEG_PATH ?? "ffmpeg";
const RECORDING_DIR = process.env.RECORDING_DIR ?? "./recordings";
// 流服务器（MediaMTX）的 RTMP 入口。Worker 与 MediaMTX 在同一台机器 / 同一网络命名空间时保持默认即可；
// 分开部署时改成 Worker 能访问到的地址（录播要从流服务器拉流）。
const RTMP_BASE_URL = (process.env.RTMP_BASE_URL ?? "rtmp://127.0.0.1:1935").replace(/\/+$/, "");
// 录播开始前等流上线：最多等这么多次、每次间隔这么久（合计约 30 秒）
const RECORDING_WAIT_STREAM_ATTEMPTS = 15;
const RECORDING_WAIT_STREAM_INTERVAL_MS = 2000;
// 失败时文件已经超过这个大小，说明已经录到内容了（不是「流还没上线」）
const RECORDING_MIN_BYTES = 32 * 1024;

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

// 录播文件目录：不存在就建（容器 / 新机器上首次启动时目录还没人创建过）
mkdirSync(RECORDING_DIR, { recursive: true });

const redis = new Redis(process.env.REDIS_URL ?? "redis://localhost:6379", {
  maxRetriesPerRequest: 3,
});

interface Job {
  type: "recording" | "transcode";
  roomId: string;
  streamKey: string;
  outputPath?: string;
}

function parseJob(raw: string): Job | null {
  try {
    return JSON.parse(raw) as Job;
  } catch {
    return null;
  }
}

async function runRecording(job: Job): Promise<void> {
  const output = `${RECORDING_DIR}/${job.roomId}_${Date.now()}.ts`;
  // -nostats：ffmpeg 默认每半秒往 stderr 写一行进度（约 200 字节/秒），execFile 的输出缓冲区（默认 1MB）
  // 撑 80 多分钟就满了，会把正在录制的 ffmpeg 杀掉。录播只需要报错信息，不要进度。
  const args = ["-nostats", "-loglevel", "error", "-i", `${RTMP_BASE_URL}/${job.streamKey}`, "-c", "copy", output];
  // eslint-disable-next-line no-console
  console.log(`[recording] start ${job.roomId} -> ${output}`);
  for (let attempt = 1; ; attempt += 1) {
    try {
      // 缓冲区放大：源流时间戳异常时 ffmpeg 会连续告警，不能因为日志多就中断录制
      await execFileAsync(FFMPEG_PATH, args, { maxBuffer: 64 * 1024 * 1024 });
      return;
    } catch (e) {
      // 已经写出内容才失败 = 录制中途断流之类的真实故障：保留已录的文件，按失败处理（不重试）
      const recorded = existsSync(output) ? statSync(output).size : 0;
      if (recorded > RECORDING_MIN_BYTES || attempt >= RECORDING_WAIT_STREAM_ATTEMPTS) throw e;
      // 一个字节都没录到：录播任务是在推流「鉴权通过」那一刻入队的，比首帧到达早，
      // 流服务器上这路流要等首帧才上线，这时去拉会立刻报 Input/output error——等一下再试
      rmSync(output, { force: true });
      if (shuttingDown) return;
      // eslint-disable-next-line no-console
      console.log(`[recording] ${job.roomId} 的流还没上线，${RECORDING_WAIT_STREAM_INTERVAL_MS / 1000} 秒后重试（${attempt}/${RECORDING_WAIT_STREAM_ATTEMPTS - 1}）`);
      await sleep(RECORDING_WAIT_STREAM_INTERVAL_MS);
    }
  }
}

async function runTranscode(job: Job): Promise<void> {
  // P1 接入多码率转码
  void job;
}

async function processJob(raw: string): Promise<void> {
  const job = parseJob(raw);
  if (!job) return;
  if (job.type === "recording") await runRecording(job);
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
  console.log(`StarLive worker started (queues: ${QUEUES.join(", ")})`);

  while (!shuttingDown) {
    // Worker 心跳：admin 侧开录播时用它判断「Worker 是否在跑」
    try {
      await redis.set("worker:recording:last_seen", String(Date.now()));
    } catch {
      /* Redis 不可达时不影响主循环 */
    }
    // BRPOP 阻塞消费，超时 5s 后继续循环（收到停机信号时至多等 5s 即退出）
    const res = await redis.brpop(...QUEUES, 5);
    if (!res) continue;
    const [, raw] = res;
    try {
      // 当前任务跑完再检查停机标志，避免中途硬杀导致任务丢失
      await processJob(raw);
    } catch (err) {
      // eslint-disable-next-line no-console
      console.error("[worker] job failed", err);
    }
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
