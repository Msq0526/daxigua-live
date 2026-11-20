import { NativeModules, Platform } from "react-native";

/**
 * 手动指定后端/MediaMTX 主机（真机 + 打包生产环境）：
 * 留空 '' 走自动探测。真机联调时把这里改成电脑局域网 IP，例如：
 *   const MANUAL_HOST = "192.168.1.100";
 * 生产环境改成域名，例如 "live.example.com"（需自行把 3000/8889 反代到公网）。
 */
const MANUAL_HOST = "";

/**
 * 自动探测宿主机地址（同步，模块加载时执行一次）：
 * - 开发模式：Metro bundle 的 scriptURL 里带宿主机地址。
 *   真机（expo run:android 走 LAN 模式）→ 电脑局域网 IP，无需改配置即可联调；
 *   模拟器 → localhost 或 10.0.2.2，被排除后落回下方平台默认值。
 * - 打包含 JS 的 release 包：scriptURL 无 http host，落回平台默认（真机请用 MANUAL_HOST）。
 */
function detectHost(): string {
  if (MANUAL_HOST) return MANUAL_HOST;
  try {
    const scriptURL: string | undefined =
      (NativeModules as { SourceCode?: { scriptURL?: string } })?.SourceCode?.scriptURL;
    if (scriptURL) {
      const m = scriptURL.match(/^https?:\/\/([^:/]+)/);
      const host = m?.[1];
      if (host && !/^(localhost|127\.0\.0\.1|10\.0\.2\.2)$/i.test(host)) {
        return host;
      }
    }
  } catch {
    /* 取不到则落回默认 */
  }
  return Platform.OS === "android" ? "10.0.2.2" : "localhost";
}

const HOST = detectHost();

export const API_BASE = `http://${HOST}:3000/api`;
/** WebRTC(WHEP) 直连 MediaMTX 的地址前缀，后端返回的 whepUrl 若为本机地址会自动替换 */
export const MEDIA_HOST = HOST;

/** Socket.IO 与 API 同源（不带 /api 前缀） */
export const SOCKET_BASE = `http://${HOST}:3000`;

/** 把后端返回的 http://localhost:8889/... 换成本机能访问的地址（模拟器/真机） */
export function normalizeWhep(url?: string): string | undefined {
  if (!url) return undefined;
  return url.replace(/\/(localhost|127\.0\.0\.1)(:8889)/, `//${MEDIA_HOST}$2`);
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
