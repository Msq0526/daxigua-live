import { SignJWT, jwtVerify } from "jose";
import { config } from "../config/config";

export interface JwtPayload {
  sub: string;
  name?: string;
  username?: string;
  isSuperAdmin?: boolean;
  permissions?: string[];
  /** 签发时的登录令牌版本（users.token_version）：版本变化即该 token 失效（封禁/禁用/改密） */
  tv?: number;
  [key: string]: unknown;
}

function secret(): Uint8Array {
  return new TextEncoder().encode(config.jwtSecret);
}

export async function signJwt(
  payload: JwtPayload,
  ttlSeconds = config.sessionTtl,
): Promise<string> {
  return new SignJWT(payload as Record<string, unknown>)
    .setProtectedHeader({ alg: "HS256" })
    .setIssuedAt()
    .setExpirationTime(Math.floor(Date.now() / 1000) + ttlSeconds)
    .sign(secret());
}

/**
 * 按时间窗口生成确定性的 JWT：同一个窗口内所有人签出来的 token 完全一致，
 * 用于需要 CDN 跨用户共享缓存的媒体地址（如上传视频的播放地址）。
 * 过期时间对齐到窗口边界后的下一窗口（有效期 1~2 个窗口），窗口默认 6 小时。
 */
export async function signSharedJwt(
  payload: JwtPayload,
  windowSeconds = 6 * 3600,
): Promise<string> {
  const w = Math.max(1, Math.floor(windowSeconds));
  const now = Math.floor(Date.now() / 1000);
  const bucket = Math.floor(now / w);
  const iat = bucket * w;
  const exp = (bucket + 2) * w;
  return new SignJWT(payload as Record<string, unknown>)
    .setProtectedHeader({ alg: "HS256" })
    .setIssuedAt(iat)
    .setExpirationTime(exp)
    .sign(secret());
}

export async function verifyJwt(token: string): Promise<JwtPayload | null> {
  try {
    const { payload } = await jwtVerify(token, secret());
    return payload as unknown as JwtPayload;
  } catch {
    return null;
  }
}
