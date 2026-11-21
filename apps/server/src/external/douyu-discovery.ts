/**
 * 斗鱼直播房间发现器（一键遍历自动接入的数据源）。
 *
 * 公开列表 API（curl 实测 2026-11-20，免登录/免签名，HTTP 200 直接返回 JSON）：
 *   GET https://www.douyu.com/gapi/rkc/directory/mixList/0_0/{page}
 *   → {code:0, msg:"success", data:{rl:[...]}}
 *
 * 实测证据（本机 curl page=1/2/3）：
 *   - 三页均返回满页 120 条（data.rl），翻页有效；
 *   - 条目关键字段：rid=房间号（拼 https://www.douyu.com/{rid}）、rn=标题、
 *     nn=主播名、c2name=分区名（如 和平精英）、rs1/rs16=封面图 URL。
 *
 * 该接口本身就是「当前直播中」列表，无需逐房间二次确认在线。
 * 所有请求带浏览器 UA + Referer（https://www.douyu.com/）。
 */

const UA =
  "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Safari/537.36";

/** mixList/0_0/N：0_0 = 全部分区混合列表，N 从 1 开始 */
const LIST_URL = "https://www.douyu.com/gapi/rkc/directory/mixList/0_0";

export interface DiscoveredLiveRoom {
  /** 斗鱼房间号（rid，拼 https://www.douyu.com/{roomId}） */
  roomId: string;
  /** 标题（rn） */
  title: string;
  /** 封面图 URL（rs1） */
  cover: string;
  /** 主播名（nn） */
  owner: string;
  /** 分区名（c2name） */
  area: string;
}

interface ListItemRaw {
  rid?: number | string;
  rn?: string;
  nn?: string;
  c2name?: string;
  rs1?: string;
  /** type=1 为普通直播房间（其它类型跳过） */
  type?: number;
}

interface ListPayloadRaw {
  code?: number;
  msg?: string;
  data?: { rl?: ListItemRaw[] };
}

function douyuHeaders(): Record<string, string> {
  return {
    "User-Agent": UA,
    Referer: "https://www.douyu.com/",
    Accept: "application/json",
  };
}

/** 带超时 + 重试的 JSON fetch：网络错 / HTTP 非 200 / code!==0 / JSON 解析失败 → 重试 1 次（退避 800ms） */
async function fetchJson(url: string, retries = 1, timeoutMs = 15_000): Promise<ListPayloadRaw> {
  let lastErr: unknown = new Error("unknown");
  for (let attempt = 0; attempt <= retries; attempt++) {
    try {
      const res = await fetch(url, { method: "GET", headers: douyuHeaders(), signal: AbortSignal.timeout(timeoutMs) });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const j = (await res.json()) as ListPayloadRaw;
      if (j && typeof j.code === "number" && j.code !== 0) {
        throw new Error(`API code=${j.code} ${j.msg ?? ""}`.trim());
      }
      return j;
    } catch (e) {
      lastErr = e instanceof Error ? e : new Error(String(e));
      if (attempt < retries) await new Promise((r) => setTimeout(r, 800));
    }
  }
  throw lastErr instanceof Error ? lastErr : new Error(String(lastErr));
}

/** 抓单页直播列表，返回原始条目（失败抛错，由调用方跳过该页） */
async function fetchListPage(page: number): Promise<ListItemRaw[]> {
  const url = `${LIST_URL}/${page}`;
  const j = await fetchJson(url);
  return Array.isArray(j.data?.rl) ? j.data!.rl! : [];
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
 * 发现在线斗鱼直播间：
 *   - 抓 mixList 多页（默认 1 页 = 120 个候选）并按房间号去重；
 *   - 单页失败跳过（不中断整体）；
 *   - 列表本身即直播中房间，不做逐房间二次确认。
 *
 * 返回 [{roomId, title, cover, owner, area}]。
 */
export async function discoverDouyuRooms(opts: {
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

  // 收集 + 去重（rid 缺失/非直播房间跳过）
  const byRoom = new Map<string, ListItemRaw>();
  for (const items of pageResults) {
    for (const it of items) {
      const rid = String(it.rid ?? "").trim();
      if (!rid || rid === "0") continue;
      if (typeof it.type === "number" && it.type !== 1) continue;
      if (!byRoom.has(rid)) byRoom.set(rid, it);
    }
  }

  return [...byRoom.entries()].map(([roomId, it]) => {
    const nn = String(it.nn ?? "").trim();
    return {
      roomId,
      title: String(it.rn ?? "").trim() || (nn ? `${nn}的直播间` : ""),
      cover: String(it.rs1 ?? "").trim(),
      owner: nn,
      area: String(it.c2name ?? "").trim(),
    };
  });
}
