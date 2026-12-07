import { NativeModules } from "react-native";
import AsyncStorage from "@react-native-async-storage/async-storage";

/**
 * 构建期默认服务器地址（部署脚本构建 APK 时会把这一行替换成站点地址；留空 = 自动探测）。
 * 可以是完整地址（协议 + 主机 + 可选端口，如 "https://live.example.com"），也可以只写主机名
 * （按 http://主机:3000 拼接，适合用 IP:3000 访问的站点）。
 * 真机联调时不必改这里重新打包：App 内「服务器设置」可以在运行时改（见下方 serverUrl）。
 */
const MANUAL_HOST = "";

/**
 * 运行时服务器地址（「服务器设置」页保存，优先级最高）。
 * 形如 http://192.168.1.104:3000 或 https://live.example.com。
 * 同一个 APK 可以连任何一台部署了这个项目的服务器——谁拉取代码自己部署，
 * App 不需要跟着重新打包。启动时由 loadServerUrl() 从本地存储读出（AuthProvider 负责调用）。
 */
const SERVER_KEY = "starlive.serverUrl";
/**
 * 多地址（主 + 备用）：第一个是当前在用的，后面的依次作为故障切换候选。
 * 域名被封 / 服务器换了域名时，App 不用重新安装——自动尝试下一个能通的地址。
 */
const SERVER_LIST_KEY = "starlive.serverUrls";
let serverUrl: string | null = null;
let serverFallbacks: string[] = [];

async function persistList(): Promise<void> {
  try {
    if (serverUrl) {
      await AsyncStorage.setItem(SERVER_LIST_KEY, JSON.stringify([serverUrl, ...serverFallbacks]));
      await AsyncStorage.setItem(SERVER_KEY, serverUrl);
    } else {
      await AsyncStorage.removeItem(SERVER_LIST_KEY);
      await AsyncStorage.removeItem(SERVER_KEY);
    }
  } catch {
    /* 存储失败：本次运行内仍然生效 */
  }
}

export async function loadServerUrl(): Promise<string | null> {
  try {
    const raw = await AsyncStorage.getItem(SERVER_LIST_KEY);
    const list = raw ? (JSON.parse(raw) as unknown) : null;
    if (Array.isArray(list)) {
      const urls = list.filter((x): x is string => typeof x === "string" && !!x);
      serverUrl = urls[0] ?? null;
      serverFallbacks = urls.slice(1);
      if (serverUrl) return serverUrl;
    }
    // 兼容旧版本只存了一个地址
    serverUrl = (await AsyncStorage.getItem(SERVER_KEY)) || null;
    serverFallbacks = [];
  } catch {
    serverUrl = null;
    serverFallbacks = [];
  }
  return serverUrl;
}

/** 保存（null = 恢复为打包时的默认地址）并立即生效；只保留一个地址 = 清空备用列表 */
export async function setServerUrl(url: string | null): Promise<void> {
  serverUrl = url;
  serverFallbacks = [];
  await persistList();
}

/** 保存一组地址（第一个为首选，其余为备用） */
export async function setServerUrls(urls: string[]): Promise<void> {
  const list = urls.filter((u, i) => !!u && urls.indexOf(u) === i);
  serverUrl = list[0] ?? null;
  serverFallbacks = list.slice(1);
  await persistList();
}

/** 当前在用的地址 + 备用地址（去重，主地址在前） */
export function serverCandidates(): string[] {
  return [serverUrl, ...serverFallbacks].filter((x): x is string => !!x);
}

/**
 * 当前地址连不上时切到下一个候选（把失败的挪到队尾），返回新地址；没有可切的返回 null。
 * 只在「网络层失败」时调用——HTTP 4xx/5xx 说明服务器是通的，不该换地址。
 */
export async function rotateServer(failedBase: string): Promise<string | null> {
  const failed = failedBase.replace(/\/+$/, "");
  const all = serverCandidates().map((u) => u.replace(/\/+$/, ""));
  if (all.length < 2) return null;
  const rest = all.filter((u) => u !== failed);
  if (!rest.length) return null;
  // 失败的地址挪到队尾而不是删掉：它可能只是临时不通（服务器重启 / 局部网络），留着下次还能试
  serverUrl = rest[0];
  serverFallbacks = [...rest.slice(1), failed];
  await persistList();
  return serverUrl;
}

