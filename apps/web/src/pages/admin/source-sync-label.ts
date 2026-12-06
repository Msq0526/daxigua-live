/**
 * 订阅源定时同步的后台文案（纯函数）：源目录状态的说明、每个源上次同步结果的一句话。
 * 字段与 GET /api/tvbox/subs、GET /api/tvbox/subs/auto-sync 的返回一致。
 */

/** 一次同步的计数 */
export interface SubSyncSummary {
  format: string;
  parsed: number;
  truncated: number;
  added: number;
  updated: number;
  kept: number;
  dead: number;
  duplicated: number;
  removed: number;
  vodAdded: number;
  vodRemoved: number;
  removalHeld: boolean;
  heldCount: number;
  linkFailed: number;
  fileSig: string;
}

/** 订阅行上和定时同步有关的字段 */
export interface SubSyncFields {
  autoSync: boolean;
  syncSourceFile: string | null;
  nextSyncAt: number | null;
  lastSyncAt: number | null;
  lastSyncOk: boolean | null;
  lastSyncError: string | null;
  lastSyncSummary: SubSyncSummary | null;
}

/** 源目录状态 */
export interface SourceDirStatus {
  enabled: boolean;
  dir: string;
  exists: boolean;
  fileCount: number;
  pausedCount: number;
  intervalMinutes: number;
  lastScanAt: number | null;
  error: string | null;
}

function fmtTime(ts: number): string {
  return new Date(ts).toLocaleString("zh-CN", {
    hour12: false,
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
  });
}

/** 识别出的格式 → 中文 */
export function sourceFormatLabel(format: string): string {
  switch (format) {
    case "txt":
      return "TVBox txt";
    case "m3u":
      return "M3U";
    case "config_json":
      return "config.json";
    case "livecheck_json":
      return "测活 JSON";
    default:
      return format;
  }
}

/** 一次同步的结果，一句话：「新增 2 · 更新 1 · 移除 0 · 重复 3」；为 0 的可选项不占位置 */
export function formatSyncCounts(s: SubSyncSummary): string {
  const parts = [`新增 ${s.added}`, `更新 ${s.updated}`, `移除 ${s.removed}`, `重复 ${s.duplicated}`];
  if (s.vodAdded || s.vodRemoved) parts.push(`影视 +${s.vodAdded}/−${s.vodRemoved}`);
  if (s.dead) parts.push(`探活不过 ${s.dead}`);
  if (s.truncated) parts.push(`超上限截掉 ${s.truncated}`);
  if (s.linkFailed) parts.push(`订阅链接拉取失败 ${s.linkFailed}`);
  return parts.join(" · ");
}

/** 上次同步触发了骤减保护时，提醒管理员怎么处理 */
export function formatRemovalHeldNote(s: SubSyncSummary | null | undefined): string {
  if (!s?.removalHeld) return "";
  return `源清单比原来少了很多，这一轮没有移除（${s.heldCount} 条）。确认源确实缩水了，就点「确认移除」再同步一次。`;
}

export interface SyncLine {
  text: string;
  tone: "ok" | "bad" | "muted";
}

/** 一条订阅的同步状态一句话；不是来自源目录的返回空文本（页面不显示这一行） */
export function formatSyncLine(sub: SubSyncFields): SyncLine {
  const fromDir = sub.autoSync || !!sub.syncSourceFile || !!sub.lastSyncAt;
  if (!fromDir) return { text: "", tone: "muted" };

  if (!sub.autoSync) {
    if (sub.syncSourceFile) {
      return { text: "已暂停（文件名前面加了 _）：不再自动同步，已导入的内容保留", tone: "muted" };
    }
    return {
      text: "已停止自动同步（源文件不在源目录里了），已导入的内容保留；想清掉就点「删除」",
      tone: "muted",
    };
  }
  if (!sub.lastSyncAt) return { text: "等第一次同步…", tone: "muted" };
  if (sub.lastSyncOk === false) {
    return {
      text: `上次同步 ${fmtTime(sub.lastSyncAt)} 失败：${sub.lastSyncError ?? "原因未知"}`,
      tone: "bad",
    };
  }
  const s = sub.lastSyncSummary;
  const counts = s ? `：${formatSyncCounts(s)}` : "";
  return { text: `上次同步 ${fmtTime(sub.lastSyncAt)} 成功${counts}`, tone: "ok" };
}

/** 源目录的一句话说明（目录路径、文件数、同步间隔） */
export function describeSourceDir(st: SourceDirStatus): string {
  if (!st.enabled) return "源目录自动同步已关闭（.env 里 SOURCES_SYNC_ENABLED=false）";
  if (!st.exists) {
    return `源目录 ${st.dir} 还不存在：在服务器上建好这个目录，把源文件放进去就会自动同步`;
  }
  const files = st.fileCount === 0 ? "目前是空的，把源文件放进去就会自动同步" : `${st.fileCount} 个源文件`;
  const paused = st.pausedCount ? `（另有 ${st.pausedCount} 个暂停）` : "";
  return `源目录 ${st.dir}：${files}${paused}，每 ${st.intervalMinutes} 分钟同步一轮`;
}
