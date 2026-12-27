import fs from "fs";
import path from "path";
import { config } from "../config/config";

/**
 * 后台上传视频：常量与纯函数（不碰数据库 / 磁盘），便于单测。
 * 唯一的例外是 binaryExists：它只读地确认一下可执行文件在不在。
 *
 * 流程：浏览器把文件切片逐个上传（见 CHUNK_SIZE）→ 服务端合并 → 用 ffprobe 看编码 →
 * 能直接播的原样保留（顶多重新封装）/ 不能的直接转成 MP4（H.264）→ 截封面 → 写入影视库并绑定标签。
 */

/** 分片大小 8MB：反向代理（Caddy / nginx）限制请求体 30MB，分片远低于它，代理配置不用动 */
export const CHUNK_SIZE = 8 * 1024 * 1024;
/** 同一管理员同时存在的「上传中」会话上限（防止分片堆着占磁盘） */
export const MAX_OPEN_SESSIONS_PER_ADMIN = 5;
/**
 * 播放地址里签名令牌的有效期（秒）。网页 <video> 和 App 播放器都不带请求头，
 * 凭据只能放在地址里（直播流的 ?tok= 同理），所以有效期给得比登录态短。
 */
export const MEDIA_TOKEN_TTL_S = 12 * 3600;
/** 上传的视频在 vod_sources.url 里的占位前缀：真实文件地址由 vod-upload 模块按需签发 */
export const LOCAL_URL_PREFIX = "local://";
/** 转码时的最高分辨率（高度，像素）；原片更小的保持不变 */
export const MAX_VIDEO_HEIGHT = 1080;

/** 后台允许收的视频扩展名；成品统一是 MP4 或 WebM，其它格式由后台转换 */
export const ALLOWED_EXTS: ReadonlySet<string> = new Set([
  "mp4",
  "m4v",
  "mov",
  "webm",
  "mkv",
  "avi",
  "flv",
  "ts",
  "mts",
  "m2ts",
  "wmv",
  "mpg",
  "mpeg",
  "3gp",
]);

/** 取扩展名（小写，不带点）；没有就返回空串 */
export function extOf(fileName: string): string {
  const m = /\.([A-Za-z0-9]{1,8})$/.exec(String(fileName ?? "").trim());
  return m ? m[1]!.toLowerCase() : "";
}

export function isAllowedExt(ext: string): boolean {
  return ALLOWED_EXTS.has(ext);
}

/** 只留文件名部分（浏览器有时会给出带路径的名字；路径永远不参与服务端的文件命名） */
export function baseNameOf(fileName: string): string {
  return String(fileName ?? "")
    .split(/[\\/]/)
    .pop()!
    .trim();
}

/** 默认标题 = 文件名去掉扩展名 */
export function titleOf(fileName: string): string {
  return baseNameOf(fileName).replace(/\.[A-Za-z0-9]{1,8}$/, "").trim();
}

/** 分片总数 */
export function chunkCount(size: number, chunkSize = CHUNK_SIZE): number {
  return size > 0 ? Math.ceil(size / chunkSize) : 0;
}

/** 第 index 片应有的字节数（最后一片可能不满）；序号越界返回 -1 */
export function chunkExpectedSize(size: number, index: number, chunkSize = CHUNK_SIZE): number {
  const n = chunkCount(size, chunkSize);
  if (!Number.isInteger(index) || index < 0 || index >= n) return -1;
  return index === n - 1 ? size - chunkSize * (n - 1) : chunkSize;
}

const MB = 1024 * 1024;
const GB = 1024 * MB;

/** 给人看的大小（服务端提示文案用） */
export function formatSize(bytes: number): string {
  const n = Number(bytes) || 0;
  if (n >= GB) return `${(n / GB).toFixed(n >= 10 * GB ? 0 : 1)}GB`;
  if (n >= MB) return `${Math.round(n / MB)}MB`;
  return `${Math.max(1, Math.round(n / 1024))}KB`;
}

/** 给人看的时长（mm:ss 或 hh:mm:ss） */
export function formatDuration(ms: number): string {
  const s = Math.max(0, Math.floor((Number(ms) || 0) / 1000));
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const ss = String(s % 60).padStart(2, "0");
  return h > 0 ? `${h}:${String(m).padStart(2, "0")}:${ss}` : `${m}:${ss}`;
}

/**
 * ffprobe 可执行文件：配置了就用配置的；否则取 ffmpeg 同目录下的 ffprobe
 * （ffmpeg 只是个裸命令名时，ffprobe 也用裸命令名，走 PATH）。
 */
export function ffprobeBin(): string {
  if (config.ffprobePath) return config.ffprobePath;
  const ff = config.ffmpegPath;
  return path.basename(ff) === ff ? "ffprobe" : path.join(path.dirname(ff), "ffprobe");
}

