import { Body, Controller, Logger, Post, Req, Res } from "@nestjs/common";
import type { Request, Response } from "express";
import { Keys } from "@starlive/shared";
import { getMicApplication } from "../common/mic-store";
import { authorizeStreamPath } from "../common/play-session";
import {
  micPublishToken,
  pvPublishToken,
  roomPublishToken,
  signPublishToken,
  tokenMatches,
} from "../common/publish-token";
import { redis } from "../common/redis";
import { mapStreamKeyToRoomId, setRoomStatus } from "../common/room-store";
import { getExternalSource } from "../external/external-store";
import { getPrivateCall } from "../private-call/pv-store";
import { pvStreamKey } from "../private-call/pv-stream";

const hookLogger = new Logger("StreamHook");

/* ───────── 推流令牌 ───────── */

// 推流令牌的说明与实现见 common/publish-token.ts；这里转出，方便按模块名引用
export {
  micPublishToken,
  pvPublishToken,
  roomPublishToken,
  signPublishToken,
  tokenMatches,
} from "../common/publish-token";

/* ───────── MediaMTX 请求体解析 ───────── */

export interface HookBody {
  user?: string;
  password?: string;
  ip?: string;
  action?: string;
  path?: string;
  protocol?: string;
  id?: string;
  query?: unknown;
  [k: string]: unknown;
}

/** MediaMTX 的 query 可能是对象、JSON 字符串或 URL 查询串，统一取某个参数的第一个值 */
export function pickQuery(body: HookBody | undefined, key: string): string | undefined {
  const q = body?.query;
  let v: unknown;
  if (q && typeof q === "object" && !Array.isArray(q)) v = (q as Record<string, unknown>)[key];
  else if (typeof q === "string") v = new URLSearchParams(q).get(key) ?? undefined;
  if (Array.isArray(v)) v = v[0];
  return typeof v === "string" && v !== "" ? v : undefined;
}

/** 推流方携带的令牌：优先 ?tok=，兼容 RTMP 的 ?pass= / ?user= */
export function publishTokenOf(body: HookBody): string | undefined {
  return pickQuery(body, "tok") || pickQuery(body, "token") || body.password || body.user;
}

const LOOPBACK = new Set(["127.0.0.1", "::1", "::ffff:127.0.0.1"]);

const stripV4Mapped = (ip: string): string => ip.replace(/^::ffff:/i, "");

/**
 * 服务端自己起的 ffmpeg（转推 / 混流 / 按需转推）从哪里连 MediaMTX：
 * 默认只有本机，可用 STREAM_TRUSTED_IPS 追加（例如 MediaMTX 跑在 Docker 里时的网关地址）。
 */
export function trustedPusherIps(): Set<string> {
  const extra = (process.env.STREAM_TRUSTED_IPS ?? "")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
  return new Set([...LOOPBACK, ...extra]);
}

export function isTrustedPusherIp(ip: string): boolean {
  return trustedPusherIps().has(stripV4Mapped(ip));
}

/* ───────── 回调本身的鉴权 ───────── */

/**
 * 谁有资格调用这个接口：只有 MediaMTX。
 * - 配了 STREAM_HOOK_KEY：请求必须带对密钥。MediaMTX 会把 authHTTPAddress 里 `用户:密钥@` 形式的凭据
 *   以标准 Basic 认证头转发过来（实测），所以把地址写成
 *     authHTTPAddress: http://mtx:<STREAM_HOOK_KEY>@127.0.0.1:3000/api/stream/hook
 *   即可——经过 nginx 等反向代理也照样带着这个头，是 deployments 里推荐的方式。
 * - 没配：只接受「本机回环地址 + 没经过任何反向代理」的请求——
 *   外部经 nginx 进来的请求虽然源地址也是 127.0.0.1，但一定带着 X-Forwarded-For / X-Real-IP 之类的头，
 *   攻击者去不掉这些头；直连 3000 端口的请求源地址是公网地址，同样拒绝。
 */