/**
 * 合并服务器下发的备用域名（后台「备用域名」配置）：只追加不存在的，不动当前首选。
 * 换域名时运营只需在后台改配置，已安装的 App 下次启动即可拿到新地址并自动切换。
 */
export async function mergeServerUrls(extra: string[]): Promise<void> {
  const all = serverCandidates();
  let added = false;
  for (const raw of extra) {
    const u = normalizeServerUrl(raw);
    if (u && !all.includes(u)) {
      all.push(u);
      added = true;
    }
  }
  if (!added) return;
  // 当前首选保持在最前，其余按原顺序
  const primary = serverUrl;
  const rest = all.filter((u) => u !== primary);
  serverUrl = primary;
  serverFallbacks = rest;
  await persistList();
}

/** 校验并规范化用户输入的服务器地址；不合法返回 null */
export function normalizeServerUrl(input: string): string | null {
  let s = input.trim();
  if (!s) return null;
  if (!/^https?:\/\//i.test(s)) s = `http://${s}`;
  try {
    const u = new URL(s);
    if (u.protocol !== "http:" && u.protocol !== "https:") return null;
    if (!u.hostname || u.hostname === "localhost" || u.hostname === "127.0.0.1") return null;
    // 只保留 协议 + 主机 + 端口（去掉路径、查询串、账号信息）
    return `${u.protocol}//${u.host}`;
  } catch {
    return null;
  }
}

export function serverBaseUrl(): string | null {
  return serverUrl ? serverUrl.replace(/\/+$/, "") : null;
}

/**
 * 开发模式下 Metro 所在的宿主机（scriptURL 里带着，expo run:android 走局域网联调时不用改配置）；
 * 不知道返回空串。打包时写死的地址不在这里处理（见 builtInOrigin）。
 *
 * 这里以前在不知道时落回 10.0.2.2 / localhost——那是模拟器里才通的地址，真机上请求会一直挂着，
 * App 卡在「加载中」。现在不知道就是不知道：由 serverConfigured() 让首屏先进「服务器设置」。
 */
function detectHost(): string {
  try {
    const scriptURL: string | undefined =
      (NativeModules as { SourceCode?: { scriptURL?: string } })?.SourceCode?.scriptURL;
    const host = scriptURL?.match(/^https?:\/\/([^:/]+)/)?.[1];
    if (host && !/^(localhost|127\.0\.0\.1|10\.0\.2\.2)$/i.test(host)) return host;
  } catch {
    /* 取不到 */
  }
  return "";
}

/**
 * 是否已经知道服务器地址（运行时设置 / 打包时写死 / 开发模式的宿主机）。
 * loadServerUrl() 读完之后再判断；为 false 时任何请求都不该发，首屏进「服务器设置」。
 */
export function serverConfigured(): boolean {
  return !!(serverBaseUrl() || builtInOrigin() || detectHost());
}

/**
 * 打包时写死的站点源（协议 + 主机 + 端口）；没写死返回空串。
 * 必须按完整地址处理：HTTPS 站点的 3000 端口不对公网开放，拼成 http://域名:3000 会连不上。
 */
function builtInOrigin(): string {
  const v = MANUAL_HOST.trim();
  if (!v) return "";
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(v)) return new URL(v).origin;
  // 只写了主机名：按「http + 3000 端口」拼；主机名里已经带端口就不再追加
  return /:\d+$/.test(v) ? `http://${v}` : `http://${v}:3000`;
}

/**
 * 安装包里有没有写死站点地址（部署脚本打出来的包有；从源码自己编的通用包没有）。
 * 写死了地址的包不显示「服务器」入口：地址是运营方的配置，不该给普通用户看（维护者走登录页长按 Logo 的隐藏入口）。
 */
export function hasBuiltInServer(): boolean {
  return !!builtInOrigin();
}

/** 站点源（协议 + 主机 + 端口）：「服务器设置」里的地址；没配置时用打包默认，再没有按开发宿主机 + 默认端口拼 */
function siteOrigin(): string {
  return serverBaseUrl() ?? builtInOrigin() ?? `http://${detectHost()}:3000`;
}

/** API 根地址：<站点源>/api（随运行时服务器设置变化，所以是函数不是常量） */
export function apiBase(): string {
  return `${siteOrigin()}/api`;
}

/** Socket.IO 与 API 同源（不带 /api 前缀） */
export function socketBase(): string {
  return siteOrigin();
}

