/**
 * 视频库上传审计（服务端 vod_upload_events）的中文映射与详情格式化。
 * 动作码与 apps/server/src/vod-upload 中 recordUploadEvent 写入的 action 一一对应。
 */

export interface VodAuditItem {
  id: number;
  uploadId: string | null;
  vodId: string | null;
  title: string;
  fileName: string;
  action: string;
  actorId: string | null;
  actorName: string;
  actorUsername: string;
  detail: unknown | null;
  ip: string | null;
  createdAt: number;
}

export const VOD_AUDIT_ACTION_LABELS: Record<string, string> = {
  upload_create: "创建上传",
  local_import: "服务器本地导入",
  upload_complete: "上传完成，提交处理",
  upload_abort: "放弃上传",
  processing_start: "开始合并 / 处理",
  processing_ready: "处理完成并入库",
  processing_failed: "处理失败",
  dedup_rejected: "重复视频已拒绝",
  upload_update: "编辑视频信息",
  upload_delete: "删除视频",
  upload_delete_batch: "批量删除视频",
  dedup_cleanup: "查重清理删除",
  reprocess: "重新处理",
  local_source_deleted: "删除导入源文件",
  local_source_delete_failed: "删除导入源文件失败",
};

/** 上传历史筛选下拉的顺序（只列常用动作，全部映射仍可显示） */
export const VOD_AUDIT_ACTION_OPTIONS: string[] = [
  "upload_create",
  "local_import",
  "upload_complete",
  "upload_abort",
  "processing_start",
  "processing_ready",
  "processing_failed",
  "dedup_rejected",
  "upload_update",
  "upload_delete",
  "upload_delete_batch",
  "dedup_cleanup",
  "reprocess",
  "local_source_deleted",
  "local_source_delete_failed",
];

export function vodAuditActionLabel(action: string): string {
  return VOD_AUDIT_ACTION_LABELS[action] ?? action;
}

const FIELD_LABELS: Record<string, string> = {
  sourceType: "上传来源",
  sourcePath: "导入路径",
  deleteSource: "导入后删除源文件",
  ext: "格式",
  size: "原文件大小",
  fileSize: "成品大小",
  sha256: "SHA-256",
  category: "分类",
  sort: "排序",
  tagIds: "标签",
  title: "标题",
  fileName: "文件名",
  reason: "原因",
  error: "错误信息",
  filePath: "成品路径",
  durationMs: "时长",
  width: "宽",
  height: "高",
  vcodec: "视频编码",
  acodec: "音频编码",
  transcoded: "是否转码",
  changes: "修改内容",
  previousError: "上次失败原因",
  batch: "批量操作",
  keepId: "保留的视频",
  path: "路径",
  queued: "加入队列",
  skipped: "跳过数量",
  backfilled: "历史数据补录",
  vodId: "影视 ID",
  uploadedBy: "上传人 ID",
  status: "状态",
};

const HUGE = 1024 * 1024 * 1024;
const MB = 1024 * 1024;

function fmtBytes(n: number): string {
  if (n >= HUGE) return `${(n / HUGE).toFixed(n >= 10 * HUGE ? 0 : 1)}GB`;
  if (n >= MB) return `${Math.round(n / MB)}MB`;
  if (n >= 1024) return `${Math.round(n / 1024)}KB`;
  return `${n}B`;
}

function plainObject(v: unknown): v is Record<string, unknown> {
  return !!v && typeof v === "object" && !Array.isArray(v);
}

function valueText(key: string, value: unknown): string {
  if (value === null || value === undefined || value === "") return "—";
  if (typeof value === "boolean") return value ? "是" : "否";
  if (key === "sourceType") {
    if (value === "local_import") return "服务器本地导入";
    if (value === "web") return "网页上传";
  }
  if ((key === "size" || key === "fileSize") && typeof value === "number" && Number.isFinite(value)) {
    return `${fmtBytes(value)}（${value} 字节）`;
  }
  if (key === "durationMs" && typeof value === "number" && value > 0) {
    const s = Math.round(value / 1000);
    const h = Math.floor(s / 3600);
    const m = Math.floor((s % 3600) / 60);
    const ss = String(s % 60).padStart(2, "0");
    return h > 0 ? `${h}:${String(m).padStart(2, "0")}:${ss}` : `${m}:${ss}`;
  }
  if (Array.isArray(value)) {
    if (value.length === 0) return "无";
    return value.map((x) => (typeof x === "object" && x !== null ? JSON.stringify(x) : String(x))).join("、");
  }
  if (typeof value === "object") return JSON.stringify(value);
  return String(value);
}

/**
 * 把审计 detail 转成「字段: 值」中文行。changes 字段单独展开成「标题: 旧 → 新」。
 */
export function formatVodAuditDetail(detail: unknown): string[] {
  if (detail === null || detail === undefined || detail === "") return [];
  if (typeof detail === "string") return [detail];
  if (Array.isArray(detail)) {
    return detail.map((x) => (typeof x === "object" && x !== null ? JSON.stringify(x) : String(x)));
  }
  if (!plainObject(detail)) return [String(detail)];

  const out: string[] = [];
  for (const [key, value] of Object.entries(detail)) {
    if (key === "changes" && plainObject(value)) {
      for (const [field, change] of Object.entries(value)) {
        const label = FIELD_LABELS[field] ?? field;
        if (plainObject(change) && ("from" in change || "to" in change)) {
          out.push(`${label}: ${valueText(field, change.from)} → ${valueText(field, change.to)}`);
        } else {
          out.push(`${label}: ${valueText(field, change)}`);
        }
      }
      continue;
    }
    const label = FIELD_LABELS[key] ?? key;
    out.push(`${label}: ${valueText(key, value)}`);
  }
  return out;
}

/** 操作人展示：昵称 / 用户名 / ID 至少给一个 */
export function vodAuditActorText(ev: Pick<VodAuditItem, "actorId" | "actorName" | "actorUsername">): string {
  if (!ev.actorId && !ev.actorName) return "系统";
  return ev.actorName || ev.actorUsername || ev.actorId || "系统";
}
