import { createHmac, timingSafeEqual } from "node:crypto";
import { config } from "../config/config";

/**
 * HLS 分片的「共享短时凭据」：让同一路直播的所有观众拿到同一个分片 URL，
 * 这样 CDN 才能跨观众缓存分片（之前每个观众带各自的 ?tok=，CDN 只能全部回源）。
 *
 * - 播放列表（.m3u8）仍然按观众的 playSid 逐个鉴权、Cache-Control: no-store，不走 CDN 缓存；
 * - 播放列表里注入分片地址时，分片不再带个人 tok，而是带流级共享 st + 时间桶 sb；
 * - st = HMAC(jwtSecret, "hls:<streamPath>:<sb>")，服务端接受当前桶和上一个桶（桶长 60s），
 *   所以分片 URL 在 60~120 秒内对所有人一致、之后自动失效；分片缓存只给 30 秒。
 * - 这样 CDN 命中时不再回源 Node，源站只需承担每个边缘节点一次回源；代价是分片级鉴权
 *   从「按个人会话实时吊销」放宽到最长约 2 分钟（播放列表仍按个人会话实时拒绝）。
 */

export const HLS_SHARED_TOKEN_BUCKET_S = 60;
/** 分片（非播放列表）响应在浏览器 / CDN 的共享缓存时间（秒） */
export const HLS_SEGMENT_CACHE_SECONDS = 30;

function sign(streamPath: string, sb: number): string {
  return createHmac("sha256", config.jwtSecret)
    .update(`hls:${streamPath}:${sb}`)
    .digest("base64url")
    .slice(0, 24);
}

/** 当前时间桶对应的分片共享凭据（同一 streamPath + 同一时间桶 = 同一个 st/sb） */
export function hlsSharedToken(
  streamPath: string,
  atMs = Date.now(),
): { st: string; sb: string } {
  const sb = Math.floor(Math.floor(atMs / 1000) / HLS_SHARED_TOKEN_BUCKET_S);
  return { st: sign(streamPath, sb), sb: String(sb) };
}

/** 校验分片/初始化段请求带的共享凭据：只接受当前桶和上一个桶，且绑定 streamPath */
export function verifyHlsSharedToken(
  streamPath: string,
  st: string | undefined | null,
  sbRaw: string | undefined | null,
  nowMs = Date.now(),
): boolean {
  if (!streamPath || !st) return false;
  if (!/^[A-Za-z0-9_-]{16,64}$/.test(st)) return false;
  if (sbRaw == null || !/^\d{1,12}$/.test(String(sbRaw))) return false;
  const sb = Number(sbRaw);
  if (!Number.isSafeInteger(sb) || sb <= 0) return false;
  const nowSb = Math.floor(Math.floor(nowMs / 1000) / HLS_SHARED_TOKEN_BUCKET_S);
  if (sb > nowSb || sb < nowSb - 1) return false;
  const expected = sign(streamPath, sb);
  return (
    st.length === expected.length &&
    timingSafeEqual(Buffer.from(st, "utf8"), Buffer.from(expected, "utf8"))
  );
}

function appendQuery(uri: string, query: string): string {
  // 已有同名参数时先去掉旧的，避免重复（例如客户端重写了播放列表里的 tok）
  const [beforeHash, hash = ""] = uri.split("#");
  const [path, existing = ""] = beforeHash.split("?");
  const parts = existing ? existing.split("&").filter(Boolean) : [];
  const addName = query.split("=")[0];
  const kept = parts.filter((p) => p.split("=")[0] !== addName);
  if (addName === "st") {
    // st 与 sb 成对出现，替换其中一个时把旧的 sb 也去掉
    const filtered = kept.filter((p) => p.split("=")[0] !== "sb");
    filtered.push(...query.split("&"));
    return `${path}${filtered.length ? `?${filtered.join("&")}` : ""}${hash ? `#${hash}` : ""}`;
  }
  kept.push(query);
  return `${path}${kept.length ? `?${kept.join("&")}` : ""}${hash ? `#${hash}` : ""}`;
}

function isExternalUri(uri: string): boolean {
  return /^[a-z][a-z0-9+.-]*:\/\//i.test(uri);
}

function isPlaylistUri(uri: string): boolean {
  const path = uri.split(/[?#]/)[0] ?? "";
  return /\.m3u8$/i.test(path);
}

/**
 * 给 MediaMTX 返回的 HLS 播放列表续凭据：
 * - 子播放列表（.m3u8）继续带个人 tok（每个观众仍然要过播放会话鉴权）；
 * - 分片 / 初始化段（非 .m3u8）换成流级共享 st/sb，同一时间桶内所有观众 URL 相同，CDN 可共享缓存；
 * - 绝对地址（第三方源）原样返回，凭据不能外泄。
 */
export function injectHlsAuth(
  manifest: string,
  tok: string,
  streamPath: string,
  atMs = Date.now(),
): string {
  const shared = hlsSharedToken(streamPath, atMs);
  const sharedQuery = `st=${encodeURIComponent(shared.st)}&sb=${encodeURIComponent(shared.sb)}`;
  const tokQuery = `tok=${encodeURIComponent(tok)}`;
  const add = (uri: string): string => {
    if (isExternalUri(uri)) return uri;
    if (isPlaylistUri(uri)) {
      // 子索引带个人凭据；它返回后会再注入下一层
      return uri.includes("tok=") ? uri : appendQuery(uri, tokQuery);
    }
    return appendQuery(uri, sharedQuery);
  };
  return manifest
    .split(/\r?\n/)
    .map((line) => {
      const t = line.trim();
      if (!t) return line;
      // 标签行：#EXT-X-MEDIA / #EXT-X-MAP / #EXT-X-KEY / #EXT-X-PART / #EXT-X-PRELOAD-HINT 里的 URI="…"
      if (t.startsWith("#")) {
        return line.replace(/\bURI="([^"]*)"/g, (_m, uri: string) => `URI="${add(uri)}"`);
      }
      return add(t);
    })
    .join("\n");
}
