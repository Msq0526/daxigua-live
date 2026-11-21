/**
 * 虎牙直播房间发现器（一键遍历自动接入的数据源）。
 *
 * 公开列表 API（curl 实测 2026-11-20，免登录/免签名，HTTP 200 直接返回 JSON）：
 *   GET https://www.huya.com/cache.php?m=LiveList&do=getLiveListByPage&tagAll=1&page=N
 *   → {status:200, message:"", data:{pageSize:120, totalPage:70, datas:[...]}}
 *
 * 实测证据（本机 curl page=1/2/3）：
 *   - 三页均返回满页 120 条（totalPage=70，深页有效）；
 *   - 条目关键字段：profileRoom=房间号（拼 https://www.huya.com/{profileRoom}），
 *     roomName=标题（多为空）、introduction=简介（标题兜底）、nick=主播名、
 *     gameFullName=分区名（如 户外/交友）、screenshot=封面图 URL。
 *   注：任务提示中的 ssid 字段在该接口现网返回里不存在，实际房间号字段是 profileRoom
 *   （实测 https://www.huya.com/{profileRoom} 即房间页）。
 *
 * 该接口本身就是「当前直播中」列表（LiveList），无需逐房间二次确认在线。
 * 所有请求带浏览器 UA + Referer（https://www.huya.com/）。
 */

const UA =
  "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Safari/537.36";

const LIST_URL = "https://www.huya.com/cache.php";

export interface DiscoveredLiveRoom {
  /** 虎牙房间号（profileRoom，拼 https://www.huya.com/{roomId}） */
  roomId: string;
  /** 标题（roomName → introduction → gameFullName 兜底） */
  title: string;
  /** 封面图 URL（screenshot） */
  cover: string;
  /** 主播名（nick） */
  owner: string;
  /** 分区名（gameFullName） */
  area: string;
}

interface ListItemRaw {
  profileRoom?: string | number;
  roomName?: string;
  introduction?: string;
  nick?: string;
  gameFullName?: string;
  screenshot?: string;
}

interface ListPayloadRaw {
  status?: number;
  data?: { datas?: ListItemRaw[]; totalPage?: number };
}

function huyaHeaders(): Record<string, string> {
  return {
    "User-Agent": UA,
    Referer: "https://www.huya.com/",
    Accept: "application/json",
  };
}

/** 带超时 + 重试的 JSON fetch：网络错 / HTTP 非 200 / JSON 解析失败 → 重试 1 次（退避 800ms） */
async function fetchJson(url: string, retries = 1, timeoutMs = 15_000): Promise<ListPayloadRaw> {
  let lastErr: unknown = new Error("unknown");
  for (let attempt = 0; attempt <= retries; attempt++) {
    try {
      const res = await fetch(url, { method: "GET", headers: huyaHeaders(), signal: AbortSignal.timeout(timeoutMs) });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      return (await res.json()) as ListPayloadRaw;
    } catch (e) {
      lastErr = e instanceof Error ? e : new Error(String(e));
      if (attempt < retries) await new Promise((r) => setTimeout(r, 800));
    }
  }
  throw lastErr instanceof Error ? lastErr : new Error(String(lastErr));
}

/** 抓单页直播列表，返回原始条目（失败抛错，由调用方跳过该页） */
async function fetchListPage(page: number): Promise<ListItemRaw[]> {
  const url = `${LIST_URL}?m=LiveList&do=getLiveListByPage&tagAll=1&page=${page}`;
  const j = await fetchJson(url);
  return Array.isArray(j.data?.datas) ? j.data!.datas! : [];
}

/** 小并发执行器：保证同时最多 limit 个 fn 在跑 */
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
 * 发现在线虎牙直播间：
 *   - 抓 cache.php LiveList 多页（默认 1 页 = 120 个候选）并按房间号去重；
 *   - 单页失败跳过（不中断整体）；
 *   - 列表本身即直播中房间，不做逐房间二次确认。
 *
 * 返回 [{roomId, title, cover, owner, area}]。
 */
export async function discoverHuyaRooms(opts: {
  pages?: number;
  concurrency?: number;
} = {}): Promise<DiscoveredLiveRoom[]> {
  const pages = Math.max(1, Math.min(opts.pages ?? 1, 50));
  const concurrency = Math.max(1, Math.min(opts.concurrency ?? 2, 5));

  const pageResults = await mapWithConcurrency(
    Array.from({ length: pages }, (_, i) => i + 1),
    concurrency,
    (page) => fetchListPage(page).catch(() => [] as ListItemRaw[]),
  );

  // 收集 + 去重（profileRoom 缺失/为 0 的条目跳过）
  const byRoom = new Map<string, ListItemRaw>();
  for (const items of pageResults) {
    for (const it of items) {
      const rid = String(it.profileRoom ?? "").trim();
      if (!rid || rid === "0") continue;
      if (!byRoom.has(rid)) byRoom.set(rid, it);
    }
  }

  return [...byRoom.entries()].map(([roomId, it]) => {
    const nick = String(it.nick ?? "").trim();
    const title =
      String(it.roomName ?? "").trim() ||
      String(it.introduction ?? "").trim() ||
      String(it.gameFullName ?? "").trim() ||
      (nick ? `${nick}的直播间` : "");
    return {
      roomId,
      title,
      cover: String(it.screenshot ?? "").trim(),
      owner: nick,
      area: String(it.gameFullName ?? "").trim(),
    };
  });
}
