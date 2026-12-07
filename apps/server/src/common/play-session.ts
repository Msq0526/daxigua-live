import { randomBytes } from "node:crypto";
import { cached, invalidateCache } from "./cache";
import { q1 } from "./mysql";
import { redis } from "./redis";
import { pvOwnerStreamKey, pvStreamKey } from "../private-call/pv-stream";

/**
 * 播放会话：流地址鉴权的凭据。
 *
 * 背景：流地址本身是「公开路径名」——房间的 streamKey 就嵌在发给所有观众的播放地址里，
 * 任何人拿到地址（甚至不用登录）都能用别的播放器一直看。试看 180 秒、付费房按分钟扣费、
 * 私密房的密码，此前都只对「守规矩的客户端」有效。
 *
 * 做法：观众通过准入检查（进房 / 心跳）后拿到一个随机会话 ID，播放地址带上 ?tok=<sid>；
 * /hls 反代和 MediaMTX 的 WHEP 鉴权都按「这路流属不属于这个会话的授权范围」放行。
 * - 登录观众与游客：滑动续期（心跳每 10 秒一次，游客也要发）；试看到期 / 余额不足时服务端立刻吊销 → 流几秒内断掉
 * - 私密通话：单独的通话级会话，只允许看 pv_<id> / pvo_<id>，通话结束即吊销
 * - TVBox 订阅：订阅 token 本身就是凭据（tok=sub:<订阅 token>），有效期与会员资格一致
 *
 * 会话只存在 Redis（进程重启 / Redis 清空后观众重新进房即可），不落库。
 */
export interface PlaySession {
  sid: string;
  /** u:<userId> 或 g:<guestId> */
  subject: string;
  roomId: string;
  /** 通话级会话：只允许看这路通话的两条流 */
  callId?: string;
}

/** 播放会话的滑动有效期上限：心跳 10 秒一次，留 9 个周期的网络抖动余量（试看剩余不足时取更短） */
export const PLAY_SESSION_TTL_MS = 90_000;
/** 吊销后多长时间内所有鉴权节点必定看到（会话快照的进程内缓存） */
export const PLAY_SESSION_CACHE_MS = 2_000;

const sessionKey = (sid: string): string => `play:s:${sid}`;
const subjectRoomKey = (subject: string, roomId: string): string => `play:u:${subject}:${roomId}`;
const callKey = (callId: string): string => `play:c:${callId}`;
const TVBOX_PREFIX = "sub:";

function toSession(h: Record<string, string>): PlaySession | null {
  // 通话级会话没有 roomId（它的授权范围是 callId），所以这里不能把「无 roomId」当成无效
  if (!h?.sid || !h.subject) return null;
  return {
    sid: h.sid,
    subject: h.subject,
    roomId: h.roomId ?? "",
    callId: h.callId || undefined,
  };
}

/** 读会话（2 秒进程内缓存：HLS 每个分片都会来问一次） */
export async function getPlaySession(sid: string): Promise<PlaySession | null> {
  if (!sid || sid.length > 64) return null;
  return cached<PlaySession | null>(`playsess:${sid}`, PLAY_SESSION_CACHE_MS, async () => {
    const h = await redis().hgetall(sessionKey(sid));
    const s = toSession(h);
    return s;
  });
}

async function writeSession(s: PlaySession, ttlMs: number): Promise<void> {
  await redis().hset(sessionKey(s.sid), {
    sid: s.sid,
    subject: s.subject,
    ...(s.roomId ? { roomId: s.roomId } : {}),
    ...(s.callId ? { callId: s.callId } : {}),
  });
  await redis().pexpire(sessionKey(s.sid), ttlMs);
  invalidateCache(`playsess:${s.sid}`);
}

/**
 * 新建房间级播放会话；同一观众在同一房间复用已有会话（返回同一个 sid，播放地址不用变）。
 */
export async function issueRoomPlaySession(input: {
  subject: string;
  roomId: string;
  /** 最长有效期；试看剩余时间不足时调用方传更短的值 */
  ttlMs: number;
}): Promise<string> {
  const ttlMs = Math.max(5_000, Math.floor(input.ttlMs));
  const existingSid = await redis().get(subjectRoomKey(input.subject, input.roomId));
  if (existingSid) {
    const existing = await getPlaySession(existingSid);
    if (existing && !existing.callId) {
      await redis().pexpire(sessionKey(existing.sid), ttlMs);
      await redis().pexpire(subjectRoomKey(input.subject, input.roomId), ttlMs);
      return existing.sid;
    }
  }
  const sid = randomBytes(18).toString("base64url");
  await writeSession({ sid, subject: input.subject, roomId: input.roomId }, ttlMs);
  await redis().set(subjectRoomKey(input.subject, input.roomId), sid, "PX", ttlMs);
  invalidateCache(`playsess:${sid}`);
  return sid;
}

