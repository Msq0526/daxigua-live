import type { Request } from "express";
import { ErrorCode } from "@starlive/shared";
import { BizException } from "./errors";
import { config } from "../config/config";
import { redis } from "./redis";

/** incr + 首次 expire 原子执行的 Lua（与 danmaku.service.ts 同模式，避免崩溃残留无 TTL 键） */
const RATE_LIMIT_LUA =
  "local c = redis.call('incr', KEYS[1]) " +
  "if c == 1 then redis.call('expire', KEYS[1], ARGV[1]) end " +
  "return c";

/**
 * 基于 Redis 的固定窗口速率限制（incr+expire 原子化：进程在两步之间崩溃
 * 也不会残留无 TTL 的计数键导致永久 429 / 限流失效）。
 * @returns 是否允许本次请求
 */
export async function rateLimit(
  key: string,
  max: number,
  windowSec: number,
): Promise<boolean> {
  const k = `rl:${key}`;
  const count = (await redis().eval(RATE_LIMIT_LUA, 1, k, String(windowSec))) as number;
  return count <= max;
}

/** 超限时直接抛出 RATE_LIMITED 业务异常 */
export async function assertRateLimit(
  key: string,
  max: number,
  windowSec: number,
  message = "操作太频繁，请稍后再试",
): Promise<void> {
  if (!(await rateLimit(key, max, windowSec))) {
    throw new BizException(ErrorCode.RATE_LIMITED, message, 429);
  }
}

/** IPv6 回环/本地地址归一为统一键（与 IPv4 同样不信任头部） */
function normalizeIp(ip: string): string {
  if (ip === "::1" || ip === "::ffff:127.0.0.1") return "127.0.0.1";
  // ::ffff: 前缀的 IPv4-mapped IPv6 还原成 IPv4，避免同一客户端多键绕过限流
  if (ip.startsWith("::ffff:")) return ip.slice("::ffff:".length);
  return ip;
}

/**
 * 提取客户端 IP：
 * - TRUST_PROXY=false（默认）：只取 socket 远端 IP，绝不读 X-Forwarded-For
 *   （该头可被客户端任意伪造，逐请求轮换即可绕过所有限流）。
 * - TRUST_PROXY=true（部署在可信反代后面时开启）：XFF 从右往左取第一个
 *   非私有/回环地址的条目——右侧条目由可信代理追加，最左侧才是可伪造的。
 */
export function clientIp(req: Request): string {
  const socketIp = normalizeIp(req.socket?.remoteAddress ?? "unknown");
  if (!config.trustProxy) {
    return socketIp;
  }
  const fwd = req.headers["x-forwarded-for"];
  if (typeof fwd === "string" && fwd.length > 0) {
    const parts = fwd.split(",").map((s) => normalizeIp(s.trim()));
    // 从右往左跳过可信代理链（私有网段/回环），第一个非可信条目即客户端
    for (let i = parts.length - 1; i >= 0; i--) {
      const p = parts[i]!;
      if (isPrivateOrLoopback(p)) continue;
      return p;
    }
  }
  return socketIp;
}

function isPrivateOrLoopback(ip: string): boolean {
  if (ip === "127.0.0.1" || ip === "unknown") return true;
  if (ip.startsWith("10.") || ip.startsWith("192.168.") || ip.startsWith("169.254.")) return true;
  if (ip.startsWith("172.")) {
    const second = parseInt(ip.split(".")[1] ?? "0", 10);
    if (second >= 16 && second <= 31) return true;
  }
  return false;
}