/**
 * 可执行文件到底在不在。按系统查找可执行文件的方式解析 bin：
 *   - 带路径分隔符 → 就是这个路径（相对路径按当前目录算，和 execvp 一致）；
 *   - 裸命令名 → 依次到 PATH 的各个目录下找（空目录项跳过）；Windows 上再按 .com / .exe 补着找。
 * 只看文件存不存在（access F_OK），不看执行权限：它只回答「是不是真的没装」。
 *
 * 为什么要它：spawn 报 ENOENT 不等于没装——资源紧张时 spawn 也可能报 ENOENT，可执行文件其实好好的。
 * 所以 spawn 报 ENOENT 之后要用它再确认一次：确认不在才当成「没装」；
 * 确认在，说明只是这次没启动起来，按「跑失败」处理（见 vod-upload-process.ts 的 probe / ffmpeg）。
 *
 * envPath 一般不传（取 process.env.PATH）；单测传一个自己拼的 PATH。
 */
export async function binaryExists(bin: string, envPath: string | undefined = process.env.PATH): Promise<boolean> {
  const name = String(bin ?? "").trim();
  if (!name) return false;
  const names = [name];
  // Windows 上 spawn 查找可执行文件时会补扩展名（ffprobe → ffprobe.com / ffprobe.exe）
  if (process.platform === "win32" && !/\.(com|exe|cmd)$/i.test(name)) names.push(`${name}.com`, `${name}.exe`);
  const dirs = /[\\/]/.test(name) ? [""] : String(envPath ?? "").split(path.delimiter).filter((d) => d !== "");
  for (const dir of dirs) {
    for (const n of names) {
      try {
        await fs.promises.access(dir ? path.join(dir, n) : n);
        return true;
      } catch {
        /* 这个位置没有，看下一个 */
      }
    }
  }
  return false;
}

/** ISO 基础媒体文件（MP4 / MOV / M4V / 3GP…）在 ffprobe 的 format_name 里会带这些名字 */
const MP4_LIKE = new Set(["mov", "mp4", "m4a", "3gp", "3g2", "mj2"]);

/** ffprobe（-print_format json -show_format -show_streams）解析出的要点 */
export interface ProbeInfo {
  /** 视频编码（h264 / hevc / vp9…）；没有视频流为空串 */
  vcodec: string;
  /** 音频编码（aac / mp3 / ac3…）；没有音频流为空串 */
  acodec: string;
  width: number;
  height: number;
  durationMs: number;
  /** 视频像素格式（yuv420p / yuv420p10le…）：取不到为空串 */
  pixFmt: string;
  /** 容器是 MP4 一族 */
  mp4Like: boolean;
  /**
   * 容器是 MKV / WebM 一族。注意 ffprobe 对 MKV 和 WebM 报的格式名是同一个（matroska,webm），
   * 所以它为真不代表就是 WebM——要看视频编码是不是 VP8 / VP9 / AV1。
   */
  webm: boolean;
}

export function parseProbe(json: unknown): ProbeInfo | null {
  const j = json as { streams?: unknown; format?: { format_name?: unknown; duration?: unknown } } | null;
  if (!j || !Array.isArray(j.streams)) return null;
  let vcodec = "";
  let acodec = "";
  let width = 0;
  let height = 0;
  let pixFmt = "";
  for (const s of j.streams as Array<Record<string, unknown>>) {
    const disposition = s.disposition as Record<string, unknown> | undefined;
    const attachedPic = Number(disposition?.attached_pic ?? 0) === 1; // 封面图会被当成视频流，跳过
    if (s.codec_type === "video" && !vcodec && !attachedPic) {
      vcodec = String(s.codec_name ?? "");
      width = Number(s.width ?? 0) || 0;
      height = Number(s.height ?? 0) || 0;
      pixFmt = String(s.pix_fmt ?? "");
    } else if (s.codec_type === "audio" && !acodec) {
      acodec = String(s.codec_name ?? "");
    }
  }
  const names = String(j.format?.format_name ?? "")
    .split(",")
    .map((x) => x.trim());
  const dur = Number(j.format?.duration);
  return {
    vcodec,
    acodec,
    width,
    height,
    durationMs: Number.isFinite(dur) ? Math.round(dur * 1000) : 0,
    pixFmt,
    mp4Like: names.some((x) => MP4_LIKE.has(x)),
    webm: names.includes("webm"),
  };
}

/**
 * MP4 的「索引在前」（moov 盒子排在 mdat 之前）：浏览器不用下载完整个文件就能边下边播、随拖随到。
 * 只看文件开头一段：先遇到 moov 就是，先遇到 mdat（或超出了读到的范围）就不是。
 */