/** 续期：必须是该观众在该房间的房间级会话（不能拿别人的、别的房间的、通话级的来续） */
export async function renewRoomPlaySession(
  sid: string,
  subject: string,
  roomId: string,
  ttlMs: number,
): Promise<boolean> {
  const s = await getPlaySession(sid);
  if (!s || s.callId) return false;
  if (s.subject !== subject || s.roomId !== roomId) return false;
  const ttl = Math.max(5_000, Math.floor(ttlMs));
  await redis().pexpire(sessionKey(sid), ttl);
  await redis().pexpire(subjectRoomKey(subject, roomId), ttl);
  return true;
}

export async function revokePlaySession(sid: string | undefined): Promise<void> {
  if (!sid || sid.startsWith(TVBOX_PREFIX)) return;
  const s = await getPlaySession(sid).catch(() => null);
  await redis().del(sessionKey(sid));
  if (s && !s.callId) await redis().del(subjectRoomKey(s.subject, s.roomId));
  invalidateCache(`playsess:${sid}`);
}

/**
 * 按身份吊销某人在某房间的播放会话（被踢出 / 拉黑时用）：他手里的播放地址立刻失效，
 * 下一个分片就会被拒。subject 是 u:<userId> 或 g:<guestId>。
 */
export async function revokeRoomPlaySession(subject: string, roomId: string): Promise<void> {
  const sid = await redis().get(subjectRoomKey(subject, roomId));
  await redis().del(subjectRoomKey(subject, roomId));
  if (sid) await revokePlaySession(sid);
}

/* ───────── 私密通话 ───────── */

/** 通话级会话：双方共用一个 sid（只允许看这路通话的 pv_<id> / pvo_<id>） */
export async function callPlaySession(callId: string, ttlMs: number): Promise<string> {
  const existing = await redis().get(callKey(callId));
  if (existing) {
    const s = await getPlaySession(existing);
    if (s?.callId === callId) {
      // 只延长不缩短：主播 / 发起者刷新视图不应把对方正在用的会话提前掐掉
      await redis().pexpire(callKey(callId), Math.max(ttlMs, 30_000));
      return s.sid;
    }
    if (!s) {
      // 映射还在、会话却读不到（写入失败 / 会话被单独清掉）：用同一个 sid 重建，
      // 不能换个新 sid——第一个当事人手里已经拿着旧 sid 的播放地址了。
      const ttl = Math.max(ttlMs, 30_000);
      await writeSession({ sid: existing, subject: "call", roomId: "", callId }, ttl);
      await redis().pexpire(callKey(callId), ttl);
      invalidateCache(`playsess:${existing}`);
      return existing;
    }
  }
  const sid = randomBytes(18).toString("base64url");
  const ttl = Math.max(ttlMs, 30_000);
  await writeSession({ sid, subject: "call", roomId: "", callId }, ttl);
  // 只让第一个写入者胜出：双方同时取地址时可能都走到这里，NX 保证两边最终用同一个 sid，
  // 否则会各发一个凭据（后写的覆盖映射），先拿到的那个会话就成了没人续期的孤儿。
  const ok = await redis().set(callKey(callId), sid, "PX", ttl, "NX");
  invalidateCache(`playsess:${sid}`);
  if (ok !== "OK") {
    const other = await redis().get(callKey(callId));
    const s = other ? await getPlaySession(other) : null;
    if (s?.callId === callId) return s.sid;
  }
  return sid;
}

/** 管理后台监看用的短期会话（独立于双方共用的那个，不会影响通话双方的续期） */
export async function callMonitorSession(callId: string, adminId: string, ttlMs = 60_000): Promise<string> {
  const sid = randomBytes(18).toString("base64url");
  await writeSession({ sid, subject: `admin:${adminId}`, roomId: "", callId }, ttlMs);
  invalidateCache(`playsess:${sid}`);
  return sid;
}

export async function revokeCallPlaySession(callId: string): Promise<void> {
  const sid = await redis().get(callKey(callId));
  if (sid) await redis().del(sessionKey(sid));
  await redis().del(callKey(callId));
  if (sid) invalidateCache(`playsess:${sid}`);
}

