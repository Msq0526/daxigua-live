import { BadRequestException, Injectable } from "@nestjs/common";
import { ErrorCode } from "@starlive/shared";
import { BizException } from "../common/errors";
import { TvboxService, type TvboxIngestResult } from "../tvbox/tvbox.service";
import { parseLivecheckJson, type LivecheckParseResult } from "../tvbox/json-import.service";
import {
  parseTvboxTxt,
  dedupeByUrl,
  probeTxtEntries,
  type TxtEntry,
} from "../tvbox/txt-import.service";
import { createVodSource } from "../vod/vod-store";

/**
 * 统一内容导入（用户拍板：单一 /api/content/import 入口）。
 *
 * 一次上传 1-4 个 .txt/.json 文件，自动识别：
 * - .json → json-import 解析（测活 results/streams 存活过滤，格式 A/B 死链在解析层被滤）
 * - .txt  → txt 解析（TVBox txt / m3u / 纯 URL 行）+ 内置探活（probePlayable 5s 并发 8 只留活的）
 * 两类共用 TvboxService.ingestChannels 管道（预检→去重→建房→绑标签→建订阅）。
 *
 * kind 归类（'live'|'vod'|'auto' 缺省 auto）：
 * - auto：按扩展名猜（.m3u8/.flv→live，.mp4/.mkv→vod）；url 级别：直播流→live，点播→vod
 * - live：走 ingestChannels 建 redirect 房（归「精彩直播」）
 * - vod：不建房，写 vod_sources（用户在「影视」页观看）
 *
 * 产物（用户拍板：上传即自动建订阅，不再让用户分别去「订阅/直链」两处传）：
 * ① 自动建订阅记录（name + local://首文件名，channelCount=导入数）
 * ② 全部频道走 ingestChannels 管道建房（房间归「精彩直播」；vod 类建点播内容不建房）
 * ③ 绑 tagIds
 */

/** 上传限制：单文件 20MB，最多 4 个（与旧 import-json / import-txt 一致） */
export const CONTENT_IMPORT_LIMITS = { fileSize: 20 * 1024 * 1024, files: 4 };

/** 单次导入频道上限（与订阅管道 candidates 上限一致） */
export const CONTENT_IMPORT_MAX_CHANNELS = 500;

/** 点播扩展名：kind 归类时按 url 路径末段判断 */
const VOD_EXT_RE = /\.(mp4|mkv|avi|mov|webm)$/i;
/** 直播扩展名（无扩展名也视为直播流——TVBox 直播源地址常无扩展名） */
const LIVE_EXT_RE = /\.(m3u8?|flv|ts)$/i;

/** 直播流常见扩展名：剥路径末段派生名称时去掉 */
const STREAM_EXT_RE = /\.(m3u8|flv|mp4|ts)$/i;
const MAX_NAME_LEN = 64;

export type ContentKind = "live" | "vod";
export type ContentKindInput = "auto" | ContentKind;

/** 上传文件对象（multer MemoryStorage 产物切片） */
export interface UploadedContentFile {
  originalname?: string;
  mimetype?: string;
  size: number;
  buffer: Buffer;
}

/** 解析后待入库条目（来源标记：json 存活过滤已做，txt 需内置探活） */
export interface ContentEntry {
  name: string;
  url: string;
  genre: string;
  /** json 解析出（格式 A/B 存活过滤已做，无需再探活） */
  fromJson: boolean;
}

/** url 级别归类：直播流(.m3u8/.flv/无扩展)→live，点播(.mp4/.mkv/.avi)→vod */
export function classifyUrl(url: string): ContentKind {
  const clean = url.split("?")[0]!.split("#")[0]!.trim();
  if (VOD_EXT_RE.test(clean)) return "vod";
  if (LIVE_EXT_RE.test(clean)) return "live";
  return "live";
}

/** 文件级别归类：auto 时按扩展名猜；显式 kind 优先 */
export function classifyKind(inputKind: ContentKindInput, url: string): ContentKind {
  if (inputKind === "live") return "live";
  if (inputKind === "vod") return "vod";
  return classifyUrl(url);
}

/** 纯 URL 命名：路径末段 → 域名 → 第N行 */
export function nameFromUrl(url: string, lineNo = 1): string {
  let host = "";
  let path = "";
  try {
    const u = new URL(url);
    host = u.hostname;
    path = u.pathname;
  } catch {
    return `第${lineNo}行`;
  }
  const segs = path.split("/").filter(Boolean);
  let last = "";
  if (segs.length > 0) {
    const raw = segs[segs.length - 1] ?? "";
    try {
      last = decodeURIComponent(raw);
    } catch {
      last = raw;
    }
    last = last.replace(STREAM_EXT_RE, "").trim();
  }
  return last || host || `第${lineNo}行`;
}

