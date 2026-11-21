/**
 * 抖音直播「发现器」（降级实现）。
 *
 * 调研结论（curl 实测 2026-11-20，全部不可用，勿再尝试硬编接口）：
 *   - GET live.douyin.com/webcast/web/entrance/list/…        → {"status_code":0,"status_msg":"url doesn't match"}
 *   - GET live.douyin.com/webcast/web/partition/detail/room/… → HTTP 444 Access Denied（X-TT-System-Error: 3）
 *   - GET live.douyin.com/webcast/room/reflow/info/…          → HTTP 404 Page not found
 *   即：抖音直播间列表接口全部要求登录态 + 风控签名（X-Bogus/a_bogus + ttwid + ticket-guard WAF），
 *   匿名服务端 fetch 不可行。只有单房间页（live.douyin.com/{web_rid}）配合 stream-resolver
 *   的 ttwid 解析可走通。
 *
 * 因此本文件不提供网络遍历，discoverDouyinRooms() 恒定抛出明确错误；
 * 调用方（external.service / web 端抖音 tab）据此展示「批量粘贴直链」的降级 UI：
 *   每行一个 https://live.douyin.com/{web_rid}，逐个走 normalizeSourceUrl → 建源建房。
 */

export class DouyinDiscoveryError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "DouyinDiscoveryError";
  }
}

/** 明确降级提示文案（web 端抖音 tab 与接口 error 共用，保持一致） */
export const DOUYIN_MANUAL_HINT =
  "抖音无公开列表接口（风控限制），请用直链逐个添加：每行一个 https://live.douyin.com/{房间号}";

/** 抖音房间直链格式（web 端粘贴校验 + 批量解析用） */
export const DOUYIN_ROOM_URL_RE = /^https?:\/\/(?:live\.)?douyin\.com\/(\d+)\s*$/i;

/**
 * 恒定抛错：抖音遍历不可用（见文件头调研结论）。
 * 保留与其它平台一致的函数签名，调用方 catch 后展示降级 UI。
 */
export async function discoverDouyinRooms(_opts: {
  pages?: number;
  concurrency?: number;
} = {}): Promise<never> {
  throw new DouyinDiscoveryError(DOUYIN_MANUAL_HINT);
}

/** 从一行文本解析抖音房间直链；非直链返回 null（批量粘贴逐行调用） */
export function parseDouyinRoomUrl(line: string): { roomId: string; url: string } | null {
  const m = DOUYIN_ROOM_URL_RE.exec(line.trim());
  if (!m) return null;
  return { roomId: m[1], url: `https://live.douyin.com/${m[1]}` };
}

/** 批量粘贴文本 → 去重后的直链列表（空行/非法行跳过） */
export function parseDouyinRoomUrlBatch(text: string): Array<{ roomId: string; url: string }> {
  const seen = new Set<string>();
  const out: Array<{ roomId: string; url: string }> = [];
  for (const line of String(text ?? "").split(/\r?\n/)) {
    const parsed = parseDouyinRoomUrl(line);
    if (!parsed || seen.has(parsed.roomId)) continue;
    seen.add(parsed.roomId);
    out.push(parsed);
  }
  return out;
}
