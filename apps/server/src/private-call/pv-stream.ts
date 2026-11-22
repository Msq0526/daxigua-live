/**
 * 1v1 私密通话音视频通路地址（MediaMTX selfhosted，与 mic-stream 同一模式）：
 * - 发起者（观众）推流路径 = pv_<callId>（WHIP 推摄像头+麦克风）
 * - 主播拉流 = <webrtcBaseUrl>/pv_<callId>/whep（WebRTC，私密画面卡）
 * - 管理后台监看 = 同一 WHEP 地址（仅后台界面下发）
 * 隐私边界：pv_ 路径 URL 只经鉴权接口下发给双方与管理后台，
 * 不进直播间混流、不通过房间 WS 广播。
 */
import { config } from "../config/config";

export function pvStreamKey(callId: string): string {
  return callId.startsWith("pv_") ? callId : `pv_${callId}`;
}

export function buildPvWhepUrl(streamKey: string): string | undefined {
  const base = (config.webrtcBaseUrl ?? "").replace(/\/+$/, "");
  return base ? `${base}/${streamKey}/whep` : undefined;
}

export function buildPvWhipUrl(streamKey: string): string {
  const base = (config.webrtcBaseUrl ?? "").replace(/\/+$/, "");
  return `${base}/${streamKey}/whip`;
}

export function buildPvPlaybackUrl(streamKey: string): string {
  return `/hls/${streamKey}/index.m3u8`;
}
