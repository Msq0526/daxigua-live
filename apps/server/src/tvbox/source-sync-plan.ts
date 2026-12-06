/**
 * 源清单 ↔ 平台里已有的内容，对比出这一轮要做什么（纯函数，不碰数据库和网络）。
 *
 * 对比口径和导入管道的去重一致：按「归一化的频道名」（channel-dedupe.ts）认同一条频道。
 *   - 本订阅里已有、名字对得上：地址一样 → 不动；地址变了 → 原地更新（房间 ID 不变，收藏不失效）；
 *   - 名字对不上、但别的订阅（或手动导入的）已经有同名频道 → 记「重复」跳过，不碰别人的房间
 *    （否则两个源各说各的地址，每轮都会互相改来改去）；
 *   - 本订阅里、源清单里已经没有的 → 移除。
 *
 * 移除保护（用户拍板）：待移除的超过现有的一半、且多于 20 个，多半是源出了问题，这一轮不删。
 * 源确实缩水了的话，管理员在后台点「确认移除」再同步一次（allowMassRemoval）就会照常移除。
 */
import { normalizeChannelName } from "./channel-dedupe";
import type { SourceEntry } from "./source-file";

export interface OwnedRoom {
  id: string;
  title: string;
  playbackUrl: string | null;
}

export interface OwnedVod {
  id: string;
  url: string;
}

export interface SourceSyncPlan {
  /** 要新建的直播间（导入前还要探活） */
  add: SourceEntry[];
  /** 同名换了地址的直播间：原地更新 */
  update: { roomId: string; url: string }[];
  /** 源清单里已经没有的直播间 */
  removeRoomIds: string[];
  /** 要新建的点播条目 */
  vodAdd: SourceEntry[];
  /** 源清单里已经没有的点播条目 */
  vodRemoveIds: string[];
  /** 没变化的直播间数 */
  kept: number;
  /** 和别的订阅（或本清单里靠前的条目）重复而跳过的条数 */
  duplicated: number;
  /** 触发了移除保护：这一轮没有移除 */
  removalHeld: boolean;
  /** 被保护拦下、没有移除的条数（removalHeld 为 false 时是 0） */
  heldCount: number;
}

/** 待移除少于这个数时，不算是「骤减」，照常移除 */
export const MASS_REMOVAL_MIN = 20;

/** 归一名；名字归一后为空的（纯符号名）退回按地址认 */
function keyOf(name: string, url: string): string {
  return normalizeChannelName(name) || `url:${url}`;
}

export function planSourceSync(input: {
  live: SourceEntry[];
  vod: SourceEntry[];
  /** 本订阅名下的直播间 */
  ownedRooms: OwnedRoom[];
  /** 不属于本订阅的其它直播间名称（判断「重复」用） */
  otherTitles: string[];
  /** 本订阅带进来的点播条目 */
  ownedVod: OwnedVod[];
  /** 平台上已有的点播地址（不限来源） */
  existingVodUrls: Set<string>;
  /** 管理员确认过源确实缩水了：不再拦「骤减」（后台「确认移除」按钮传 true） */
  allowMassRemoval?: boolean;
}): SourceSyncPlan {
  const { live, vod, ownedRooms, ownedVod, existingVodUrls } = input;
  const plan: SourceSyncPlan = {
    add: [],
    update: [],
    removeRoomIds: [],
    vodAdd: [],
    vodRemoveIds: [],
    kept: 0,
    duplicated: 0,
    removalHeld: false,
    heldCount: 0,
  };

  // 源清单按归一名去重：同名多条（「CCTV1」和「CCTV-1 HD」）以靠前的为准
  const incoming = new Map<string, SourceEntry>();
  for (const e of live) {
    const key = keyOf(e.name, e.url);
    if (incoming.has(key)) plan.duplicated += 1;
    else incoming.set(key, e);
  }

  // 本订阅名下的房间按归一名索引；同名多间时取最早的那间来对比
  const ownedByKey = new Map<string, OwnedRoom>();
  for (const r of ownedRooms) {
    const key = keyOf(r.title, r.playbackUrl ?? "");
    if (!ownedByKey.has(key)) ownedByKey.set(key, r);
  }
  const otherKeys = new Set(input.otherTitles.map((t) => normalizeChannelName(t)).filter(Boolean));

  let matched = 0;
  for (const [key, e] of incoming) {
    const own = ownedByKey.get(key);
    if (own) {
      matched += 1;
      if (own.playbackUrl === e.url) plan.kept += 1;
      else plan.update.push({ roomId: own.id, url: e.url });
      continue;
    }
    if (otherKeys.has(key)) {
      plan.duplicated += 1;
      continue;
    }
    plan.add.push(e);
  }

  // 源清单里已经没有的：归一名完全对不上的那些。同名多间里没被选来对比的、名字还在清单里的，原样保留
  const removeRoomIds = ownedRooms
    .filter((r) => !incoming.has(keyOf(r.title, r.playbackUrl ?? "")))
    .map((r) => r.id);
  // 每间房要么被对比过（matched）、要么被移除（removeRoomIds）、要么没变化
  plan.kept += ownedRooms.length - matched - removeRoomIds.length;

  // 点播按地址认
  const ownedVodUrls = new Set(ownedVod.map((o) => o.url));
  const seenVod = new Set<string>();
  for (const e of vod) {
    if (seenVod.has(e.url)) continue;
    seenVod.add(e.url);
    if (ownedVodUrls.has(e.url)) continue;
    if (existingVodUrls.has(e.url)) {
      plan.duplicated += 1;
      continue;
    }
    plan.vodAdd.push(e);
  }
  const vodRemoveIds = ownedVod.filter((o) => !seenVod.has(o.url)).map((o) => o.id);

  // 移除保护：超过现有的一半、且多于 20 个 → 这一轮不删（除非管理员确认过）
  const existing = ownedRooms.length + ownedVod.length;
  const removeCount = removeRoomIds.length + vodRemoveIds.length;
  if (!input.allowMassRemoval && removeCount > MASS_REMOVAL_MIN && removeCount * 2 > existing) {
    plan.removalHeld = true;
    plan.heldCount = removeCount;
  } else {
    plan.removeRoomIds = removeRoomIds;
    plan.vodRemoveIds = vodRemoveIds;
  }
  return plan;
}