export function isFaststart(head: Buffer): boolean {
  let off = 0;
  while (off + 8 <= head.length) {
    const type = head.toString("latin1", off + 4, off + 8);
    if (type === "moov") return true;
    if (type === "mdat") return false;
    let size = head.readUInt32BE(off);
    let headerLen = 8;
    if (size === 1) {
      if (off + 16 > head.length) return false;
      size = Number(head.readBigUInt64BE(off + 8));
      headerLen = 16;
    } else if (size === 0) {
      return false; // 一直到文件尾
    }
    if (!Number.isSafeInteger(size) || size < headerLen) return false;
    off += size;
  }
  return false;
}

export type TranscodePolicy = "auto" | "off";

/** 后台配置里的转换策略（留空 / 写错都按 auto） */
export function normalizeTranscodePolicy(raw: string | undefined | null): TranscodePolicy {
  return String(raw ?? "").trim().toLowerCase() === "off" ? "off" : "auto";
}

/**
 * 处理方式：
 *   keep         原样保留（MP4、H.264 + AAC/MP3、索引已在前）
 *   remux        只重新封装成 MP4，不重新编码（MKV / FLV / AVI 里的 H.264，或索引在文件尾的 MP4）
 *   remux-audio  视频不重新编码，只把不兼容的音频（AC3 / DTS…）转成 AAC
 *   keep-webm    WebM（VP8 / VP9 / AV1）原样保留
 *   transcode    视频重新编码成 H.264（HEVC / MPEG-4 等），最慢
 */
export type Action = "keep" | "remux" | "remux-audio" | "keep-webm" | "transcode";

export type Decision = { action: Action } | { error: string };

/** 根据探测结果与后台策略决定怎么处理；policy = off 时，需要重新编码的文件直接报错 */
export function decideAction(info: ProbeInfo | null, policy: TranscodePolicy, faststart: boolean): Decision {
  // 没有 ffprobe：判断不了，原样保留（不转换）
  if (!info) return { action: "keep" };
  const aacOk = info.acodec === "" || info.acodec === "aac" || info.acodec === "mp3";
  const unsupported = (): Decision =>
    policy === "auto"
      ? { action: "transcode" }
      : {
          error: `格式不支持（视频编码 ${info.vcodec || "未知"} / 音频编码 ${info.acodec || "无"}），后台已关闭自动转换：请先转成 MP4（H.264 + AAC）再上传`,
        };
  // VP8 / VP9 / AV1 只要是装在 MKV / WebM 里（ffprobe 对两者报的容器名相同）就原样保留——成品按 WebM 提供播放；
  // 装在 MP4 等别的容器里的少见情况按不支持的格式处理
  if (["vp8", "vp9", "av1"].includes(info.vcodec) && ["", "opus", "vorbis"].includes(info.acodec)) {
    return info.webm ? { action: "keep-webm" } : unsupported();
  }
  if (info.vcodec === "h264") {
    // 10 位 / 4:2:2 的 H.264 编码名也是 h264，但浏览器解不了：照样要重新编码
    const playable = info.pixFmt === "" || info.pixFmt === "yuv420p" || info.pixFmt === "yuvj420p";
    if (playable) {
      if (aacOk) return info.mp4Like && faststart ? { action: "keep" } : { action: "remux" };
      return policy === "auto" ? { action: "remux-audio" } : unsupported();
    }
  }
  return unsupported();
}

/** 成品的扩展名 */
export function outExtOf(action: Action): ".mp4" | ".webm" {
  return action === "keep-webm" ? ".webm" : ".mp4";
}

const FFMPEG_BASE = ["-hide_banner", "-loglevel", "error", "-nostdin", "-y"] as const;
// 只取第一路视频 + 第一路音频：MKV 里常带字幕 / 字体附件，原样搬进 MP4 会报「容器放不下」
const FIRST_TRACKS = ["-map", "0:v:0", "-map", "0:a:0?"] as const;

/** 只重新封装（不重新编码） */
export function remuxArgs(input: string, output: string): string[] {
  return [...FFMPEG_BASE, "-i", input, ...FIRST_TRACKS, "-c", "copy", "-movflags", "+faststart", output];
}

/** 视频不重新编码，音频转成 AAC */
export function remuxAudioArgs(input: string, output: string): string[] {
  return [
    ...FFMPEG_BASE,
    "-i",
    input,
    ...FIRST_TRACKS,
    "-c:v",
    "copy",
    "-c:a",
    "aac",
    "-b:a",
    "128k",
    "-movflags",
    "+faststart",
    output,
  ];
}