export function hookCallerTrusted(req: Pick<Request, "socket" | "headers">, body?: HookBody): boolean {
  const key = process.env.STREAM_HOOK_KEY;
  if (key) {
    const m = /^Basic\s+([A-Za-z0-9+/=_-]+)\s*$/i.exec(req.headers?.authorization ?? "");
    if (!m) return false;
    let decoded: string;
    try {
      decoded = Buffer.from(m[1], "base64").toString("utf8");
    } catch {
      return false;
    }
    // 用户名随意（MediaMTX 配置里写什么都可以），只比对密码部分
    const idx = decoded.indexOf(":");
    return tokenMatches(key, idx >= 0 ? decoded.slice(idx + 1) : decoded);
  }
  const remote = stripV4Mapped(req.socket?.remoteAddress ?? "");
  if (!LOOPBACK.has(remote)) return false;
  const viaProxy = Object.keys(req.headers ?? {}).some((h) => {
    const name = h.toLowerCase();
    return (
      name === "x-forwarded-for" ||
      name === "x-real-ip" ||
      name === "forwarded" ||
      name.startsWith("x-forwarded-")
    );
  });
  return !viaProxy;
}

/**
 * MediaMTX 的 HTTP 鉴权入口（mediamtx.yml：authMethod: http → authHTTPAddress）。
 *
 * 两条铁律：
 * 1. MediaMTX 只看响应码：20x 放行，其它一律拒绝。旧实现拒绝时返回 200 + {allowed:false}，
 *    等于所有「拒绝」分支从未生效——实测往不存在的 mic_ 路径、随意编的路径推流都成功，
 *    任何能连到 1935 / 8889 端口的人都能往任意路径推流（包括顶替主播、覆盖观众正在看的混流）。
 * 2. 「知道路径」不等于「有权使用」：路径名对观众是公开的（就在播放地址里）。
 *
 * 推流（publish）：
 *   房间推流 key  房间：房主须有开播权限，且带房间的推流令牌
 *   mic_<id>      连麦：申请存在且已获房主同意，且带申请人的推流令牌
 *   pv_<id> / pvo_<id>  私密通话：通话已接通，且带对应一方的推流令牌
 *   ext_ / od_ / mix_  服务端自管路径（ffmpeg 转推、按需转推、混流）：只接受来自本机的推流
 * 拉流（read / playback）：
 *   来自本机的放行（Node 的 /hls 反代已先行校验过播放令牌；封面截帧、录播、探活也走本机）；
 *   其它来源必须带有效的播放令牌（WebRTC WHEP 是浏览器直连 MediaMTX，不经过 Node 反代）。
 */
@Controller("stream")
export class StreamController {
  @Post("hook")
  async hook(
    @Req() req: Request,
    @Body() body: HookBody,
    @Res() res: Response,
  ): Promise<void> {
    const ip = String(body?.ip ?? "");
    const action = String(body?.action ?? "");
    const path = String(body?.path ?? body?.id ?? "");
    const protocol = String(body?.protocol ?? "");
    if (process.env.STREAM_HOOK_DEBUG === "1") {
      // 只在排查时打开：记录每个鉴权请求的原始体（认证头只记长度，不记内容）
      const authLen = (req.headers.authorization ?? "").length;
      hookLogger.log(
        `[debug] ${action} ${protocol} ${path} ip=${ip} remote=${req.socket?.remoteAddress ?? ""} authLen=${authLen} body=${JSON.stringify(body)}`,
      );
    }

    const deny = (reason: string): void => {
      hookLogger.warn(`拒绝 ${action} ${protocol} ${path}（ip=${ip}）：${reason}`);
      res.status(403).json({ allowed: false, reason });
    };
    const allow = (): void => {
      res.status(200).json({ allowed: true });
    };

    if (!hookCallerTrusted(req, body)) {
      return deny("caller");
    }
    if (!path) return allow(); // 没有 path 的鉴权（api / metrics 等）不在本接口职责内

    try {
      if (action === "publish") {
        const allowed = await authorizePublish(path, body, ip);
        if (!allowed) return deny("publish");
        await onRoomPublish(path);
        return allow();
      }
      if (action === "read" || action === "playback") {
        if (isTrustedPusherIp(ip)) return allow();
        const sid = pickQuery(body, "tok");
        if (sid && (await authorizeStreamPath(path, sid))) return allow();
        return deny("play token");
      }
      // 未知动作一律拒绝（宁可拒绝，不可错放）
      return deny("action");
    } catch (e) {
      // 内部异常时拒绝：鉴权出问题应该是「没人能推 / 看」，而不是「谁都能」
      hookLogger.error(`鉴权异常 ${action} ${path}: ${e instanceof Error ? e.message : String(e)}`);
      return deny("error");
    }
  }
}