/**
 * 服务器主机名，不带端口。流服务器（WebRTC 信令在 8889）与站点同机但不同端口，调用方要自己拼端口。
 * 曾有 bug：这里返回的是带端口的 192.168.1.104:3000，再拼 :8889 成了非法地址（真机实测推不了流）。
 */
export function mediaHost(): string {
  return siteOrigin().replace(/^[a-z]+:\/\//i, "").replace(/:\d+$/, "");
}

/** 流媒体是否走 HTTPS（决定 WHEP / WHIP 用 https 还是 http） */
export function mediaSecure(): boolean {
  return (serverBaseUrl() ?? builtInOrigin()).startsWith("https://");
}

/**
 * 把后端返回的 http://localhost:8889/...（服务端配置的默认值）换成 App 能访问的流服务器地址。
 * 站点用 HTTPS 时浏览器不允许混合内容，WebRTC 信令跟着走 https（需自行把 8889 反代到公网）。
 */
export function normalizeWhep(url?: string): string | undefined {
  if (!url) return undefined;
  const scheme = mediaSecure() ? "https" : "http";
  return url.replace(/^http:\/\/(localhost|127\.0\.0\.1)(:8889)/, `${scheme}://${mediaHost()}$2`);
}

/** HLS 播放地址：后端默认返回 http://127.0.0.1:3000/xxx，模拟器/真机要换成能访问的主机 */
export function normalizeMediaUrl(url?: string): string | undefined {
  if (!url) return undefined;
  if (/^https?:\/\//i.test(url)) {
    // 后端配置里的 localhost / 127.0.0.1 是「服务器自己」：换成 App 能访问到的服务器地址。
    // 原地址带端口的保留端口（流服务器 8889），不带的用站点源。
    return url.replace(
      /^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?/i,
      (_m, _host, port) => (port ? `http://${mediaHost()}${port}` : siteOrigin()),
    );
  }
  // 相对路径（如 /hls/ext_xxx/index.m3u8）：补全 host（走站点源反代 MediaMTX HLS），否则 RN 无法播放
  return `${siteOrigin()}${url.startsWith("/") ? "" : "/"}${url}`;
}

/**
 * 服务端已经带好凭据的流地址（推流地址、私密通话的播放地址）：只修正主机名，不动查询串。
 * 后端配置里的 localhost / 127.0.0.1 是「服务器自己」的地址，手机上要换成能访问到的服务器地址。
 */
export function normalizeStreamUrl(url?: string): string | undefined {
  return url ? normalizeMediaUrl(normalizeWhep(url)) : undefined;
}

/** 静态资源（/assets/xxx）也要指向后端 */
export function absoluteUrl(path?: string): string | undefined {
  if (!path) return undefined;
  if (/^https?:\/\//.test(path)) return path;
  return `${siteOrigin()}${path.startsWith("/") ? path : `/${path}`}`;
}

/** 服务端配置里的默认主机名（localhost / 127.0.0.1）：这种主机名下的 /hls/ 是「服务器自己」，平台的流 */
const SELF_HOST = /^(localhost|127\.0\.0\.1)$/;
/** 服务端自管的 HLS 流（/hls/ 之后的前缀）：外部源转推、按需转推、混流。出现在任何主机名下都是平台自己的流 */
const SERVER_MANAGED_HLS = /^\/hls\/(ext_|od_|mix_)/;
/** 流服务器的 WebRTC 信令路径形态：/<流路径>/whep（看）、/<流路径>/whip（推） */
const STREAM_SIGNAL_PATH = /^\/[^/]+\/(whep|whip)$/;

/**
 * 绝对的 http(s) 地址拆成 源 / 主机名 / 路径 / 查询串。源统一成小写、去掉默认端口，便于比较。
 * 这里不用全局 URL：App 自带的那个是个精简实现（大小写、默认端口都原样保留，带基准地址时只认常见写法的主机名），
 * 而这段逻辑在手机上和 scripts/check-config-urls.js（Node）里要跑出一样的结果。不是 http(s) 绝对地址返回 null。
 */
function httpParts(url: string): { origin: string; hostname: string; pathname: string; search: string } | null {
  const m = /^(https?):\/\/([^/?#]*)([^?#]*)(\?[^#]*)?/i.exec(url);
  if (!m) return null;
  const scheme = m[1].toLowerCase();
  let host = m[2].toLowerCase();
  if ((scheme === "http" && host.endsWith(":80")) || (scheme === "https" && host.endsWith(":443"))) {
    host = host.replace(/:\d+$/, "");
  }
  if (!host || host.startsWith(":")) return null;
  return {
    origin: `${scheme}://${host}`,
    hostname: host.replace(/:\d+$/, ""),
    pathname: m[3] || "/",
    search: m[4] ?? "",
  };
}

/** 站点自己的路径是不是流地址：/hls/…（Node 的 HLS 反代），或者 /<流路径>/whep（HTTPS 部署下信令经反向代理与站点同域） */
function isSiteStreamPath(pathname: string): boolean {
  return pathname === "/hls" || pathname.startsWith("/hls/") || STREAM_SIGNAL_PATH.test(pathname);
}

/**
 * 这个地址是不是平台自己的流（只有平台流才带播放凭据）。
 * 与网页端 lib/play-token.ts 的 isPlatformStreamUrl 是同一套判断：
 *   - 相对的 /hls/… 路径；
 *   - 和站点同源的 /hls/…，或者 /<流路径>/whep（只认 /hls/ 的话同域的 WHEP 不带凭据 → 被拒 → 播放器静默回落 HLS）；
 *   - 跨源的 /hls/…：只在主机是 localhost / 127.0.0.1，或者路径以 ext_ / od_ / mix_ 开头时才算。
 *     第三方的 m3u8 完全可能也带 /hls/ 路径；主画面又没有固定前缀，光看地址分不清，只能按第三方处理；
 *   - 跨端口指向流服务器的 /<流路径>/whep。
 */
function isPlatformStreamUrl(url: string): boolean {
  // 相对路径：就是站点自己的
  if (url.startsWith("/") && !url.startsWith("//")) return isSiteStreamPath(url.split(/[?#]/, 1)[0]);
  const u = httpParts(url);
  if (!u) return false;
  if (u.origin === httpParts(siteOrigin())?.origin) return isSiteStreamPath(u.pathname);
  if (u.pathname.startsWith("/hls/") && (SELF_HOST.test(u.hostname) || SERVER_MANAGED_HLS.test(u.pathname))) {
    return true;
  }
  return STREAM_SIGNAL_PATH.test(u.pathname);
}

/**
 * 跨源的 /hls/ 绝对地址（上面判定为平台的那些）→ 改成当前站点源下的同一路径（查询串保留）：凭据只发给我们自己的服务器。
 * 相对路径、同源地址、非 /hls/ 地址原样。网页端是改成相对路径；App 的播放器不认相对地址，这里直接拼站点源。
 */
function sameOriginHls(url: string): string {
  if (url.startsWith("/")) return url;
  const u = httpParts(url);
  if (!u || !u.pathname.startsWith("/hls/") || u.origin === httpParts(siteOrigin())?.origin) return url;
  return `${siteOrigin()}${u.pathname}${u.search}`;
}

/**
 * 给平台自己的流地址带播放凭据（?tok=<playSid>）；第三方直链原样（凭据不外泄，它们也不认）；
 * 已带凭据的地址（推流地址带推流令牌）不重复追加。
 * 以前只看路径是不是 /hls/ 开头：第三方的 m3u8 也常常带 /hls/ 路径，我们的播放凭据就这样发给了别人的服务器。
 */
export function withPlayToken(url: string | undefined, sid: string | undefined | null): string | undefined {
  if (!url || !sid) return url;
  if (!isPlatformStreamUrl(url)) return url;
  if (/[?&]tok=/.test(url)) return url;
  const target = sameOriginHls(url);
  return `${target}${target.includes("?") ? "&" : "?"}tok=${encodeURIComponent(sid)}`;
}

/**
 * 语义上确定是平台自己的流地址（开播房的主画面、麦位、私密通话）：调用方已经确定这不是第三方直链。
 * 主画面的地址没有固定前缀，光看地址分不清是平台的还是第三方的（withPlayToken 对跨源的一律按第三方处理）；
 * 而它是服务端按后台「站点地址」拼的，主机名未必和 App 里填的服务器地址一致（域名 vs IP、http vs https）。
 * 所以这里不看主机名：是 /hls/ 就改成当前站点源下的同一路径再带凭据——凭据只发给我们自己的服务器。
 * 导入频道的地址不能走这里（第三方的 m3u8 完全可能也带 /hls/ 路径）。
 */
export function platformStreamUrl(url: string | undefined, sid: string | undefined | null): string | undefined {
  if (!url) return url;
  const parts = httpParts(url);
  return withPlayToken(parts && parts.pathname.startsWith("/hls/") ? sameOriginHls(url) : url, sid);
}