/** 默认订阅名：上传文件名去路径去扩展名（≤64 字），空回退固定名 */
export function defaultContentSubName(originalname: string | undefined): string {
  const base = (originalname ?? "").replace(/^.*[\\/]/, "").replace(/\.(txt|json)$/i, "").trim();
  return base ? [...base].slice(0, MAX_NAME_LEN).join("") : "上传导入";
}

/** 哨兵订阅标识（本地文件无 URL；tvbox_subs.sub_url 为 NOT NULL 列，列表页显示 local:// 即本地导入） */
export function localSubUrlFor(originalname: string | undefined): string {
  const base = (originalname ?? "").replace(/^.*[\\/]/, "").trim() || "upload";
  return `local://${base}`.slice(0, 512);
}

/** 统一导入响应：与旧 import-json/import-txt 同构，额外携带探活统计 + 分类计数 */
export type ContentImportResult = TvboxIngestResult & {
  /** 识别出的内容类型（live：建 redirect 房；vod：建点播内容不建房） */
  kind: ContentKind;
  /** 解析出的频道总数（去重后、探活前） */
  parsed: number;
  /** 探活存活数（= 进入导入管道的频道数） */
  alive: number;
  /** 探活失败数 */
  dead: number;
  /** vod 点播入库数（不建房，写 vod_sources） */
  vodImported: number;
  /** 自动创建的订阅记录（用户拍板：上传即建订阅） */
  subscription: { id: string; name: string; subUrl: string; channelCount: number };
};

/** 名称清洗：换行压空格 */
function cleanChannelName(name: string): string {
  return (name ?? "").replace(/[\r\n]+/g, " ").trim();
}

/** 文件扩展名判定 */
function isJsonFile(f: UploadedContentFile): boolean {
  const n = (f.originalname ?? "").toLowerCase();
  return n.endsWith(".json") || f.mimetype === "application/json";
}

function isTxtFile(f: UploadedContentFile): boolean {
  const n = (f.originalname ?? "").toLowerCase();
  return (
    n.endsWith(".txt") ||
    n.endsWith(".m3u") ||
    n.endsWith(".m3u8") ||
    /text\/plain/.test(f.mimetype ?? "")
  );
}

/**
 * 解析全部上传文件 → 候选条目。
 * .json：逐文件 parseLivecheckJson（存活过滤）；.txt：逐文件 parseTvboxTxt（全量，探活后置）。
 * 单文件解析失败跳过不阻断（全部失败由调用方转业务错误）。
 */
export function parseContentFiles(files: UploadedContentFile[]): ContentEntry[] {
  const entries: ContentEntry[] = [];

  const jsonFiles = files.filter(isJsonFile);
  const txtFiles = files.filter(isTxtFile);

  for (const f of jsonFiles) {
    const text = f.buffer.toString("utf8");
    try {
      const parsed: LivecheckParseResult = parseLivecheckJson(text);
      for (const c of parsed.channels) {
        entries.push({ name: c.name, url: c.url, genre: "", fromJson: true });
      }
    } catch {
      // 单文件解析失败跳过（不阻断整体）
    }
  }

  for (const f of txtFiles) {
    const parsed: TxtEntry[] = parseTvboxTxt(f.buffer.toString("utf8"));
    for (const e of parsed) {
      entries.push({ name: e.name, url: e.url, genre: e.genre, fromJson: false });
    }
  }

  return entries;
}

@Injectable()
export class ContentImportService {
  constructor(private readonly tvbox: TvboxService) {}

