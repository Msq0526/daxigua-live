import { Platform } from "react-native";

/**
 * 后端地址：
 * - Android 模拟器访问宿主机要用 10.0.2.2
 * - iOS 模拟器 / Web 用 localhost
 * - 真机请改成电脑局域网 IP（同一个 WiFi 下）
 * 打包前建议改成生产域名，例如 https://live.example.com
 */
const HOST =
  Platform.OS === "android" ? "10.0.2.2" : "localhost";

export const API_BASE = `http://${HOST}:3000/api`;
/** WebRTC(WHEP) 直连 MediaMTX 的地址前缀，后端返回的 whepUrl 若为本机地址会自动替换 */
export const MEDIA_HOST = HOST;

/** Socket.IO 与 API 同源（不带 /api 前缀） */
export const SOCKET_BASE = `http://${HOST}:3000`;

/** 把后端返回的 http://localhost:8889/... 换成本机能访问的地址（模拟器/真机） */
export function normalizeWhep(url?: string): string | undefined {
  if (!url) return undefined;
  return url.replace(/\/\/(localhost|127\.0\.0\.1)(:8889)/, `//${MEDIA_HOST}$2`);
}

/** HLS 等播放地址：后端默认返回 http://127.0.0.1:3000/xxx，模拟器/真机要换成本机可访问的主机 */
export function normalizeMediaUrl(url?: string): string | undefined {
  if (!url) return undefined;
  if (/^https?:\/\//i.test(url)) {
    return url.replace(/\/(localhost|127\.0\.0\.1)(?=[:/])/g, `//${MEDIA_HOST}`);
  }
  // 相对路径（如 /hls/ext_xxx/index.m3u8）：补全 host（NestJS 3000 反代 MediaMTX HLS），否则 RN 无法播放
  return `http://${MEDIA_HOST}:3000${url.startsWith("/") ? url : `/${url}`}`;
}

/** 静态资源（/assets/xxx）也要指向后端 */
export function absoluteUrl(path?: string): string | undefined {
  if (!path) return undefined;
  if (/^https?:\/\//.test(path)) return path;
  return `http://${HOST}:3000${path.startsWith("/") ? path : `/${path}`}`;
}
