import type { Request, Response } from "express";
import { createHmac, randomUUID, timingSafeEqual } from "crypto";
import { config } from "../config/config";
import { assertRateLimit, clientIp } from "./rate-limit";

/**
 * 游客身份（服务端签发、签名、HttpOnly Cookie 保存）。
 *
 * 此前 guestId 完全由客户端自己生成和上报（localStorage 里一个随机串 + 请求体带上），
 * 于是所有按游客身份生效的规则——房间禁言、弹幕限频、进场提示去重——都能靠
 * 「清一下本地存储 / 换一个 guestId」瞬间绕过。
 *
 * 现在：身份 = 签名过的 `<id>.<hmac>`，放在 HttpOnly Cookie 里，前端改不了；
 * 没有有效 Cookie 的请求由服务端新签一个写回。换身份只能通过「让服务端再签一个」，
 * 而签发按 IP 限频，被封禁的游客没法靠不停换 ID 刷屏。
 * 客户端请求体里的 guestId 一律不采信。
 */

/** 新签发限频：按来源 IP 每小时最多 N 个（Web / App 都会长期保存身份，正常用户装一次只用一个；
 *  手机运营商 NAT 下大量用户共用一个出口 IP，额度给宽一些，避免误伤） */
const ISSUE_PER_HOUR = Number(process.env.GUEST_ISSUE_PER_HOUR) || 300;
const SEPARATOR = ".";

function signatureOf(id: string): string {
  return createHmac("sha256", config.jwtSecret).update(`guest:${id}`).digest("hex").slice(0, 16);
}

export function signGuestId(id: string): string {
  return `${id}${SEPARATOR}${signatureOf(id)}`;
}

/** 校验签名并取回原始 ID；格式不对 / 签名不符返回 null */
export function verifyGuestId(value: string | null | undefined): string | null {
  if (!value || value.length > 128) return null;
  const i = value.lastIndexOf(SEPARATOR);
  if (i <= 0) return null;
  const id = value.slice(0, i);
  const provided = Buffer.from(value.slice(i + 1));
  const expected = Buffer.from(signatureOf(id));
  if (provided.length !== expected.length || !timingSafeEqual(provided, expected)) return null;
  return /^[A-Za-z0-9_-]{4,64}$/.test(id) ? id : null;
}

function cookieValue(req: Request, name: string): string | undefined {
  const header = req.headers.cookie;
  if (!header) return undefined;
  for (const part of header.split(";")) {
    const idx = part.indexOf("=");
    if (idx === -1) continue;
    if (part.slice(0, idx).trim() !== name) continue;
    try {
      return decodeURIComponent(part.slice(idx + 1).trim());
    } catch {
      return undefined;
    }
  }
  return undefined;
}

/** 请求里已携带的有效游客身份；没有或签名不对返回 undefined */
export function guestIdOf(req: Request): string | undefined {
  return verifyGuestId(cookieValue(req, config.viewerCookie)) ?? undefined;
}

/** 握手里的游客身份（WebSocket：Cookie 随同源握手自动带上） */
export function guestIdOfHandshake(cookieHeader: string | undefined): string | undefined {
  const req = { headers: { cookie: cookieHeader } } as unknown as Request;
  return verifyGuestId(cookieValue(req, config.viewerCookie)) ?? undefined;
}

export function setGuestCookie(res: Response, id: string): void {
  res.cookie(config.viewerCookie, signGuestId(id), {
    httpOnly: true,
    // SameSite=Lax：游客身份不需要跨站携带；Lax 已覆盖本站页面发起的全部请求与同源 WebSocket 握手
    sameSite: config.cookieSameSite,
    secure: config.cookieSecure || config.appBaseUrl.startsWith("https"),
    maxAge: 30 * 24 * 3600 * 1000,
    path: "/",
  });
}

/**
 * 取游客身份；没有有效签名 Cookie 时新签一个写回响应。
 * 签发按来源 IP 限频（默认每小时 300 个）：游客想「换一个身份」只能走这里。
 */
export async function ensureGuestId(req: Request, res: Response): Promise<string> {
  const existing = guestIdOf(req);
  if (existing) return existing;
  await assertRateLimit(`guest-issue:${clientIp(req)}`, ISSUE_PER_HOUR, 3600, "操作太频繁，请稍后再试");
  const id = `g_${randomUUID()}`;
  setGuestCookie(res, id);
  return id;
}
