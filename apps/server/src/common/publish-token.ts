import { createHmac, timingSafeEqual } from "crypto";
import { config } from "../config/config";

/**
 * 推流令牌。streamKey 本身不是秘密——它就嵌在发给所有观众的播放地址里
 * （/hls/<streamKey>/…、WHEP 地址），任何观众都知道路径名。所以「知道路径」不等于「可以推流」：
 * 推流方还必须带上只有服务端知道、只下发给有权推流的人的令牌。
 * 令牌 = HMAC(JWT 密钥, 用途:路径) 的前 32 位：不落库、不改表，服务重启不变。
 */
export function signPublishToken(scope: string): string {
  return createHmac("sha256", config.jwtSecret).update(`publish:${scope}`).digest("hex").slice(0, 32);
}

/** 房间主播的推流令牌（随 whipUrl / 推流信息下发给房主与管理员） */
export function roomPublishToken(roomId: string): string {
  return signPublishToken(`room:${roomId}`);
}

/** 连麦申请人上麦用的推流令牌（只下发给申请人本人） */
export function micPublishToken(applicationId: string): string {
  const id = applicationId.startsWith("mic_") ? applicationId : `mic_${applicationId}`;
  return signPublishToken(`mic:${id}`);
}

/** 私密通话双方的推流令牌：发起者推 pv_<callId>，主播推 pvo_<callId> */
export function pvPublishToken(streamPath: string): string {
  return signPublishToken(`pv:${streamPath}`);
}

export function tokenMatches(expected: string, provided: unknown): boolean {
  if (typeof provided !== "string" || !provided) return false;
  const a = Buffer.from(provided);
  const b = Buffer.from(expected);
  return a.length === b.length && timingSafeEqual(a, b);
}

/** 给地址带上推流令牌（WHIP 地址：POST /<path>/whip?tok=…） */
export function withPublishToken(url: string, token: string): string {
  return `${url}${url.includes("?") ? "&" : "?"}tok=${token}`;
}
