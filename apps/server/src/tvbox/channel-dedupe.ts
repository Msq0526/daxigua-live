/**
 * TVBox 跨订阅频道去重（用户需求：多订阅上传时直播间不重复）。
 *
 * 去重维度 = 频道名归一化 + 播放地址：
 * - 归一化：去空白 / 全角转半角（NFKC）/ 小写 / 剥常见画质后缀词（频道、HD、4K、超清…），
 *   剥完为空的名字回退为「去空白小写原名」防误并（如名为「4K」的频道不会和空名相撞）。
 * - 同一归一名已存在（全局 redirect 房间口径）时：
 *   ① playback_url 完全相同 → same_url（跳过不入库，计 duplicate）
 *   ② 名同名不同址 → same_name（**更新已有房的 playback_url**——聚合站等源站
 *      地址会轮换（签名变化），同名频道以最新地址为准；旧房不删不重建）
 * - 只影响新导入，已存在的重复频道不做其他改动。
 *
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

/** 现有 redirect 房间里参与比对的字段（title + playback_url + roomId） */
export interface DedupeChannel {
  title: string;
  playbackUrl: string;
  roomId: string;
}

/**
 * 归一名 → 已入库存量的索引：key = 归一名，value = { 地址集合, url → roomId }。
 * 用于 ingestSub 在建房前比对全局 redirect 房 + 本批已入库频道。
 */
export class ChannelDedupeIndex {
  private byKey = new Map<string, Set<string>>();
  private roomIdBy = new Map<string, Map<string, string>>();

  /** 录入一条已存在的频道（历史 redirect 房 / 本批刚入库的频道共用） */
  add(title: string, playbackUrl: string, roomId?: string): void {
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
   * 判定一条可达频道是否与已入库存量重复：
   * - 同归一名 + 同地址 → { type: "same_url" }（跳过不入库，计 duplicate）
   * - 同归一名 + 不同地址 → { type: "same_name", roomId }（更新该房 playback_url，
   *   聚合站地址轮换场景以最新地址为准；无 roomId 信息时退化为跳过）
   * - 未命中 → null（新频道，允许入库）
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
