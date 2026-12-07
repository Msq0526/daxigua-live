import { BadRequestException, Injectable } from "@nestjs/common";
import { ErrorCode } from "@starlive/shared";
import { BizException } from "../common/errors";
import { probePlayable } from "../rooms/room-health.service";
import { normalizePlaybackUrl } from "./channel-dedupe";
import { fetchSubscriptionText } from "./tvbox-sub-parser";
import { TvboxService, type TvboxIngestResult } from "./tvbox.service";

/**
 * 本地 TXT 文件导入（直播源清单）——解析 + 内置服务端探活 + 复用订阅导入管道。
 *
 * 支持三种实测格式（同一文件内可混排，见 parseTvboxTxt，移植 livecheck.py tvbox_parse 思路）：
 * - TVBox txt：「分类,#genre#」分类行 + 「名称,url」频道行（多候选「名称,别名#url#…」取第一个）
 * - m3u：#EXTINF 行最后一个逗号后是名称，其后首个非 # 行是地址
 * - 纯 URL 行：无名称，用「路径末段 → 域名 → 第N行」兜底命名
 *
 * 探活内置（用户需求：上传 txt 自动识别流并验活，只导存活源）：
 * parseTvboxTxt 出 [{name,url,genre}] → probeTxtEntries 逐条 probePlayable 深探测
 * （5s 超时并发 8；m3u8 拉索引 + 最新分片实下载 >10KB，直链 Range 头 >10KB，
 * 判定规则见 room-health.service.probePlayable）→ 只留活的 →
 * 调 TvboxService.ingestChannels（skipProbe=true，管道内不再重复预检）→
 * 跨订阅去重 → 建房+绑标签 → 登记订阅。全部探活失败 → 取消导入（不写任何数据）。
 *
 * 订阅行展开（expandSubscriptionRows）：.txt/.m3u 结尾的行是「清单的地址」而非流，
 * 拉取解析成频道后并入统一探活——iptv-org / 裸 txt 订阅地址不再被误当单条频道。
 *
 * 分类处理：有 genre 的频道名称拼「genre-name」防重名（与 json 导入的平台名前缀同模式）。
 */

/** 上传的 txt 文件对象（multer MemoryStorage 产物切片）；字段收窄便于单测构造 */
export interface UploadedTxtFile {
  originalname?: string;
  mimetype?: string;
  size: number;
  buffer: Buffer;
}

/** 解析出的原始条目（保留分类，命名拼接在入库前统一做） */
export interface TxtEntry {
  name: string;
  url: string;
  /** 所属分类（TVBox txt「分类,#genre#」行；m3u/纯 URL 行无分类为空串） */
  genre: string;
}

/** txt 订阅导入单次频道上限（与订阅管道 candidates 上限一致；超限 400，防超大清单探活拖垮请求） */
export const TXT_IMPORT_MAX_CHANNELS = 500;

/** external 直链单次导入上限：每条存活源都会启动一个 ffmpeg 拉流进程，防 CPU 打满 */
export const EXTERNAL_TXT_IMPORT_MAX = 50;

