/**
 * 1v1 私密通话音视频通路地址（MediaMTX selfhosted，与 mic-stream 同一模式）——双向：
 * - 发起者（观众）推流路径 = pv_<callId>    → 主播看这一路
 * - 主播推流路径         = pvo_<callId>    → 发起者看这一路（此前只有单向：观众看得到主播，
 *                                             主播的回话却只能走公开房间流，等于没有私密通话）
 * - 拉流地址带播放凭据（?tok=<通话级播放会话>），推流地址带各自的推流令牌（?tok=<publish token>）。
 * 隐私边界：流地址本身不鉴权（MediaMTX 只认路径名），鉴权全靠凭据——凭据只经鉴权接口下发给双方与管理后台，
 * 不进直播间混流、不通过房间 WS 广播。
 */
import { config } from "../config/config";

export function pvStreamKey(callId: string): string {
  return callId.startsWith("pv_") ? callId : `pv_${callId}`;
}

/** 主播这一侧的流（pvo = pv other side） */
export function pvOwnerStreamKey(callId: string): string {
  const id = callId.replace(/^pvo_/, "").replace(/^pv_/, "");
  return `pvo_${id}`;
}

function base(): string {
  return (config.webrtcBaseUrl ?? "").replace(/\/+$/, "");
}

export function buildPvWhepUrl(streamKey: string): string | undefined {
  const b = base();
  return b ? `${b}/${streamKey}/whep` : undefined;
}

export function buildPvWhipUrl(streamKey: string): string {
  return `${base()}/${streamKey}/whip`;
}

export function buildPvPlaybackUrl(streamKey: string): string {
  return `/hls/${streamKey}/index.m3u8`;
}
