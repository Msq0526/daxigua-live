/**
 * 源目录里的一个文件 → 频道清单。
 *
 * 平台定时读「源目录」里的每个文件（见 source-sync.service.ts）。这里只负责把文件内容变成清单：
 *   - 格式自动识别（复用导入管道已有的解析器）：TVBox txt / M3U / 纯地址行 / TVBox config.json / 测活 JSON，
 *     同一个文件里可以混着写；
 *   - 「订阅链接」展开：文件里写的是清单地址（而不是流地址）的，拉回来再解析；
 *   - 直播 / 点播分开（与上传导入同一套判定）。
 *
 * 一个文件 = 后台「订阅源」里的一条。除拉取订阅链接外没有别的副作用。
 */

import { classifyUrl } from "../content-import/content-import.service";
import { parseLivecheckJson } from "./json-import.service";
import { browserHeaders, parseConfigJson } from "./tvbox-sub-parser";
import {
  dedupeByUrl,
  expandSubscriptionRows,
  parseTvboxTxt,
  type TxtEntry,
} from "./txt-import.service";

export type SourceFormat = "txt" | "m3u" | "config_json" | "livecheck_json" | "unknown";

/** 清单里的一条（与导入管道的 TxtEntry 同构：名称、地址、清单自带的分组） */
export interface SourceEntry extends TxtEntry {
  name: string;
  url: string;
  genre: string;
}

/** 单个源最多带多少条（与导入管道的单次上限一致；超出的截掉并在结果里说明） */
export const SOURCE_MAX_CHANNELS = 500;
/** 单个源文件最大读取字节数（5MB：清单都是文本，再大多半是放错了文件） */
export const SOURCE_MAX_BYTES = 5 * 1024 * 1024;
/** 当作订阅链接去拉时，最多读多少字节来判断是不是清单 */
const LIST_SNIFF_BYTES = 2 * 1024 * 1024;
/** 源目录里最多认多少个文件 */
export const SOURCE_MAX_FILES = 100;

/** 地址路径末段是媒体文件：它本身就是一条流，不当订阅链接去拉 */
const MEDIA_EXT_RE = /\.(m3u8|flv|ts|m4s|mp4|mkv|avi|mov|webm|mp3|m4a|aac|ogg|wav)$/i;

/** 明显不是清单的文件（图片、视频、压缩包、文档、说明），放进了源目录也不读 */
const SKIP_EXT_RE =
  /\.(png|jpe?g|gif|webp|ico|bmp|svg|mp4|mkv|mov|avi|flv|m4s|ts|m4a|mp3|aac|ogg|wav|zip|rar|7z|gz|tar|bz2|xz|pdf|docx?|xlsx?|pptx?|exe|dll|so|bin|db|sqlite|log|md)$/i;

/** 识别不出清单时抛出（调用方转成订阅行上的错误说明，不影响别的源） */
export class SourceFileError extends Error {}

/**
 * HLS 流自己的索引（直播流的 m3u8）：里面是分片地址，不是频道。
 * 按频道清单去解析会把每个分片当成一个频道，所以先认出来。
 */
function looksLikeHlsPlaylist(text: string): boolean {
  return /#EXT-X-(TARGETDURATION|MEDIA-SEQUENCE|STREAM-INF|ENDLIST)/i.test(text);
}

/**
 * 把一段文本解析成清单（纯函数）。优先级：JSON（config.json / 测活 JSON）> 文本类（TVBox txt / M3U / 纯地址行）。
 * 解析不出任何频道时 format = "unknown"、entries 为空，不抛错。
 */
export function parseSourceText(text: string): { format: SourceFormat; entries: SourceEntry[] } {
  const cleaned = text.replace(/^\uFEFF/, "").trim();
  if (!cleaned || looksLikeHlsPlaylist(cleaned)) return { format: "unknown", entries: [] };

  if (cleaned.startsWith("{") || cleaned.startsWith("[")) {
    const config = parseConfigJson(cleaned).map<SourceEntry>((c) => ({ name: c.name, url: c.url, genre: "" }));
    let livecheck: SourceEntry[] = [];
    try {
      livecheck = parseLivecheckJson(cleaned).channels.map<SourceEntry>((c) => ({ name: c.name, url: c.url, genre: "" }));
    } catch {
      /* 不是测活 JSON：交给下面的比对 */
    }
    if (livecheck.length > 0 && livecheck.length >= config.length) {
      return { format: "livecheck_json", entries: livecheck };
    }
    if (config.length > 0) return { format: "config_json", entries: config };
  }

  const entries = parseTvboxTxt(cleaned);
  if (entries.length === 0) return { format: "unknown", entries: [] };
  return { format: /#EXTINF/i.test(cleaned) ? "m3u" : "txt", entries };
}

/** 文件里「单独占一行」的地址：这种行可能是订阅链接，而不一定是流本身 */
function bareLineUrls(text: string): Set<string> {
  const out = new Set<string>();
  for (const raw of text.replace(/^\uFEFF/, "").split(/\r?\n/)) {
    const line = raw.trim();
    if (/^https?:\/\/\S+$/i.test(line)) out.add(line);
  }
  return out;
}

function pathOf(url: string): string {
  try {
    return new URL(url).pathname;
  } catch {
    return "";
  }
}

/** 最多读 maxBytes 字节的文本；超过就放弃（当它不是清单），不让一个流把内存吃光 */
async function readTextCapped(body: ReadableStream<Uint8Array> | null, maxBytes: number): Promise<string | null> {
  if (!body) return "";
  const reader = body.getReader();
  const decoder = new TextDecoder("utf-8");
  let out = "";
  let bytes = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done || !value) break;
      bytes += value.length;
      if (bytes > maxBytes) {
        await reader.cancel().catch(() => undefined);
        return null;
      }
      out += decoder.decode(value, { stream: true });
    }
    return out + decoder.decode();
  } finally {
    await reader.cancel().catch(() => undefined);
  }
}

