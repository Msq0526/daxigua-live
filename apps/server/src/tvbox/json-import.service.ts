import { BadRequestException, Injectable } from "@nestjs/common";
import { ErrorCode } from "@starlive/shared";
import { BizException } from "../common/errors";
import { normalizePlaybackUrl } from "./channel-dedupe";
import { TvboxService, type TvboxIngestResult } from "./tvbox.service";

/**
 * 本地 JSON 文件导入（直播源测活脚本输出）——解析存活源后复用订阅导入管道。
 *
 * 支持两种实测格式（自动探测，见 parseLivecheckJson）：
 * - A：IPTV 测活 results.json —— {url: {kind, verdict, ...}}，
 *   kind==='m3u8' 或 verdict==='LIVE_PLAYABLE' 即存活；title 无，用 URL 路径末段
 *   （剥直播流扩展名）当名称，无路径段时回退域名。
 * - B：平台测活 streams.json + results.json 成对（两个文件字段），或 results.json 单传：
 *   存活 = results[address].l1 === 'ok'；title 取 streams 的 title（缺失回退域名），
 *   名称拼「平台名-标题」防重名；单传 results.json（缺 streams）时名称用域名。
 *
 * 管道复用：解析出 [{name,url}] 存活列表后交给 TvboxService.ingestChannels
 * （逐条预检 → 跨订阅去重 → 建房+绑标签 → 登记订阅），不复制第二份实现。
 */

/** 上传的 JSON 文件对象（multer MemoryStorage 产物切片）；字段收窄便于单测构造 */
export interface UploadedJsonFile {
  originalname?: string;
  mimetype?: string;
  size: number;
  buffer: Buffer;
}

/** 测活 JSON 格式 */
export type LivecheckFormat =
  | "iptv_results" // A：IPTV 测活 results.json
  | "streams_full" // B：streams.json + results.json 成对（或两文件合并在一个 JSON 里）
  | "streams_results_only"; // B：仅 results.json（缺 streams，名称用域名）

export interface LivecheckParseResult {
  format: LivecheckFormat;
  /** 存活列表（已过滤死链/无 results 记录条目） */
  channels: { name: string; url: string }[];
}

/** 直播流常见扩展名：剥路径末段派生名称时去掉 */
const STREAM_EXT_RE = /\.(m3u8|flv|mp4|ts)$/i;
const MAX_NAME_LEN = 64;

function isPlainObj(v: unknown): v is Record<string, unknown> {
  return !!v && typeof v === "object" && !Array.isArray(v);
}

function safeDecode(s: string): string {
  try {
    return decodeURIComponent(s);
  } catch {
    return s;
  }
}

/** 格式 A 名称规则：URL 路径末段（剥直播流扩展名）；无路径段回退域名 */
export function titleFromUrl(url: string): string {
  let host = "";
  let path = "";
  try {
    const u = new URL(url);
    host = u.hostname;
    path = u.pathname;
  } catch {
    return url.slice(0, MAX_NAME_LEN);
  }
  const segs = path.split("/").filter(Boolean);
  const last = segs.length > 0 ? safeDecode(segs[segs.length - 1]) : "";
  const base = last.replace(STREAM_EXT_RE, "").trim();
  return base || host;
}

/** 格式 B 名称规则（缺 streams / 条目缺 title）：用域名 */
export function hostFromUrl(url: string): string {
  try {
    return new URL(url).hostname;
  } catch {
    return url.slice(0, MAX_NAME_LEN);
  }
}

/** 频道名清洗：换行压空格（与订阅解析层同口径；逗号转义在出站 buildTxt 做） */
function cleanChannelName(name: string): string {
  return (name ?? "").replace(/[\r\n]+/g, " ").trim();
}

/** 格式 A 存活判定：kind==='m3u8' 或 verdict==='LIVE_PLAYABLE' */
function isAliveIptv(v: Record<string, unknown>): boolean {
  return v.kind === "m3u8" || v.verdict === "LIVE_PLAYABLE";
}