  /**
   * 统一内容导入（单一入口）：
   * 1) 校验文件（1-4 个 .txt/.json，单文件 ≤20MB）
   * 2) 解析：.json → json-import 存活过滤；.txt → txt 解析 + 内置探活
   * 3) kind 归类（auto/live/vod）
   * 4) live：全部频道走 ingestChannels 管道建房（归「精彩直播」）+ 自动建订阅
   *    vod：写 vod_sources（不建房）
   * 5) 绑 tagIds
   */
  async importContent(
    userId: string,
    input: {
      files: (UploadedContentFile | undefined)[];
      name?: string;
      kind?: ContentKindInput;
      tagIds?: string[];
    },
  ): Promise<ContentImportResult> {
    const files = (input.files ?? []).filter(
      (f): f is UploadedContentFile => !!f && Buffer.isBuffer(f.buffer) && f.size > 0,
    );
    if (files.length === 0) {
      throw new BadRequestException("缺少导入文件（multipart 字段名 file，支持 .txt / .json）");
    }
    if (files.length > 4) {
      throw new BadRequestException(`一次最多导入 4 个文件，已收到 ${files.length} 个`);
    }

    const kindInput = input.kind ?? "auto";
    const tagIds = Array.isArray(input.tagIds) ? input.tagIds : [];

    // ---- 1. 解析全部文件（json 存活过滤 + txt 全量） ----
    const entries = parseContentFiles(files);
    if (entries.length === 0) {
      throw new BizException(
        ErrorCode.INVALID_AMOUNT,
        "上传内容解析不出任何频道（支持 TVBox txt / m3u / 纯 URL 行 与 测活 results.json / streams.json）",
      );
    }

    // ---- 2. 探活：全部条目统一内置探活（txt 原始条目 + json 解析层已滤死链的存活条目）。
    // probeTxtEntries 逐条 probePlayable（5s 并发 8）只留活的；随后管道 skipProbe 避免重复预检。
    const probed = await probeTxtEntries(
      entries.map((e) => ({ name: e.name, url: e.url })),
      { timeoutMs: 5000, concurrency: 8 },
    );
    const aliveEntries = probed.alive;
    const deadCount = probed.dead.length;

    if (aliveEntries.length === 0) {
      throw new BizException(
        ErrorCode.INVALID_AMOUNT,
        `全部 ${deadCount} 条频道探活失败（不可达或无有效流），已取消导入（未写入任何频道）`,
      );
    }

    // ---- 3. 批内去重（多文件/重复行只保留首条） ----
    const deduped = dedupeByUrl(aliveEntries);
    if (deduped.length > CONTENT_IMPORT_MAX_CHANNELS) {
      throw new BizException(
        ErrorCode.INVALID_AMOUNT,
        `解析出 ${deduped.length} 条频道，超过单次上限 ${CONTENT_IMPORT_MAX_CHANNELS} 条，请拆分后分批导入`,
      );
    }

    // ---- 4. kind 归类 ----
    const liveChannels = deduped.filter((c) => classifyKind(kindInput, c.url) === "live");
    const vodChannels = deduped.filter((c) => classifyKind(kindInput, c.url) === "vod");

    // ---- 5. 名称兜底 ----
    const firstName = files[0]?.originalname ?? "";
    const name = (input.name ?? "").trim() || defaultContentSubName(firstName);
    const subUrl = localSubUrlFor(firstName);

    // ---- 6. 导入 ----
    let imported = 0;
    let skipped = deadCount;
    let duplicated = 0;
    const rooms: { id: string; title: string; status: string }[] = [];
    let vodImported = 0;
    let tvboxResult: TvboxIngestResult | null = null;

    if (liveChannels.length > 0) {
      // live：走 ingestChannels 管道建房（归「精彩直播」）。
      // 探活：txt 条目已由 probeTxtEntries 内置完成（skipProbe 避免重复预检）；
      // json 条目已在解析层存活过滤，同样传入 skipProbe（其探活已在解析层做）
      tvboxResult = await this.tvbox.ingestChannels(userId, {
        name,
        subUrl,
        channels: liveChannels.map((c) => ({ name: c.name, url: c.url })),
        tagIds,
        probeTimeoutMs: 5000,
        category: "精彩直播",
        skipProbe: true,
      });
      imported = tvboxResult.imported;
      skipped = tvboxResult.skipped;
      duplicated = tvboxResult.duplicated;
      rooms.push(...tvboxResult.rooms);
    }

    if (vodChannels.length > 0) {
      // vod：不建房，写 vod_sources（用户在「影视」页观看；会员门禁不变）
      for (const c of vodChannels) {
        try {
          await createVodSource({
            name: cleanChannelName(c.name) || nameFromUrl(c.url),
            url: c.url,
            tagIds,
          });
          vodImported += 1;
        } catch {
          // 单条失败跳过，不阻断整体
        }
      }
    }

    if (imported === 0 && vodImported === 0 && duplicated === 0) {
      throw new BizException(ErrorCode.INTERNAL, "内容全部创建失败");
    }

    // ---- 7. 自动建订阅（用户拍板：上传即建） ----
    const channelCount = imported + vodImported;
    let subscription: { id: string; name: string; subUrl: string; channelCount: number };
    if (tvboxResult) {
      // live 已由 ingestChannels 内部登记订阅行；vod 条目计入订阅 channelCount
      subscription = {
        id: tvboxResult.id,
        name: tvboxResult.name,
        subUrl: tvboxResult.subUrl,
        channelCount: tvboxResult.channelCount + vodImported,
      };
    } else {
      // vod-only：手动补登记订阅（复用 tvbox-sub-store）
      const { createTvboxSub } = await import("../tvbox/tvbox-sub-store");
      const { genId } = await import("../common/audit");
      const sub = await createTvboxSub({
        id: genId("sub_"),
        name,
        subUrl,
        channelCount: vodImported,
        createdBy: userId,
      });
      subscription = {
        id: sub.id,
        name: sub.name,
        subUrl: sub.subUrl,
        channelCount: sub.channelCount,
      };
    }

    return {
      ...(tvboxResult ?? {
        id: subscription.id,
        name: subscription.name,
        subUrl: subscription.subUrl,
        channelCount: subscription.channelCount,
        createdBy: userId,
        createdAt: Date.now(),
        imported: 0,
        skipped,
        duplicated,
        rooms,
      }),
      kind: liveChannels.length > 0 ? "live" : "vod",
      parsed: entries.length,
      alive: deduped.length,
      dead: deadCount,
      vodImported,
      subscription,
    };
  }
}
