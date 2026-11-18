import { redis } from "./redis";

/** 录播 Worker 心跳 key（Worker 每 10s SET 一次，30s 内视为存活） */
export const WORKER_HEARTBEAT_KEY = "worker:recording:last_seen";
export const WORKER_HEARTBEAT_TTL_MS = 30_000;

/** 录播 Worker 是否存活：读 Worker 的 Redis 心跳，超时/不存在 = 未启动 */
export async function recordingWorkerAlive(): Promise<boolean> {
  try {
    const v = await redis().get(WORKER_HEARTBEAT_KEY);
    if (!v) return false;
    return Date.now() - Number(v) < WORKER_HEARTBEAT_TTL_MS;
  } catch {
    return false;
  }
}