/** 格式 B 存活判定：results[address].l1 === 'ok' */
function isAliveStreams(v: Record<string, unknown>): boolean {
  return v.l1 === "ok";
}

/** 格式 A：遍历 {url: 探测结果}，过滤存活条目，名称 = 路径末段回退域名 */
function parseIptvResults(root: Record<string, unknown>): { name: string; url: string }[] {
  const out: { name: string; url: string }[] = [];
  for (const [url, v] of Object.entries(root)) {
    if (!/^https?:\/\//i.test(url)) continue;
    if (!isPlainObj(v) || !isAliveIptv(v)) continue;
    out.push({ name: cleanChannelName(titleFromUrl(url)) || hostFromUrl(url), url });
  }
  return out;
}

/**
 * 格式 B 成对：streams.json（platforms + streams）+ results.json（address→{l1}）。
 * 存活 = results[address].l1==='ok'（无 results 记录按死链处理）；名称 = 平台名-标题。
 */
function parseStreamsResults(
  streamsRoot: Record<string, unknown>,
  results: Record<string, unknown> | null,
): { name: string; url: string }[] {
  // platforms code → 显示名（stream.platform 为空值时按 code 回查）
  const platformNames = new Map<string, string>();
  if (Array.isArray(streamsRoot.platforms)) {
    for (const p of streamsRoot.platforms) {
      if (!isPlainObj(p)) continue;
      const code = typeof p.code === "string" ? p.code.trim() : "";
      const pname = typeof p.name === "string" ? p.name.trim() : "";
      if (code && pname) platformNames.set(code, pname);
    }
  }
  const out: { name: string; url: string }[] = [];
  // 按归一化地址去重：同名/不同名的同一路流（含只差签名 query）只保留首条
  const seenUrls = new Set<string>();
  for (const s of streamsRoot.streams as unknown[]) {
    if (!isPlainObj(s)) continue;
    const url = typeof s.address === "string" ? s.address.trim() : "";
    const urlKey = normalizePlaybackUrl(url);
    if (!url || !/^https?:\/\//i.test(url) || seenUrls.has(urlKey)) continue;
    // results 为 null（单传 streams.json 的放宽模式）：全部视为候选，交给预检验活
    if (results) {
      const r = results[url];
      if (!isPlainObj(r) || !isAliveStreams(r)) continue;
    }
    const rawTitle =
      typeof s.title === "string" && s.title.trim()
        ? s.title.trim()
        : hostFromUrl(url); // title 缺失 → 域名兜底
    const platformField = typeof s.platform === "string" ? s.platform.trim() : "";
    const code = typeof s.code === "string" ? s.code.trim() : "";
    const platformName = platformField || (code ? platformNames.get(code) ?? "" : "");
    const name = platformName ? `${platformName}-${rawTitle}` : rawTitle;
    seenUrls.add(urlKey);
    out.push({ name: cleanChannelName(name) || hostFromUrl(url), url });
  }
  return out;
}

/** 格式 B 单传 results.json（缺 streams）：存活过滤 + 名称用域名 */
function parseResultsOnly(results: Record<string, unknown>): { name: string; url: string }[] {
  const out: { name: string; url: string }[] = [];
  for (const [url, v] of Object.entries(results)) {
    if (!/^https?:\/\//i.test(url)) continue;
    if (!isPlainObj(v) || !isAliveStreams(v)) continue;
    out.push({ name: hostFromUrl(url), url });
  }
  return out;
}

function parseJsonText(text: string, label: string): Record<string, unknown> {
  const cleaned = text.replace(/^\uFEFF/, "").trim();
  let obj: unknown;
  try {
    obj = JSON.parse(cleaned);
  } catch {
    throw new BadRequestException(`${label}解析失败：不是有效的 JSON 文档`);
  }
  if (!isPlainObj(obj)) {
    throw new BadRequestException(`${label}结构无法识别：顶层必须是对象`);
  }
  return obj;
}

/** 采样顶层值对象的形状（大文件不必扫全） */
function sampleValueObjects(root: Record<string, unknown>, cap: number): Record<string, unknown>[] {
  const out: Record<string, unknown>[] = [];
  for (const key of Object.keys(root)) {
    const v = root[key];
    if (isPlainObj(v)) {
      out.push(v);
      if (out.length >= cap) break;
    }
  }
  return out;
}

/**
 * 自动探测并解析测活 JSON（纯函数；不可恢复的结构抛 BadRequestException → HTTP 400）：
 * 1) 顶层有 streams 数组 → B 成对（companionText = 随传的 results.json 文本；缺省时若
 *    同一文件里还合并了 url→{l1} 键值则就地取；两者皆无 → 400 提示成对上传）
 * 2) 值对象含 l1 → B 仅 results.json（名称 = 域名）
 * 3) 值对象含 kind/verdict → A IPTV results.json（名称 = 路径末段回退域名）
 * 存活过滤：A 见 isAliveIptv，B 见 isAliveStreams；输出 [{name,url}] 存活列表
 * （全 dead → channels 为空数组，由调用方转业务错误）。
 */
export function parseLivecheckJson(mainText: string, companionText?: string): LivecheckParseResult {
  const main = parseJsonText(mainText, "JSON 文件");

  if (Array.isArray(main.streams)) {
    let results: Record<string, unknown> | null = null;
    if (companionText !== undefined) {
      results = parseJsonText(companionText, "随传的测活 results.json");
    } else if (sampleValueObjects(main, 20).some((v) => "l1" in v)) {
      results = main; // 单文件合并变体：streams 数组 + url→results 键值并存
    }
    if (!results) {
      // 放宽（用户实测反馈）：只传 streams.json 也允许导入——没有测活表就把全部流
      // 当候选交给导入管道的预检（probePlayable）逐条验活，死的自然被 skipped。
      // 无 results 记录时 isAliveStreams 视为死链的规则只在「有 results 表」时生效。
      return {
        format: "streams_full",
        channels: parseStreamsResults(main, null),
        allCandidate: true,
      } as LivecheckParseResult;
    }
    return { format: "streams_full", channels: parseStreamsResults(main, results) };
  }

  const sampled = sampleValueObjects(main, 20);
  if (sampled.some((v) => "l1" in v)) {
    return { format: "streams_results_only", channels: parseResultsOnly(main) };
  }
  if (sampled.some((v) => "kind" in v || "verdict" in v)) {
    return { format: "iptv_results", channels: parseIptvResults(main) };
  }
  throw new BadRequestException(
    "JSON 结构无法识别：既不是测活 results.json（url→{kind|l1} 键值）也不是 streams.json（含 streams 数组）",
  );
}

/** 默认订阅名：上传文件名去路径去 .json（≤64 字），空回退固定名 */
export function defaultSubName(originalname: string | undefined): string {
  const base = (originalname ?? "").replace(/^.*[\\/]/, "").replace(/\.json$/i, "").trim();
  return base ? [...base].slice(0, MAX_NAME_LEN).join("") : "本地JSON导入";
}

/** 哨兵订阅标识（本地文件无 URL；tvbox_subs.sub_url 为 NOT NULL 列，列表页显示 local:// 即本地导入） */
export function localSubUrl(originalname: string | undefined): string {
  const base = (originalname ?? "").replace(/^.*[\\/]/, "").trim() || "upload.json";
  return `local://${base}`.slice(0, 512);
}

@Injectable()
export class JsonImportService {
  constructor(private readonly tvbox: TvboxService) {}

  /**
   * 上传测活 JSON → 解析存活列表 → 复用 TvboxService.ingestChannels
   * （逐条预检 5s 超时并发 8 → 跨订阅去重 → 建房+绑标签 → 登记订阅）。
   * 响应结构与 POST /api/tvbox/subs 一致（订阅行 + imported/skipped/duplicated/rooms），
   * 额外携带 format（探测到的 JSON 格式）供前端提示。
   */
  async importJson(
    userId: string,
    input: {
      file: UploadedJsonFile | undefined;
      extraFiles?: UploadedJsonFile[];
      resultsFile?: UploadedJsonFile | undefined;
      name?: string;
      tagIds?: string[];
    },
  ): Promise<TvboxIngestResult & { format: LivecheckFormat }> {
    // 多文件聚合（用户可一次选多个 json：如 streams.json + results.json 一起拖进来）：
    // file 字段本身可重复（前端 multiple），results 字段仍单文件兼容旧客户端。
    const all = [input.file, ...(input.extraFiles ?? [])].filter(
      (f): f is UploadedJsonFile =>
        !!f && Buffer.isBuffer(f.buffer) && f.size > 0,
    );
    if (all.length === 0) {
      throw new BadRequestException("缺少 JSON 文件（multipart 字段名 file）");
    }

    // 智能配对：按文件名把 streams.json 与 results.json 配成一对，其余各自独立解析。
    // 多文件合并解析（同格式去重合并 channels；配对文件用 originalname 匹配 l1 表）。
    const byName = new Map<string, UploadedJsonFile>();
    for (const f of all) {
      byName.set((f.originalname ?? "").toLowerCase(), f);
    }
    const resultsFile =
      input.resultsFile && input.resultsFile.size > 0
        ? input.resultsFile
        : all.find((f) => /results?\.json$/i.test(f.originalname ?? "")) ?? undefined;

    const merged: { name: string; url: string }[] = [];
    const formats = new Set<LivecheckFormat>();
    const consumed = new Set<UploadedJsonFile>();

    // 1) 找出所有 streams.json（含 streams 数组的），配各自的 results
    for (const f of all) {
      const text = f.buffer.toString("utf8");
      let obj: Record<string, unknown>;
      try {
        obj = JSON.parse(text.replace(/^\uFEFF/, "").trim()) as Record<string, unknown>;
      } catch {
        continue; // 坏文件由下方统一 parse 报错
      }
      if (!Array.isArray((obj as { streams?: unknown }).streams)) continue;
      // 它的 results 伴侣：显式 resultsFile / 同名 results 文件（xx_streams.json↔xx_results.json）/ 全局 results
      const fname = (f.originalname ?? "").toLowerCase();
      const base = fname.replace(/streams?\.json$/i, "");
      const paired =
        (resultsFile && !consumed.has(resultsFile) && resultsFile) ??
        (base !== fname ? byName.get(`${base}results.json`) : undefined) ??
        undefined;
      const companionText =
        paired && paired.size > 0 ? paired.buffer.toString("utf8") : undefined;
      const parsed = parseLivecheckJson(text, companionText);
      formats.add(parsed.format);
      merged.push(...parsed.channels);
      consumed.add(f);
      if (paired) consumed.add(paired);
    }

    // 2) 其余未消费文件逐个独立解析（results-only / iptv results 等）
    for (const f of all) {
      if (consumed.has(f)) continue;
      const parsed = parseLivecheckJson(f.buffer.toString("utf8"));
      formats.add(parsed.format);
      merged.push(...parsed.channels);
    }

    if (merged.length === 0) {
      throw new BizException(
        ErrorCode.INVALID_AMOUNT,
        "JSON 中没有存活源（存活过滤后剩 0 条），已取消导入",
      );
    }
    // 多文件合并时同地址去重（不同文件里重复出现的源只保留首条）。
    // 按归一化地址比较：不同名字、只差签名 query 的同一路流也只保留一条。
    const seen = new Set<string>();
    const channels = merged.filter((c) => {
      const key = normalizePlaybackUrl(c.url);
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    });

    const firstName = all[0]?.originalname ?? "";
    const name = (input.name ?? "").trim() || defaultSubName(firstName);
    const result = await this.tvbox.ingestChannels(userId, {
      name,
      subUrl: localSubUrl(firstName),
      channels,
      tagIds: input.tagIds,
      probeTimeoutMs: 5000,
    });
    const format: LivecheckFormat =
      formats.size === 1 ? [...formats][0]! : "streams_full";
    return { ...result, format };
  }
}
