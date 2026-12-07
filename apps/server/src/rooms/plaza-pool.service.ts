import { Injectable, Logger, OnModuleDestroy, OnModuleInit } from "@nestjs/common";
import { q } from "../common/mysql";
import { countViewersBatch } from "../common/room-store";
import { normalizePlaybackUrl } from "../tvbox/channel-dedupe";

/**
 * 广场上导入直播间的数量（用户拍板）：要保证广场上一直有这么多「能正常播放」的，
 * 不是简单截取前 50 个——哪一个不能播了就换下一个能播的上来。
 */
export const PLAZA_IMPORTED_LIMIT = 50;
/** 多久重算一次（人气、在播状态都在变） */
const REFRESH_MS = 10_000;
/** 每轮最多看这么多候选：在播且没被判死链的导入直播间，足够从中挑出 50 个 */
const CANDIDATE_LIMIT = 600;
/** 没打任何标签的导入直播间归到这个伪标签下，保证它们在广场上有入口 */
export const UNTAGGED_TAG_ID = "__untagged";

export interface PlazaTag {
  id: string;
  name: string;
  /** 这个标签下当前广场里有几个导入直播间 */
  count: number;
}

interface PoolSnapshot {
  /** 广场上的导入直播间（按人气排好的前 50 个） */
  ids: string[];
  /** 标签行：只列这些直播间身上有的标签，房间多的排前面 */
  tags: PlazaTag[];
  /** 标签 id → 这个标签下的房间 id（顺序同 ids） */
  byTag: Map<string, string[]>;
  updatedAt: number;
}

interface CandidateRow {
  id: string;
  created_at: string | number;
  last_ok_at: string | number | null;
  /** 归一化地址去重用的源播放地址（外部源房是 /hls/ext_…，每源唯一） */
  playback_url: string | null;
}

/**
 * 「广场导入直播间池」：每 10 秒从「在播、没被判死链、没被封」的导入直播间里，
 * 按人气（相同则最近恢复的在前）挑出前 50 个，并算出标签行。
 * 直播广场接口只从这个池子里取，所以广场上永远是「当前确认能播」的那些，
 * 某个不能播了下一轮就被别的补上。
 */
@Injectable()
export class PlazaPoolService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(PlazaPoolService.name);
  private timer: NodeJS.Timeout | null = null;
  private inflight: Promise<void> | null = null;
  private pool: PoolSnapshot = { ids: [], tags: [], byTag: new Map(), updatedAt: 0 };

  onModuleInit(): void {
    this.timer = setInterval(() => void this.refresh().catch(() => undefined), REFRESH_MS);
    // 不持有事件循环：进程可以正常退出
    this.timer.unref?.();
  }

  onModuleDestroy(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  snapshot(): PoolSnapshot {
    return this.pool;
  }

  /**
   * 池子超过一个周期没更新就先重算（刚启动、或定时器那一轮失败时），多个请求同时来只算一次。
   * 算失败不拦请求：拿旧的那一份（最多是人气排得旧一点），下一轮再更新。
   */
  async refreshIfNeeded(): Promise<void> {
    if (Date.now() - this.pool.updatedAt < REFRESH_MS) return;
    if (!this.inflight) {
      this.inflight = this.refresh()
        .catch((e: unknown) => {
          this.logger.warn(`广场导入直播间池重算失败（沿用上一份）: ${e instanceof Error ? e.message : String(e)}`);
        })
        .finally(() => {
          this.inflight = null;
        });
    }
    await this.inflight;
  }

  async refresh(): Promise<void> {
    // 候选：在播 + 没被判死链 + 没被封。能不能播由健康检查写进 status / last_check_failed，这里只认结果
    const rows = await q<CandidateRow>(
      `SELECT r.id, r.created_at, r.last_ok_at, r.playback_url FROM rooms r
        WHERE r.room_type = 'redirect' AND r.banned = 0 AND r.status = 'active'
          AND (r.last_check_failed = 0 OR r.last_check_failed IS NULL)
        ORDER BY r.created_at DESC LIMIT ?`,
      [CANDIDATE_LIMIT],
    );
    const counts = await countViewersBatch(rows.map((r) => r.id));
    const rank = rows
      .map((r) => ({
        id: r.id,
        url: r.playback_url ?? "",
        viewers: counts.get(r.id)?.viewerCount ?? 0,
        okAt: Number(r.last_ok_at ?? 0),
        createdAt: Number(r.created_at ?? 0),
      }))
      .sort((a, b) => b.viewers - a.viewers || b.okAt - a.okAt || b.createdAt - a.createdAt);

    // 按归一化播放地址去重（用户反馈：名字不同、同一路流的历史房间会占满广场）：
    // 同一路流只留当前排序更靠前的那一个（人气 → 最近恢复 → 创建时间）；
    // 空地址用房间 id 兜底，避免互相误并。
    const bestByUrl = new Map<string, (typeof rank)[number]>();
    for (const r of rank) {
      const key = normalizePlaybackUrl(r.url) || `room:${r.id}`;
      if (!bestByUrl.has(key)) bestByUrl.set(key, r); // rank 已排序，先出现的就是最优
    }
    const ids = [...bestByUrl.values()]
      .sort((a, b) => b.viewers - a.viewers || b.okAt - a.okAt || b.createdAt - a.createdAt)
      .slice(0, PLAZA_IMPORTED_LIMIT)
      .map((r) => r.id);

    // 这些房间身上的标签（直播间在 content_tags 里按 tvbox_channel 口径、用房间 id 记）
    const byTag = new Map<string, string[]>();
    const names = new Map<string, string>();
    if (ids.length > 0) {
      const ph = ids.map(() => "?").join(",");
      const tagRows = await q<{ contentId: string; id: string; name: string }>(
        `SELECT ct.content_id AS contentId, ct.tag_id AS id, t.name AS name
           FROM content_tags ct JOIN tags t ON t.id = ct.tag_id
          WHERE ct.content_type = 'tvbox_channel' AND ct.content_id IN (${ph})`,
        ids,
      );
      const taggedRooms = new Set<string>();
      // 按 ids 的顺序遍历，保证每个标签下的房间顺序和人气排序一致
      for (const roomId of ids) {
        for (const t of tagRows) {
          if (t.contentId !== roomId) continue;
          names.set(t.id, t.name);
          taggedRooms.add(roomId);
          const list = byTag.get(t.id) ?? [];
          list.push(roomId);
          byTag.set(t.id, list);
        }
      }
      const untagged = ids.filter((id) => !taggedRooms.has(id));
      if (untagged.length > 0) {
        names.set(UNTAGGED_TAG_ID, "未分类");
        byTag.set(UNTAGGED_TAG_ID, untagged);
      }
    }
    // 标签顺序：房间多的在前，一样多按名字，保证每次刷新顺序稳定
    const tags: PlazaTag[] = [...byTag.entries()]
      .map(([id, list]) => ({ id, name: names.get(id) ?? id, count: list.length }))
      .sort((a, b) => b.count - a.count || a.name.localeCompare(b.name, "zh-Hans-CN"));

    this.pool = { ids, tags, byTag, updatedAt: Date.now() };
  }
}
