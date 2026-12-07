/**
 * TVBox 跨订阅 / 跨导入入口的频道去重（用户需求：直播广场上不要重复的直播间）。
 *
 * 用户反馈：从直播源导入的频道名字不一样、内容却一样（同一路流被源站换了名字/签名），
 * 广场上就出现多个房间。这里按两个维度判重：
 * 1) **播放地址（全局）**：归一化后同一地址只允许存在一个 redirect 房，不管频道名是否相同。
 *    归一化见 normalizePlaybackUrl（scheme/host 小写、去 query/hash、去末尾斜杠、路径解码）。
 * 2) **频道名 + 原始地址（兼容旧逻辑）**：同一归一名已存在时：
 *    ① playback_url 完全相同 → same_url（跳过不入库，计 duplicate）
 *    ② 名同名不同址 → same_name（**更新已有房的 playback_url**——聚合站等源站
 *       地址会轮换（签名变化），同名频道以最新地址为准；旧房不删不重建）
 *
 * 注意两个维度的 URL 口径不同：
 * - 跨名判重必须忽略 query（同内容不同名字往往签名也不同）；
 * - 同名判重仍按原始地址比较：仅签名变化时走「更新已有房地址」，避免房间一直指向过期签名。
 *
 * 只影响新导入，已存在的重复频道不改动（展示侧由 rooms.service 的防御性去重兜底）。
 * 全部纯函数（无 IO），单测直接喂内存数据。
 */

/** 常见画质/包装后缀词（小写；按长度倒序剥离，防止 HD3S 类误伤仅理论存在） */
const SUFFIX_WORDS = [
  "超高清",
  "蓝光",
  "超清",
  "高清",
  "标清",
  "频道",
  "fhd",
  "hdr",
  "hhd",
  "uhd",
  "hd",
  "4k",
  "8k",
  "540p",
  "720p",
  "1080p",
  "2160p",
];

/**
 * 频道名归一化：
 * 1) NFKC（全角字母数字符号 → 半角，如 ＣＣＴＶ→CCTV、ＨＤ→HD）
 * 2) 去所有空白字符 + 小写
 * 3) 循环剥尾部后缀词（「CCTV5频道」「CCTV5 HD」「CCTV5超清」→ cctv5）
 * 4) 剥空回退为去空白小写原名（防「4K」这类纯后缀名归一成空串与全空名相撞）
 */
export function normalizeChannelName(name: string): string {
  const half = (name ?? "").normalize("NFKC").toLowerCase();
  const compact = half.replace(/\s+/g, "");
  if (!compact) return "";
  let cur = compact;
  for (;;) {
    const hit = SUFFIX_WORDS.find((w) => cur.length > w.length && cur.endsWith(w));
    if (!hit) break;
    cur = cur.slice(0, -hit.length);
  }
  return cur || compact;
}

/**
 * 播放/推流地址归一化（用户拍板：不同名字、同一路流的频道要判重）。
 *
 * 规则：
 * 1) 解析 URL：scheme + host（含端口）小写；默认端口（http:80/https:443）由 URL 解析器自动归一；
 * 2) 去 query / hash（聚合站/平台源普遍带短时效签名，签名变化不应产生新房）；
 * 3) 路径解码后比较（%E4%B8%AD 与「中」是同一路），去末尾斜杠（/a 与 /a/ 视为同一地址）；
 * 4) rtmp(s) 同样走上述规则（URL 解析器支持 rtmp 协议）；
 * 5) 无法解析的地址（极少：源站私有的非标准写法）按原字符串 trim 比较。
 *
 * 兼容：保留 userinfo（rtmp 偶尔把鉴权写在 user:pass@host），不保留 search/hash。
 */
export function normalizePlaybackUrl(url: string): string {
  const raw = (url ?? "").trim();
  if (!raw) return "";
  try {
    const u = new URL(raw);
    let path = u.pathname;
    try {
      // 路径解码后比较：编码方式不同不应被当成两路流；解码失败（坏 % 序列）保留原样
      path = decodeURIComponent(path);
    } catch {
      /* 保留原 path */
    }
    path = path.replace(/\/+$/, ""); // 去末尾斜杠（根路径 / → 空）
    const auth = u.username ? `${u.username}${u.password ? `:${u.password}` : ""}@` : "";
    return `${u.protocol.toLowerCase()}//${auth}${u.host.toLowerCase()}${path}`;
  } catch {
    // 无法解析：按原字符串 trim 比较（与旧行为一致，避免把私有的非标准地址误并）
    return raw;
  }
}