/* ───────── 路径归属 ───────── */

interface PathOwner {
  roomId: string;
  banned: boolean;
}

async function roomState(roomId: string): Promise<PathOwner | null> {
  const row = await q1<{ id: string; banned: number }>("SELECT id, banned FROM rooms WHERE id = ? LIMIT 1", [
    roomId,
  ]).catch(() => null);
  if (!row) return null;
  return { roomId: row.id, banned: Number(row.banned) === 1 };
}

/** 一路流属于哪个房间（5 秒缓存）：房间主画面、混流、按需转推、外部源转推、连麦麦位 */
async function streamOwner(streamPath: string): Promise<PathOwner | null> {
  return cached<PathOwner | null>(`play:path:${streamPath}`, 5_000, async () => {
    // 两个前缀长度不同：mix_ 是 4 个字符、od_ 是 3 个。曾共用一个截断长度（4），
    // od_room_x 被截成 oom_x 查不到房间 → 所有按需转推频道（导入的 flv 源）一律 403。
    if (streamPath.startsWith("mix_")) return roomState(streamPath.slice("mix_".length));
    if (streamPath.startsWith("od_")) return roomState(streamPath.slice("od_".length));
    if (streamPath.startsWith("mic_")) {
      const { getMicApplication } = await import("./mic-store");
      const app = await getMicApplication(streamPath).catch(() => undefined);
      return app ? roomState(app.roomId) : null;
    }
    if (streamPath.startsWith("ext_")) {
      const { getExternalSource } = await import("../external/external-store");
      const src = await getExternalSource(streamPath.slice(4)).catch(() => null);
      return src?.roomId ? roomState(src.roomId) : null;
    }
    const row = await q1<{ id: string; banned: number }>(
      "SELECT id, banned FROM rooms WHERE stream_key = ? LIMIT 1",
      [streamPath],
    ).catch(() => null);
    return row ? { roomId: row.id, banned: Number(row.banned) === 1 } : null;
  });
}

/**
 * 从完整 URL 路径里取出流路径名（/hls/<streamPath>/xxx → <streamPath>）；非法形态返回空串。
 * 入参必须是带 /hls 前缀的完整路径（express 的 req.originalUrl），避免「流名叫 hls」时产生歧义。
 * 流路径名必须以字母或数字开头——挡住 `..`、`.hidden` 这类路径穿越 / 奇怪片段。
 */
export function streamPathOf(urlPath: string): string {
  const m = /^\/hls\/([A-Za-z0-9][A-Za-z0-9_.-]{0,159})(?:\/|$)/.exec(urlPath);
  return m ? m[1] : "";
}

/**
 * 播放鉴权：这个 sid 能不能看这路流。
 * - 房间级会话：流必须属于该房间且房间未被封禁
 * - 通话级会话：只能是这路通话的 pv_<id> / pvo_<id>
 * - TVBox 订阅 token：任何房间的流（订阅本身只列出公开在播频道），不含私密通话
 */
export async function authorizeStreamPath(streamPath: string, sid: string | undefined): Promise<boolean> {
  if (!sid || !streamPath) return false;
  if (sid.startsWith(TVBOX_PREFIX)) {
    if (streamPath.startsWith("pv_") || streamPath.startsWith("pvo_")) return false;
    const { authorizeTvboxToken } = await import("../tvbox/tvbox.service");
    if (!(await authorizeTvboxToken(sid.slice(TVBOX_PREFIX.length)))) return false;
    const owner = await streamOwner(streamPath);
    return !!owner && !owner.banned;
  }
  const s = await getPlaySession(sid);
  if (!s) return false;
  if (s.callId) return streamPath === pvStreamKey(s.callId) || streamPath === pvOwnerStreamKey(s.callId);
  // 房间级会话绝不能看私密通话的流
  if (streamPath.startsWith("pv_") || streamPath.startsWith("pvo_")) return false;
  const owner = await streamOwner(streamPath);
  return !!owner && !owner.banned && owner.roomId === s.roomId;
}

/** 给播放 / 拉流地址带上会话 ID（已有查询串则追加） */
export function withPlayToken(url: string, sid: string | undefined | null): string {
  if (!sid || !url || url.includes("tok=")) return url;
  return `${url}${url.includes("?") ? "&" : "?"}tok=${encodeURIComponent(sid)}`;
}
