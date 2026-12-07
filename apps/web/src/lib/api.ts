/** 外部 API 地址；留空时使用同源相对路径（由 Vite 代理转发） */
export const API_BASE = (import.meta.env.VITE_API_BASE ?? "").replace(/\/+$/, "");

export class ApiError extends Error {
  code: number;
  constructor(code: number, message: string) {
    super(message);
    this.code = code;
  }
}

interface ApiBody {
  code: number;
  message: string;
  data?: unknown;
}

/* ---------------- 服务器时间 ---------------- */
/** 本机与服务器的时间差（服务器时间 − 本机时间）。设备时钟不准时，倒计时 / 到期判断以服务器时间为准 */
let clockOffsetMs = 0;
function syncClock(res: Response) {
  const d = res.headers.get("date");
  if (!d) return;
  const server = Date.parse(d);
  if (!Number.isFinite(server)) return;
  const offset = server - Date.now();
  // Date 头精确到秒：与现有偏差不到 2 秒就不动，免得每次请求都让倒计时跳一下
  if (Math.abs(offset - clockOffsetMs) >= 2000) clockOffsetMs = offset;
}
/** 服务器当前时间（毫秒）：凡是和接口返回的时间戳比大小，都用它，不用 Date.now() */
export function serverNow(): number {
  return Date.now() + clockOffsetMs;
}

export async function api<T = unknown>(
  path: string,
  options: RequestInit = {},
): Promise<T> {
  // FormData 不能手动设 Content-Type：浏览器要自己带 multipart 的 boundary
  const isForm = typeof FormData !== "undefined" && options.body instanceof FormData;
  const res = await fetch(`${API_BASE}/api${path}`, {
    credentials: "include",
    headers: {
      ...(isForm ? {} : { "Content-Type": "application/json" }),
      ...(options.headers ?? {}),
    },
    ...options,
  });
  syncClock(res);

  let body: ApiBody;
  try {
    body = (await res.json()) as ApiBody;
  } catch {
    throw new ApiError(res.status, "网络错误");
  }
  if (body.code !== 0) {
    throw new ApiError(body.code ?? res.status, body.message ?? "请求失败");
  }
  return body.data as T;
}

export function get<T = unknown>(path: string): Promise<T> {
  return api<T>(path);
}

export function post<T = unknown>(path: string, data?: unknown): Promise<T> {
  return api<T>(path, {
    method: "POST",
    body: JSON.stringify(data ?? {}),
  });
}

/** multipart 上传（文件表单）。字段名和值由调用方拼好 */
export function postForm<T = unknown>(path: string, form: FormData): Promise<T> {
  return api<T>(path, { method: "POST", body: form });
}

export function del<T = unknown>(path: string, data?: unknown): Promise<T> {
  return api<T>(path, {
    method: "DELETE",
    body: JSON.stringify(data ?? {}),
  });
}

export function put<T = unknown>(path: string, data?: unknown): Promise<T> {
  return api<T>(path, {
    method: "PUT",
    body: JSON.stringify(data ?? {}),
  });
}

/** import-json 接口的同步/异步两种返回形态 */
export interface JsonImportResult {
  imported?: number;
  skipped?: number;
  duplicated?: number;
  taskId?: string;
}

/**
 * 通用 multipart 上传（FormData）：不要手动设 Content-Type，让浏览器自动带上 boundary。
 * api() 默认 JSON 头，这里单独走 XHR（fetch 拿不到上传进度）：cookie 同源带上，
 * onProgress 上传期间回报 0-100，上传结束（进入服务端处理）回报 null。
 */
export async function uploadMultipart<T = unknown>(
  path: string,
  form: FormData,
  onProgress?: (pct: number | null) => void,
): Promise<T> {
  return new Promise((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    xhr.open("POST", `${API_BASE}/api${path}`);
    xhr.withCredentials = true;
    xhr.upload.onprogress = (ev) => {
      if (onProgress && ev.lengthComputable && ev.total > 0) {
        onProgress(Math.min(100, Math.round((ev.loaded / ev.total) * 100)));
      }
    };
    xhr.upload.onload = () => onProgress?.(null);
    xhr.onload = () => {
      let body: { code?: number; message?: string; data?: T };
      try {
        body = JSON.parse(xhr.responseText) as { code?: number; message?: string; data?: T };
      } catch {
        reject(new ApiError(xhr.status, "网络错误"));
        return;
      }
      if (xhr.status < 200 || xhr.status >= 300 || (body.code !== undefined && body.code !== 0)) {
        reject(new ApiError(body.code ?? xhr.status, body.message ?? "请求失败"));
        return;
      }
      resolve((body.data ?? {}) as T);
    };
    xhr.onerror = () => reject(new ApiError(0, "网络错误"));
    xhr.send(form);
  });
}

/** import-json / import-txt 接口的同步/异步两种返回形态 */
export interface JsonImportResult {
  imported?: number;
  skipped?: number;
  duplicated?: number;
  taskId?: string;
}

/** import-json 的薄封装：沿用旧函数名，内部走通用 uploadMultipart */
export function uploadJsonImport(
  path: string,
  form: FormData,
  onProgress?: (pct: number | null) => void,
): Promise<JsonImportResult> {
  return uploadMultipart<JsonImportResult>(path, form, onProgress);
}

/** 统一内容导入（/api/content/import）响应：与旧 import-json/import-txt 同构，额外携带探活统计 + 分类计数 */
export interface ContentImportResult {
  /** 识别出的内容类型（live：建 redirect 房；vod：建点播内容不建房） */
  kind?: "live" | "vod";
  /** 解析出的频道总数（去重后、探活前） */
  parsed?: number;
  /** 探活存活数（= 进入导入管道的频道数） */
  alive?: number;
  /** 探活失败数 */
  dead?: number;
  /** vod 点播入库数（不建房，写 vod_sources） */
  vodImported?: number;
  imported?: number;
  skipped?: number;
  duplicated?: number;
  channelCount?: number;
  name?: string;
  /** 自动创建的订阅记录 */
  subscription?: { id: string; name: string; subUrl: string; channelCount: number };
}

/**
 * 统一内容导入（用户拍板：只留一个上传接口，直播源/点播/订阅全部并入）。
 * multipart：file（.txt/.json，1-4 个）+ name（可选）+ kind（auto/live/vod）+ tagIds（可选）。
 */
export function contentImport(
  form: FormData,
  onProgress?: (pct: number | null) => void,
): Promise<ContentImportResult> {
  return uploadMultipart<ContentImportResult>("/content/import", form, onProgress);
}