/** 现有 redirect 房间里参与比对的字段（title + playback_url + roomId） */
export interface DedupeChannel {
  title: string;
  playbackUrl: string;
  roomId: string;
}

/**
 * 已入库存量的去重索引：
 * - 名字维度：归一名 → 原始地址集合 / 地址 → roomId（保留同名签名轮换更新逻辑）
 * - 地址维度：归一化地址 → 占用它的房间集合（跨名判重，全局唯一）
 * 用于各导入入口在建房前比对全局 redirect 房 + 本批已入库频道。
 */
export class ChannelDedupeIndex {
  private byKey = new Map<string, Set<string>>();
  private roomIdBy = new Map<string, Map<string, string>>();
  /** 归一化地址 → 占用它的 roomId（空串代表「地址已占用但不知道房间 id」的防御性场景） */
  private roomsByUrl = new Map<string, Set<string>>();
  /** roomId → 当前归一化地址（同一间房换地址时把旧地址释放掉） */
  private urlByRoom = new Map<string, string>();

  /**
   * 录入一条已存在的频道（历史 redirect 房 / 本批刚入库的频道共用）。
   * 即使频道名归一后为空，地址占用关系也会登记（全局按地址判重不依赖名字）。
   */
  add(title: string, playbackUrl: string, roomId?: string): void {
    this.addUrl(playbackUrl, roomId);
    const key = normalizeChannelName(title);
    if (!key) return;
    let set = this.byKey.get(key);
    if (!set) {
      set = new Set();
      this.byKey.set(key, set);
    }
    set.add(playbackUrl);
    if (roomId) {
      let urls = this.roomIdBy.get(key);
      if (!urls) {
        urls = new Map();
        this.roomIdBy.set(key, urls);
      }
      urls.set(playbackUrl, roomId);
    }
  }

  /**
   * 只登记地址占用（没有频道名的来源：external_sources 里只有源地址）。
   * 同一间房换地址时会释放旧地址，避免它继续挡住后续频道。
   */
  addUrl(playbackUrl: string, roomId?: string): void {
    const urlKey = normalizePlaybackUrl(playbackUrl);
    if (!urlKey) return;
    if (roomId) {
      const prev = this.urlByRoom.get(roomId);
      if (prev && prev !== urlKey) {
        const old = this.roomsByUrl.get(prev);
        old?.delete(roomId);
        if (old && old.size === 0) this.roomsByUrl.delete(prev);
      }
      this.urlByRoom.set(roomId, urlKey);
    }
    let owners = this.roomsByUrl.get(urlKey);
    if (!owners) {
      owners = new Set();
      this.roomsByUrl.set(urlKey, owners);
    }
    owners.add(roomId ?? "");
  }

  /**
   * 全局按地址判重：同一归一化播放地址是否已被某个 redirect 房占用。
   * 返回占用者（无 roomId 信息时 roomId 为 undefined，但命中本身就代表「已有房占用」）。
   * 未命中返回 null（允许建房）。
   */
  matchUrl(playbackUrl: string): { roomId?: string } | null {
    const urlKey = normalizePlaybackUrl(playbackUrl);
    if (!urlKey) return null;
    const owners = this.roomsByUrl.get(urlKey);
    if (!owners || owners.size === 0) return null;
    const first = [...owners][0] ?? "";
    return { roomId: first || undefined };
  }

  /**
   * 判定一条可达频道是否与已入库存量重复：
   * - 同归一名 + 同原始地址 → { type: "same_url" }（跳过不入库，计 duplicate）
   * - 同归一名 + 不同原始地址 → { type: "same_name", roomId }（更新该房 playback_url，
   *   聚合站签名轮换场景以最新地址为准；无 roomId 信息时退化为跳过）
   * - 未命中 → null（新频道，允许入库；地址维度由调用方再调 matchUrl 判定）
   */
  match(title: string, playbackUrl: string): { type: "same_url" | "same_name"; roomId?: string } | null {
    const key = normalizeChannelName(title);
    if (!key) return null;
    const set = this.byKey.get(key);
    if (!set) return null;
    if (set.has(playbackUrl)) return { type: "same_url" };
    // 同名异址：取该归一名下任一已有房（通常一个归一名只有一个活跃房）
    let roomId: string | undefined;
    const urls = this.roomIdBy.get(key);
    if (urls && urls.size > 0) roomId = [...urls.values()][0];
    return { type: "same_name", roomId };
  }
}
