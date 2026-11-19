/**
 * B站直播房间发现器（一键遍历自动接入的数据源）。
 *
 * 链路（免风控，实测 2026-11）：
 *   1. GET webMain/getList?platform=web&page=N   → 推荐房间列表（每页约 12 个，翻页有效）
 *   2. GET getRoomPlayInfo?room_id={rid}         → 二次确认 live_status===1（在线）
 *
 * 已知坑：
 *   - second/getList、getRoomList、getList 等接口全部被 -352 风控（cookie/buvid 绕不过），不要用；
 *   - webMain/getList 返回无 live_status，必须逐个 getRoomPlayInfo 二次确认才可信；
 *   - 偶发 -352 / 空返回：重试 2 次，退避 1s；整体带超时保护。
 */

const UA =
  "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Safari/537.36";

const LIST_URL = "https://api.live.bilibili.com/xlive/web-interface/v1/webMain/getList";
const PLAY_INFO_URL = "https://api.live.bilibili.com/xlive/web-room/v1/index/getRoomPlayInfo";

/** 浏览器 UA + Referer（B站免风控前提） */
function biliHeaders(): Record<string, string> {
  return {
    "User-Agent": UA,
    Referer: "https://live.bilibili.com",
    Accept: "application/json",
  };
}

export interface BiliDiscoveredRoom {
  /** B站直播间号（纯数字） */
  roomId: string;
  title: string;
  /** 主播名 */
  uname: string;
  /** 分区名（如 英雄联盟） */
  area: string;
}

interface ListItemRaw {
  roomid?: number | string;
  title?: string;
  uname?: string;
  area_v2_name?: string;
}

interface PlayInfoRaw {
  code?: number;
  message?: string;
  data?: { live_status?: number };
}

/** 带超时 + 重试的 fetch：网络错 / code!==0（-352 风控）/ data 缺失 → 重试（默认重试 2 次，退避 1s） */
async function fetchJson(
  url: string,
  init: RequestInit,
  retries = 2,
  timeoutMs = 15_000,
): Promise<{ code: number; message?: string; data?: unknown }> {
  let lastErr: unknown = new Error("unknown");
  for (let attempt = 0; attempt <= retries; attempt++) {
    try {
      const res = await fetch(url, { ...init, signal: AbortSignal.timeout(timeoutMs) });
      if (!res.ok) {
        lastErr = new Error(`HTTP ${res.status}`);
      } else {
        const j = (await res.json()) as { code?: number; message?: string; data?: unknown };
        if (j && typeof j === "object" && typeof j.code === "number" && j.code !== 0) {
          // -352 风控 / 其它业务错误：可重试
          lastErr = new Error(`API code=${j.code} ${j.message ?? ""}`.trim());
        } else if (j && typeof j.code === "number" && j.code === 0) {
          return { code: j.code, message: j.message, data: j.data };
        } else {
          lastErr = new Error("API 返回空/非预期结构");
        }
      }
    } catch (e) {
      lastErr = e instanceof Error ? e : new Error(String(e));
    }
    if (attempt < retries) {
      await new Promise((r) => setTimeout(r, 1000));
    }
  }
  throw lastErr instanceof Error ? lastErr : new Error(String(lastErr));
}

/** 抓单页推荐房间列表（getList），返回原始条目（含 roomid/title/uname/area_v2_name） */
async function fetchListPage(page: number): Promise<ListItemRaw[]> {
  const url = `${LIST_URL}?platform=web&page=${page}`;
  const j = await fetchJson(url, { method: "GET", headers: biliHeaders() });
  const data = (j as { data?: { recommend_room_list?: ListItemRaw[] } }).data;
  const list = Array.isArray(data?.recommend_room_list) ? data.recommend_room_list : [];
  return list;
}

/** 单房间在线确认（getRoomPlayInfo）：live_status===1 → true */
async function isRoomOnline(roomId: string): Promise<boolean> {
  const url = `${PLAY_INFO_URL}?room_id=${encodeURIComponent(roomId)}&play_url=1&mask=1&qn=0&platform=web`;
  const j = (await fetchJson(url, { method: "GET", headers: biliHeaders() })) as PlayInfoRaw;
  return Number(j.data?.live_status) === 1;
}

/** 小并发执行器：保证同时最多 limit 个 fn 在跑（避免打爆 B站接口） */
async function mapWithConcurrency<T, R>(
  items: T[],
  limit: number,
  fn: (item: T) => Promise<R>,
): Promise<R[]> {
  if (items.length === 0) return [];
  const results: R[] = new Array(items.length);
  let idx = 0;
  const worker = async () => {
    while (idx < items.length) {
      const i = idx++;
      results[i] = await fn(items[i]);
    }
  };
  const n = Math.max(1, Math.min(limit, items.length));
  await Promise.all(Array.from({ length: n }, () => worker()));
  return results;
}

/**
 * 发现在线 B站直播间：
 *   - 抓 webMain/getList 多页（默认 5 页）收集候选房间号并去重；
 *   - 对每个候选调 getRoomPlayInfo 确认 live_status===1（在线）才保留；
 *   - 失败房间/失败页跳过（不中断整体）；单房间确认失败按离线处理。
 *
 * 返回 [{roomId, title, uname, area}]，仅含确认在线的房间。
 */
export async function discoverBiliRooms(opts: {
  pages?: number;
  pageSize?: number;
  concurrency?: number;
} = {}): Promise<BiliDiscoveredRoom[]> {
  // 深页实测有效（page=50 仍返回满页 12 个）；默认 10 页 ≈ 100+ 候选（去重/在线过滤前）
  const pages = Math.max(1, Math.min(opts.pages ?? 10, 50));
  const concurrency = Math.max(1, opts.concurrency ?? 3);
  // pageSize 保留在签名中（分页语义；getList 单页数量由 B站服务端决定，前端无法控制，
  // 这里保留参数用于未来扩展/测试断言 URL 构造）。

  // 1) 并发抓页（小并发，避免 -352）
  const pageResults = await mapWithConcurrency(
    Array.from({ length: pages }, (_, i) => i + 1),
    Math.min(concurrency, pages),
    (page) => fetchListPage(page).catch(() => [] as ListItemRaw[]),
  );

  // 2) 收集 + 去重（同房间号可能出现在多页）
  const byRoom = new Map<string, ListItemRaw>();
  for (const items of pageResults) {
    for (const it of items) {
      const rid = String(it.roomid ?? "").trim();
      if (!rid) continue;
      if (!byRoom.has(rid)) byRoom.set(rid, it);
    }
  }
  const candidates = [...byRoom.entries()].map(([roomId, it]) => ({
    roomId,
    title: String(it.title ?? "").trim(),
    uname: String(it.uname ?? "").trim(),
    area: String(it.area_v2_name ?? "").trim(),
  }));
  if (candidates.length === 0) return [];

  // 3) 在线二次确认（小并发 + 失败即视为离线跳过）
  const onlineFlags = await mapWithConcurrency(
    candidates,
    concurrency,
    (c) => isRoomOnline(c.roomId).catch(() => false),
  );

  const out: BiliDiscoveredRoom[] = [];
  for (let i = 0; i < candidates.length; i++) {
    if (onlineFlags[i]) out.push(candidates[i]);
  }
  return out;
}