/** 推流鉴权；只回答「允不允许」，不做副作用 */
export async function authorizePublish(path: string, body: HookBody, ip: string): Promise<boolean> {
  const fromServer = isTrustedPusherIp(ip);

  // ── 连麦：申请必须已被房主同意，推流方必须持有申请人的推流令牌 ──
  if (path.startsWith("mic_")) {
    const app = await getMicApplication(path);
    if (!app || app.status !== "active") return false;
    return tokenMatches(micPublishToken(path), publishTokenOf(body));
  }

  // ── 私密通话：发起者推 <通话ID>，主播推 pvo_<去掉前缀的通话ID>；通话必须已接通 ──
  if (path.startsWith("pvo_") || path.startsWith("pv_")) {
    // 通话 ID 自己就带 pv_ 前缀（pv_<随机串>）：发起者这路的流路径名 = 通话 ID；
    // 主播这路是 pvo_<去掉前缀的部分>。这里不能一律剥前缀再去查——那样永远查不到通话，双方都推不进去。
    const callId = path.startsWith("pvo_") ? pvStreamKey(path.slice("pvo_".length)) : path;
    const call = await getPrivateCall(callId);
    if (!call || call.status !== "active") return false;
    return tokenMatches(pvPublishToken(path), publishTokenOf(body));
  }

  // ── 服务端自管路径：只有本机（或显式信任的地址）的 ffmpeg 可以推 ──
  if (path.startsWith("ext_")) {
    const src = await getExternalSource(path.slice(4)).catch(() => null);
    return !!src && fromServer;
  }
  if (path.startsWith("od_") || path.startsWith("mix_")) {
    return fromServer;
  }

  // ── 普通房间：必须是开播房、房主须有开播权限、带房间的推流令牌 ──
  const roomId = await mapStreamKeyToRoomId(path);
  if (!roomId) return false;
  const { getRoom } = await import("../common/room-store");
  const room = await getRoom(roomId);
  if (!room || room.roomType !== "normal") return false; // 导入频道房没有「主播推流」这回事
  const { hasPerm } = await import("../common/user-perms");
  if (!(await hasPerm(room.ownerId, "broadcast"))) return false;
  return tokenMatches(roomPublishToken(roomId), publishTokenOf(body));
}

/** 房间路径的推流被放行后：置直播中、建直播场次（收益按场次聚合）、按开关入队录播 */
async function onRoomPublish(path: string): Promise<void> {
  if (/^(mic_|pv_|pvo_|ext_|od_|mix_)/.test(path)) return;
  const roomId = await mapStreamKeyToRoomId(path);
  if (!roomId) return;
  const { getRoom } = await import("../common/room-store");
  const room = await getRoom(roomId);
  if (!room) return;
  await setRoomStatus(roomId, "active");
  const { startLiveSession } = await import("../common/live-session-store");
  await startLiveSession(roomId, room.ownerId, room.title ?? undefined).catch(() => undefined);

  // 录播：全局开关（Redis system:features）与房间级 record_enabled 同时为真才入队
  if (!room.recordEnabled) return;
  const raw = await redis().hgetall(Keys.systemFeatures);
  if ((raw.recordingEnabled ?? "false") !== "true") return;
  await redis().lpush(
    Keys.queueRecording,
    JSON.stringify({
      type: "recording",
      roomId,
      streamKey: path,
      title: room.title ?? roomId,
      ownerId: room.ownerId,
    }),
  );
}
