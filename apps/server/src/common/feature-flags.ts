import { Keys } from "@starlive/shared";
import { cached } from "./cache";
import { redis } from "./redis";
import { config } from "../config/config";

/**
 * 运行时功能开关读取（后台「功能开关」写 Redis，环境变量 / 默认值兜底）。
 * 单独成模块：rooms 等业务代码在每次请求里判断「要不要下发 WHEP 地址」，
 * 不希望因此把 SystemService 整个注进来（也会带来循环依赖风险）。
 *
 * 值与 SystemService.getFeatures 保持同一口径：只认字符串 "true" / "1"。
 *
 * 注意：进房 / 列表接口每次都会调它，Redis 挂了不能把接口拖慢——读 Redis 带 800ms 超时，
 * 超时 / 异常都回退到 .env 的 WEBRTC_PLAYBACK_ENABLED（默认 true）。
 */
export async function isWebrtcPlaybackEnabled(): Promise<boolean> {
  const fallback = config.webrtcPlaybackEnabled !== false;
  try {
    const raw = await Promise.race([
      cached("feature_flags", 2000, () => redis().hgetall(Keys.systemFeatures)),
      new Promise<null>((resolve) => setTimeout(() => resolve(null), 800).unref?.()),
    ]);
    const v = raw?.webrtcPlaybackEnabled;
    if (v === undefined || v === "") return fallback;
    return v === "true" || v === "1";
  } catch {
    // Redis 异常：退回 .env 配置，别让进房接口跟着挂
    return fallback;
  }
}