/** 频道行地址提取：url 起始到空白/逗号/井号（多候选「别名#url#别名#url」取第一个） */
const CHANNEL_URL_RE = /((?:https?|rtmps?|rsp|udp):\/\/[^\s#,]+)/i;

/** 直播流常见扩展名：纯 URL 行剥路径末段派生名称时去掉 */
const STREAM_EXT_RE = /\.(m3u8|flv|mp4|ts)$/i;
const MAX_NAME_LEN = 64;

/** 频道名清洗：换行压空格（逗号是 txt 分隔符，名称段天然不含半角逗号；全角逗号留给出站转义） */
function cleanChannelName(name: string): string {
  return (name ?? "").replace(/[\r\n]+/g, " ").trim();
}

function looksLikeStreamUrl(u: string): boolean {
  return /^(https?|rtmps?|rsp|udp):\/\//i.test(u);
}

/** 订阅清单行判定：URL 路径末段以 .txt / .m3u 结尾（.m3u8 是媒体索引不算清单）。
 *  这类行是「频道清单的地址」而非流本身——应拉取展开成频道，而不是当单条频道探活入库
 *  （旧行为把 iptv-org/裸 txt 订阅地址当频道建房，观众打开只能下载到清单文本）。 */
export function isSubscriptionUrl(url: string): boolean {
  try {
    const p = new URL(url).pathname;
    const last = p.split("/").filter(Boolean).pop() ?? "";
    return /\.(txt|m3u)$/i.test(last);
  } catch {
    return false;
  }
}

export interface SubscriptionRowFailure {
  url: string;
  reason: string;
}

export interface SubscriptionExpandResult {
  /** 非订阅行（原样保留） */
  direct: TxtEntry[];
  /** 订阅展开出的频道（清单内自带分类/名称） */
  expanded: TxtEntry[];
  /** 成功展开的订阅数 */
  subExpanded: number;
  /** 拉取/解析失败的订阅（如实报告；境外订阅多因网络不可达，可配置 HTTPS_PROXY） */
  subFailed: SubscriptionRowFailure[];
  /** 订阅内嵌套的订阅行（不递归展开，计数汇报） */
  nestedSkipped: number;
}

/**
 * 订阅行展开（深度 1，防套娃）：对 .txt/.m3u 结尾的行拉取清单内容并解析成频道，
 * 与直链行合并后统一探活入库。拉取失败（网络/404/超时）计入 subFailed 不阻断其他订阅；
 * 展开不出频道的清单（未知格式）保留原行交给探活判定。并发 4 防打爆源站。
 */
export async function expandSubscriptionRows(
  entries: TxtEntry[],
  opts?: { concurrency?: number },
): Promise<SubscriptionExpandResult> {
  const direct: TxtEntry[] = [];
  const subs: TxtEntry[] = [];
  for (const e of entries) {
    if (isSubscriptionUrl(e.url)) subs.push(e);
    else direct.push(e);
  }
  const result: SubscriptionExpandResult = {
    direct,
    expanded: [],
    subExpanded: 0,
    subFailed: [],
    nestedSkipped: 0,
  };
  const CONC = Math.max(1, Math.min(opts?.concurrency ?? 4, 8));
  let idx = 0;
  const worker = async (): Promise<void> => {
    while (idx < subs.length) {
      const my = subs[idx++]!;
      try {
        const text = await fetchSubscriptionText(my.url);
        const parsed = parseTvboxTxt(text);
        if (parsed.length === 0) {
          result.direct.push(my);
          result.subFailed.push({ url: my.url, reason: "清单内容解析不出频道" });
          continue;
        }
        result.subExpanded += 1;
        for (const ch of parsed) {
          // 清单里嵌套的订阅清单不递归展开（防套娃放大），按原样保留交给探活过滤
          if (isSubscriptionUrl(ch.url)) {
            result.nestedSkipped += 1;
            continue;
          }
          result.expanded.push({ name: ch.name, url: ch.url, genre: ch.genre });
        }
      } catch (e) {
        result.subFailed.push({
          url: my.url,
          reason: e instanceof Error ? e.message : String(e),
        });
      }
    }
  };
  await Promise.all(Array.from({ length: CONC }, worker));
  return result;
}

/** 纯 URL 行命名：URL 路径末段（剥直播流扩展名）→ 域名 → 「第N行」兜底 */
export function nameFromBareUrl(url: string, lineNo: number): string {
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

/**
 * 解析直播源 txt（纯函数；移植 livecheck.py tvbox_parse，容错约定与订阅解析一致：
 * 单行失败跳过不阻断）。逐行处理：
 * 1) 「分类,#genre#」行 → 其后条目归入该分类（直至下一个分类行）
 * 2) 「#EXTINF…」行 → 记下名称（最后一个逗号之后），其后的首个非 # 行视为地址
 * 3) 「名称,url」行 → 频道（多候选取第一个 url；名称缺失用纯 URL 行命名规则兜底）
 * 4) 其余像 URL 的裸行 → 纯 URL 行（无名称）
 */
export function parseTvboxTxt(text: string): TxtEntry[] {
  const out: TxtEntry[] = [];
  let genre = "";
  let pendingName: string | null = null;
  let pendingGenre: string | null = null;
  const lines = text.replace(/^\uFEFF/, "").split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i].trim();
    if (!line) continue;
    if (/#genre#$/i.test(line)) {
      // 分类行：剥「,#genre#」后缀与尾随逗号，作为后续条目的分类
      genre = line
        .replace(/,#genre#$/i, "")
        .replace(/,+$/, "")
        .trim();
      pendingName = null;
      continue;
    }
    if (/^#EXTINF/i.test(line)) {
      // m3u：名称 = 最后一个逗号之后的内容（属性段 tvg-name/group-title 可能含逗号）；
      // group-title 属性是站方分组（iptv-org 的 News/Movies/Sports 等）——提取给自动归类用
      const commaIdx = line.lastIndexOf(",");
      pendingName = commaIdx >= 0 ? cleanChannelName(line.slice(commaIdx + 1)) : "";
      pendingGenre = line.match(/group-title="([^"]*)"/i)?.[1]?.trim() || null;
      continue;
    }
    if (line.startsWith("#")) continue;
    if (pendingName !== null) {
      // m3u 地址行：#EXTINF 之后的首个非 # 行
      if (looksLikeStreamUrl(line)) {
        out.push({
          name: pendingName || nameFromBareUrl(line, i + 1),
          url: line,
          genre: pendingGenre || genre,
        });
      }
      pendingName = null;
      pendingGenre = null;
      continue;
    }
    const commaIdx = line.indexOf(",");
    if (commaIdx >= 0) {
      const name = cleanChannelName(line.slice(0, commaIdx));
      const m = line.slice(commaIdx + 1).match(CHANNEL_URL_RE);
      if (m?.[1]) {
        out.push({
          name: name || nameFromBareUrl(m[1], i + 1),
          url: m[1],
          genre,
        });
        continue;
      }
      // 逗号后提取不出 url（如 url 自带逗号的裸行）→ 落到下方裸行判定
    }
    if (looksLikeStreamUrl(line)) {
      // 纯 URL 行（无名称）
      out.push({ name: nameFromBareUrl(line, i + 1), url: line, genre });
    }
  }
  return out;
}

/** 入库命名：有分类的拼「genre-name」防重名（与 json 导入的平台名前缀同模式） */
export function applyGenrePrefix(entries: TxtEntry[]): { name: string; url: string }[] {
  return entries.map((e) => {
    const base = cleanChannelName(e.name) || "未命名频道";
    return { name: e.genre ? `${e.genre}-${base}` : base, url: e.url };
  });
}

export interface ProbeBatchOptions {
  /** 单条探测超时（毫秒），默认 5000 */
  timeoutMs?: number;
  /** 并发窗口，默认 8（防大清单几十条并发探测打爆源站） */
  concurrency?: number;
}

export interface ProbeBatchResult {
  alive: { name: string; url: string }[];
  dead: { name: string; url: string }[];
}

/**
 * 内置探活（分批并发）：逐条 probePlayable 深探测，只留活的。
 * 判定规则（与订阅管道预检同源 room-health.service.probePlayable）：
 * - m3u8：拉索引须含 #EXTM3U → master 跟进首个子索引 → 下载【最新】分片（直播分片滚动快，
 *   取最后一个防过期误杀），Range 前 64KB 实下载 >10KB 视为真有流（分片滚动竞态重拉一次）；
 * - mp4/flv 等直链：Range 拉头部 64KB >10KB；
 * - 4xx/5xx/超时/连接错误/不支持的协议（rtmp 等）均判死。
 */
export async function probeTxtEntries(
  channels: { name: string; url: string }[],
  opts: ProbeBatchOptions = {},
): Promise<ProbeBatchResult> {
  const timeoutMs = opts.timeoutMs ?? 5000;
  const CONC = Math.max(1, Math.min(opts.concurrency ?? 8, 16));
  const alive: { name: string; url: string }[] = [];
  const dead: { name: string; url: string }[] = [];
  for (let i = 0; i < channels.length; i += CONC) {
    const batch = channels.slice(i, i + CONC);
    const results = await Promise.all(
      batch.map(async (ch) => ({
        ch,
        ok: await probePlayable(ch.url, timeoutMs).catch(() => false),
      })),
    );
    for (const r of results) {
      (r.ok ? alive : dead).push(r.ch);
    }
  }
  return { alive, dead };
}

/** 默认订阅名：上传文件名去路径去 .txt（≤64 字），空回退固定名 */
export function defaultTxtSubName(originalname: string | undefined): string {
  const base = (originalname ?? "").replace(/^.*[\\/]/, "").replace(/\.txt$/i, "").trim();
  return base ? [...base].slice(0, MAX_NAME_LEN).join("") : "本地TXT导入";
}

/** 哨兵订阅标识（本地文件无 URL；tvbox_subs.sub_url 为 NOT NULL 列，列表页显示 local:// 即本地导入） */
export function txtSubUrl(originalname: string | undefined): string {
  const base = (originalname ?? "").replace(/^.*[\\/]/, "").trim() || "upload.txt";
  return `local://${base}`.slice(0, 512);
}

/** txt 导入响应：与 import-json 同构（订阅行 + 三计数 + rooms + format），额外携带探活统计 */
export type TxtImportResult = TvboxIngestResult & {
  format: "txt";
  /** 解析出条目数（批内 URL 去重后、探活前） */
  parsed: number;
  /** 探活存活数（= 进入导入管道的频道数） */
  alive: number;
  /** 探活失败数 */
  dead: number;
};

function toUploadedFiles(files: (UploadedTxtFile | undefined)[] | undefined): UploadedTxtFile[] {
  return (files ?? []).filter(
    (f): f is UploadedTxtFile => !!f && Buffer.isBuffer(f.buffer) && f.size > 0,
  );
}

/** 多文件聚合解析：合并全部 txt 的解析条目（BOM 容错） */
export function parseTxtFiles(files: UploadedTxtFile[]): TxtEntry[] {
  const entries: TxtEntry[] = [];
  for (const f of files) {
    entries.push(...parseTvboxTxt(f.buffer.toString("utf8")));
  }
  return entries;
}

/**
 * 批内同地址去重（多文件/重复行只保留首条）。
 * 按 normalizePlaybackUrl 归一化后比较：同一路流只换了名字/签名 query/大小写/末尾斜杠，
 * 在探活和建房前就当重复去掉（用户反馈：名字不同、内容相同的频道不要重复导入）。
 */
export function dedupeByUrl(channels: { name: string; url: string }[]): {
  name: string;
  url: string;
}[] {
  const seen = new Set<string>();
  return channels.filter((c) => {
    const key = normalizePlaybackUrl(c.url);
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

@Injectable()
export class TxtImportService {
  constructor(private readonly tvbox: TvboxService) {}

  /**
   * 上传 txt → 解析（TVBox txt/m3u/纯 URL 行）→ 内置探活（5s 并发 8，只留活的）→
   * 复用 TvboxService.ingestChannels（skipProbe：管道内不再重复预检）。
   * 响应与 import-json 同构，额外携带 parsed/alive/dead 探活统计。
   */
  async importTxt(
    userId: string,
    input: {
      files: (UploadedTxtFile | undefined)[];
      name?: string;
      tagIds?: string[];
    },
  ): Promise<TxtImportResult> {
    const files = toUploadedFiles(input.files);
    if (files.length === 0) {
      throw new BadRequestException("缺少 txt 文件（multipart 字段名 file）");
    }

    const entries = parseTxtFiles(files);
    if (entries.length === 0) {
      throw new BizException(
        ErrorCode.INVALID_AMOUNT,
        "txt 中解析不出任何频道（支持 TVBox txt / m3u / 纯 URL 行）",
      );
    }

    const channels = dedupeByUrl(applyGenrePrefix(entries));
    if (channels.length > TXT_IMPORT_MAX_CHANNELS) {
      throw new BizException(
        ErrorCode.INVALID_AMOUNT,
        `txt 解析出 ${channels.length} 条频道，超过单次上限 ${TXT_IMPORT_MAX_CHANNELS} 条，请拆分后分批导入`,
      );
    }

    // 内置探活（用户需求：上传即验活，死链不入库）；全挂 → 取消导入
    const { alive, dead } = await probeTxtEntries(channels, { timeoutMs: 5000, concurrency: 8 });
    if (alive.length === 0) {
      throw new BizException(
        ErrorCode.INVALID_AMOUNT,
        `全部 ${dead.length} 条频道探活失败（不可达或无有效流），已取消导入（未写入任何频道）`,
      );
    }

    const firstName = files[0]?.originalname ?? "";
    const name = (input.name ?? "").trim() || defaultTxtSubName(firstName);
    const result = await this.tvbox.ingestChannels(userId, {
      name,
      subUrl: txtSubUrl(firstName),
      channels: alive,
      tagIds: input.tagIds,
      skipProbe: true, // 探活已在本服务内置完成，管道内跳过重复预检
    });
    return {
      ...result,
      format: "txt",
      parsed: channels.length,
      alive: alive.length,
      dead: dead.length,
    };
  }
}