/**
 * 把一个地址当「订阅链接」试着拉一次：回来的是清单就解析成频道，不是清单（流、图片、二进制）返回 null。
 * 只看响应类型和内容，不下载大体量的数据。
 */
export async function fetchListMaybe(url: string): Promise<SourceEntry[] | null> {
  const res = await fetch(url, {
    headers: browserHeaders(),
    redirect: "follow",
    signal: AbortSignal.timeout(20_000),
  });
  if (!res.ok) {
    void res.body?.cancel().catch(() => undefined);
    return null;
  }
  const type = (res.headers.get("content-type") || "").toLowerCase();
  if (/^(video|audio|image)\//.test(type) || /octet-stream|mpegurl/.test(type)) {
    void res.body?.cancel().catch(() => undefined);
    return null;
  }
  const text = await readTextCapped(res.body, LIST_SNIFF_BYTES);
  if (text === null) return null;
  const { entries } = parseSourceText(text);
  return entries.length > 0 ? entries : null;
}

export interface ResolvedSource {
  format: SourceFormat;
  /** 直播频道（按地址去重；带分组的名已是「分组-名称」） */
  live: SourceEntry[];
  /** 点播条目（按地址去重） */
  vod: SourceEntry[];
  /** 去重后、截断前的总条数 */
  parsed: number;
  /** 超过单源上限被截掉的条数 */
  truncated: number;
  /** 文件里以 .txt / .m3u 结尾的订阅链接里，拉取或解析失败的个数 */
  linkFailed: number;
}

/**
 * 入库用的名称：清单自带分组的拼成「分组-名称」（与上传导入同一口径：不同分组里的同名频道不会撞名）。
 * 名字为空的留空——对比和建房间时各有各的兜底。
 */
export function displayNameOf(e: Pick<SourceEntry, "name" | "genre">): string {
  const base = (e.name ?? "").replace(/[\r\n]+/g, " ").trim().slice(0, 120);
  const genre = (e.genre ?? "").replace(/[\r\n]+/g, " ").trim().slice(0, 30);
  return base && genre ? `${genre}-${base}`.slice(0, 120) : base;
}

/**
 * 把源文件内容变成最终清单：
 *   解析 → 展开 .txt / .m3u 结尾的订阅链接（导入管道已有逻辑）→ 对「单独一行、又不像是流本身」的地址
 *   再当订阅链接试拉一次 → 按地址去重 → 带分组的拼成「分组-名称」→ 分成直播 / 点播 → 截到上限。
 * `名称,地址` 写法的行一律当频道，不做试拉。
 */
export async function resolveSourceFile(
  text: string,
  deps: {
    expand?: typeof expandSubscriptionRows;
    fetchList?: (url: string) => Promise<SourceEntry[] | null>;
  } = {},
): Promise<ResolvedSource> {
  const { format, entries } = parseSourceText(text);
  const expand = await (deps.expand ?? expandSubscriptionRows)(entries);
  const merged: SourceEntry[] = [...expand.expanded];

  const bare = bareLineUrls(text);
  const fetchList = deps.fetchList ?? fetchListMaybe;
  for (const e of expand.direct) {
    // 既有订阅行展开只认 .txt / .m3u 结尾的地址；别的（订阅接口常常没有扩展名）在这里补一刀
    if (bare.has(e.url) && !MEDIA_EXT_RE.test(pathOf(e.url))) {
      const list = await fetchList(e.url).catch(() => null);
      if (list && list.length > 0) {
        merged.push(...list);
        continue;
      }
    }
    merged.push(e);
  }

  const deduped = dedupeByUrl(merged) as SourceEntry[];
  const limited = deduped.slice(0, SOURCE_MAX_CHANNELS).map((e) => ({ ...e, name: displayNameOf(e) }));
  return {
    format,
    live: limited.filter((e) => classifyUrl(e.url) === "live"),
    vod: limited.filter((e) => classifyUrl(e.url) === "vod"),
    parsed: deduped.length,
    truncated: deduped.length - limited.length,
    linkFailed: expand.subFailed.length,
  };
}

/* ---------------- 文件名约定 ---------------- */

/** 源目录里哪些文件当「源」读：隐藏文件、说明文档、明显不是文本清单的不读 */
export function isSourceFile(fileName: string): boolean {
  if (fileName.startsWith(".") || /^readme\b/i.test(fileName)) return false;
  return !SKIP_EXT_RE.test(fileName);
}

/** 文件名以 _ 开头 = 暂停这个源（不删已导入的频道） */
export function isPausedSourceFile(fileName: string): boolean {
  return fileName.startsWith("_");
}

/** 源的身份：文件名去掉开头的下划线（改不改暂停都是同一个源）；改名 = 新的源 */
export function sourceFileKey(fileName: string): string {
  return fileName.replace(/^_+/, "");
}

/** 后台里显示的订阅名：文件名去掉开头的下划线和扩展名 */
export function sourceDisplayName(fileName: string): string {
  const base = sourceFileKey(fileName).replace(/\.[^.]+$/, "").trim();
  return [...(base || sourceFileKey(fileName))].slice(0, 64).join("");
}
