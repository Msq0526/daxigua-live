import type { MicSeatMessage } from "@starlive/shared";
import { config } from "../config/config";

/**
 * 连麦音视频通路地址（MediaMTX selfhosted）：
 * - 推流路径 = streamKey（RTMP/WHIP 任意路径名推到 all_others）
 * - HLS 拉流 = /hls/<streamKey>/index.m3u8（走 server 内置反代，见 main.ts hlsProxy）
 * - WebRTC   = <webrtcBaseUrl>/<streamKey>/whep（拉）/ whip（推）
 * 与 rooms.service.ts 的 buildWhepUrl 同一模式；webrtcBaseUrl 未配置时 whepUrl 返回 undefined，
 * 前端 MicTile 自动回落 HLS。
 */

/** 麦位推流路径 = 连麦记录 id（genId("mic_") 已带前缀；兜底防御手插数据） */
export function micStreamKey(applicationId: string): string {
  return applicationId.startsWith("mic_") ? applicationId : `mic_${applicationId}`;
}

/** WHEP 播放地址；未配置 webrtcBaseUrl 前缀则返回 undefined（自动回落 HLS） */
export function buildMicWhepUrl(streamKey: string): string | undefined {
  const base = (config.webrtcBaseUrl ?? "").replace(/\/+$/, "");
  return base ? `${base}/${streamKey}/whep` : undefined;
}

/** WHIP 推流地址（浏览器端用，RTMP 直推 MediaMTX:1935 不经过这里） */
export function buildMicWhipUrl(streamKey: string): string {
  const base = (config.webrtcBaseUrl ?? "").replace(/\/+$/, "");
  return `${base}/${streamKey}/whip`;
}

/** HLS 拉流地址（相对路径，单端口部署下走 server 的 /hls 反代） */
export function buildMicPlaybackUrl(streamKey: string): string {
  return `/hls/${streamKey}/index.m3u8`;
}

/** 给麦位消息补齐推/拉流地址（仅 active 麦位有画面，其余状态不填） */
export function withMicStreamUrls(a: MicSeatMessage, webrtcEnabled = true): MicSeatMessage {
  if (a.status !== "active") return a;
  const streamKey = micStreamKey(a.id);
  const whepUrl = webrtcEnabled ? buildMicWhepUrl(streamKey) : undefined;
  return { ...a, streamKey, playbackUrl: buildMicPlaybackUrl(streamKey), whepUrl };
}