/** 视频重新编码成 H.264（最高 1080p，不放大）+ AAC；-progress 把进度打到标准输出 */
export function transcodeArgs(input: string, output: string): string[] {
  return [
    ...FFMPEG_BASE,
    "-i",
    input,
    ...FIRST_TRACKS,
    "-c:v",
    "libx264",
    "-preset",
    "veryfast",
    "-crf",
    "23",
    // 码率上限：移动端下行带宽有限，-crf 不设上限时高动态场景码率可能冲到很高，
    // 播放器缓冲不过来就表现为「卡」。maxrate/bufsize 让高码率段落平稳一些。
    // 可用环境变量 VOD_MAX_BITRATE（如 3000k）覆盖；留空 / 写 0 表示不限制。
    ...(vodMaxBitrate()
      ? ["-maxrate", vodMaxBitrate()!, "-bufsize", `${maxrateBufsize(vodMaxBitrate()!)}`]
      : []),
    "-pix_fmt",
    "yuv420p",
    // 滤镜表达式里的逗号要转义，否则会被当成滤镜之间的分隔符
    "-vf",
    `scale=-2:min(${MAX_VIDEO_HEIGHT}\\,ih)`,
    "-c:a",
    "aac",
    "-b:a",
    "128k",
    "-ac",
    "2",
    "-movflags",
    "+faststart",
    "-progress",
    "pipe:1",
    "-nostats",
    output,
  ];
}

/** 点播转码的码率上限（ffmpeg maxrate 格式，如 3000k）；未配置返回空串（不限制） */
function vodMaxBitrate(): string {
  const raw = String(process.env.VOD_MAX_BITRATE ?? "4000k").trim().toLowerCase();
  if (!raw || raw === "0") return "";
  // 只接受「数字 + 可选 k/m」形式，避免把脏值拼进 ffmpeg 参数列表
  return /^\d+(?:\.\d+)?[km]?$/.test(raw) ? raw : "";
}

/** 根据 maxrate 算 bufsize（约 2 倍码率）；认不出单位返回原值 */
function maxrateBufsize(rate: string): string {
  const n = parseFloat(rate);
  if (!Number.isFinite(n)) return rate;
  const unit = rate.endsWith("m") ? "m" : rate.endsWith("k") ? "k" : "";
  return `${n * 2}${unit}`;
}

/** 截一帧当封面（640 宽） */
export function thumbnailArgs(input: string, output: string, seekSec = 1): string[] {
  return [...FFMPEG_BASE, "-ss", String(Math.max(0, seekSec)), "-i", input, "-frames:v", "1", "-vf", "scale=640:-2", "-q:v", "4", output];
}

/** 从 ffmpeg -progress 的输出里取「已处理到的时长」（秒）；取不到返回 null */
export function parseOutTimeSeconds(text: string): number | null {
  const matches = [...String(text).matchAll(/^out_time=(\d+):(\d+):(\d+(?:\.\d+)?)/gm)];
  if (matches.length === 0) return null;
  const [, h, m, s] = matches[matches.length - 1]!;
  return Number(h) * 3600 + Number(m) * 60 + Number(s);
}

export { MB };

/** 视频查重清理的候选条目 */
export interface UploadDedupCandidate {
  id: string;
  title: string;
  fileName: string;
  category: string;
  size: number;
  fileSize: number | null;
  durationMs: number | null;
  status: string;
  vodId: string | null;
  cover: string | null;
  playCount: number;
  createdAt: number;
  sha256: string;
}

export interface UploadDedupGroup {
  sha256: string;
  /** 建议保留的条目：优先已入库（ready）、最早创建的那条 */
  keepId: string;
  items: UploadDedupCandidate[];
}

/**
 * 按 SHA-256 给视频分组，只返回至少 2 条的重组；
 * 每组内 ready 优先、创建时间早的优先，第一条作为建议保留项。
 */
export function groupDuplicateUploads(rows: UploadDedupCandidate[]): UploadDedupGroup[] {
  const bySha = new Map<string, UploadDedupCandidate[]>();
  for (const r of rows) {
    const sha = String(r.sha256 ?? '').trim().toLowerCase();
    if (!/^[0-9a-f]{64}$/.test(sha)) continue;
    const list = bySha.get(sha) ?? [];
    list.push(r);
    bySha.set(sha, list);
  }
  const groups: UploadDedupGroup[] = [];
  for (const [sha256, list] of bySha) {
    if (list.length < 2) continue;
    const items = [...list].sort((a, b) => {
      const sa = a.status === 'ready' ? 0 : 1;
      const sb = b.status === 'ready' ? 0 : 1;
      return sa - sb || a.createdAt - b.createdAt || a.id.localeCompare(b.id);
    });
    groups.push({ sha256, keepId: items[0]!.id, items });
  }
  return groups.sort((a, b) => b.items.length - a.items.length || a.sha256.localeCompare(b.sha256));
}
