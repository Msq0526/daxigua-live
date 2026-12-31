import { Injectable } from "@nestjs/common";
import {
  ErrorCode,
  type RankPeriod,
  type RoomRankRow,
  type UserRankRow,
  type VipRankRow,
} from "@starlive/shared";
import { cached } from "../common/cache";
import { BizException } from "../common/errors";
import { q } from "../common/mysql";
import { countViewersBatch } from "../common/room-store";
import { getUsersByIds } from "../common/user-store";

/** 榜单长度上限 */
const RANK_LIMIT = 50;
/** 榜单进程内缓存：聚合查询较重（全表 SUM/JOIN），60s 缓存足够新鲜 */
const RANK_TTL_MS = 60_000;

const PERIODS: RankPeriod[] = ["day", "week", "all"];
const PERIOD_WINDOW_MS: Record<Exclude<RankPeriod, "all">, number> = {
  day: 24 * 3600 * 1000,
  week: 7 * 24 * 3600 * 1000,
};

/** period 参数容错：非法值按 all 处理 */
function parsePeriod(raw: string | undefined): RankPeriod {
  return PERIODS.includes(raw as RankPeriod) ? (raw as RankPeriod) : "all";
}

/** period → 查询起始时间（ms）；all 返回 0 表示不加水印 */
function periodStart(period: RankPeriod): number {
  if (period === "all") return 0;
  return Date.now() - PERIOD_WINDOW_MS[period];
}

/** metric 参数容错 */
function parseRoomMetric(raw: string | undefined): "viewers" | "gifts" {
  return raw === "viewers" ? "viewers" : "gifts";
}

function parseUserMetric(raw: string | undefined): "coins_spent" | "gifts_received" {
  return raw === "coins_spent" ? "coins_spent" : "gifts_received";
}

@Injectable()
export class RankService {
  /**
   * GET /rank/rooms?metric=viewers|gifts&period=day|week|all
   * viewers：Redis 在线人数 zset 实时聚合（countViewersBatch 一次往返）；
   * gifts：wallet_transactions type='gift_send' 按 ref_id 维度 SUM(ABS(amount))
   * （ref_id 前缀 rw_ → 礼物记录 id，房间归属查 Redis reward 记录）。
   */
  async roomRank(metricRaw: string | undefined, periodRaw: string | undefined): Promise<RoomRankRow[]> {
    const metric = parseRoomMetric(metricRaw);
    const period = parsePeriod(periodRaw);

    if (metric === "viewers") {
      return cached(`rank:rooms:viewers:${period}`, 10_000, () => this.roomViewersRank());
    }
    return cached(`rank:rooms:gifts:${period}`, RANK_TTL_MS, () =>
      this.roomGiftsRank(periodStart(period)),
    );
  }

  /** 在线人数榜：取公开房间快照，批量拉 Redis zset 在线数（-viewers 榜不看时间窗，实时值） */
  private async roomViewersRank(): Promise<RoomRankRow[]> {
    const rooms = await q<{
      id: string;
      title: string;
      owner_id: string;
      owner_name: string | null;
    }>(
      `SELECT r.id, r.title, r.owner_id, u.name AS owner_name
         FROM rooms r LEFT JOIN users u ON u.id = r.owner_id
        WHERE r.banned = 0
        ORDER BY r.created_at DESC
        LIMIT 200`,
    );
    if (rooms.length === 0) return [];

    const counts = await countViewersBatch(rooms.map((rm) => rm.id));
    const rows: RoomRankRow[] = rooms.flatMap((rm) => {
      const c = counts.get(rm.id);
      return c && c.viewerCount > 0
        ? [
            {
              roomId: rm.id,
              title: rm.title,
              ownerName: rm.owner_name ?? rm.owner_id,
              metricValue: c.viewerCount,
            },
          ]
        : [];
    });
    rows.sort((a, b) => b.metricValue - a.metricValue);
    return rows.slice(0, RANK_LIMIT);
  }

  /** 礼物榜：gift_send 按 ref_id 聚合；ref_id=rewardId，房间归属写进了 ref_id 前缀？不——rewardId 不含房间，
   *  归属信息在 Redis reward:record:{id}.roomId。为避免 N 次 Redis 读，聚合后批量 hgetall。 */
  private async roomGiftsRank(since: number): Promise<RoomRankRow[]> {
    const sinceClause = since > 0 ? "AND created_at >= ?" : "";
    const rows = await q<{ ref_id: string | null; total: string | number }>(
      `SELECT ref_id, SUM(ABS(amount)) AS total
         FROM wallet_transactions
        WHERE type = 'gift_send' ${sinceClause}
          AND ref_id IS NOT NULL
        GROUP BY ref_id
        ORDER BY total DESC
        LIMIT ?`,
      since > 0 ? [since, RANK_LIMIT] : [RANK_LIMIT],
    );

    if (rows.length === 0) return [];

    // rewardId → roomId（reward:record:{id} hash 的 roomId 字段；缺失的奖励记丢弃）
    const { redisPipeline } = await import("../common/redis");
    const { Keys } = await import("@starlive/shared");
    const recordKeys = rows.filter((r) => r.ref_id).map((r) => Keys.rewardRecord(String(r.ref_id)));
    const recordValues = await redisPipeline<Record<string, string>>((p) => {
      for (const key of recordKeys) p.hgetall(key);
    });
    const roomIdByReward = new Map<string, string>();
    recordValues.forEach((rec, i) => {
      const roomId = rec?.roomId;
      const refId = rows[i]?.ref_id;
      if (roomId && refId) roomIdByReward.set(String(refId), roomId);
    });

    // 同一房间的多笔礼物合并；礼物记录已丢失的奖励无法归属房间，按规则丢弃
    const byRoom = new Map<string, number>();
    for (const r of rows) {
      if (!r.ref_id) continue;
      const roomId = roomIdByReward.get(String(r.ref_id));
      if (!roomId) continue;
      byRoom.set(roomId, (byRoom.get(roomId) ?? 0) + Number(r.total));
    }

    const roomIds = [...byRoom.keys()];
    if (roomIds.length === 0) return [];

    const roomRows = await q<{ id: string; title: string; owner_name: string | null }>(
      `SELECT r.id, r.title, r.owner_id, u.name AS owner_name
         FROM rooms r LEFT JOIN users u ON u.id = r.owner_id
        WHERE r.id IN (${roomIds.map(() => "?").join(",")})`,
      roomIds,
    );
    const meta = new Map(roomRows.map((rm) => [rm.id, rm]));

    const out: RoomRankRow[] = roomIds.flatMap((roomId) => {
      const m = meta.get(roomId);
      if (!m) return [];
      return [
        {
          roomId,
          title: m.title,
          ownerName: m.owner_name ?? "",
          metricValue: byRoom.get(roomId) ?? 0,
        },
      ];
    });
    out.sort((a, b) => b.metricValue - a.metricValue);
    return out.slice(0, RANK_LIMIT);
  }

  /**
   * GET /rank/users?metric=coins_spent|gifts_received&period=day|week|all
   * coins_spent：gift_send 负金额 SUM 取绝对值 = 消费榜；
   * gifts_received：gift_receive 正金额 SUM = 收礼榜。
   */
  async userRank(
    metricRaw: string | undefined,
    periodRaw: string | undefined,
  ): Promise<UserRankRow[]> {
    const metric = parseUserMetric(metricRaw);
    const period = parsePeriod(periodRaw);
    const since = periodStart(period);

    const type = metric === "coins_spent" ? "gift_send" : "gift_receive";
    const sinceClause = since > 0 ? "AND created_at >= ?" : "";
    const agg = metric === "coins_spent" ? "SUM(ABS(amount))" : "SUM(amount)";
    const params: unknown[] = since > 0 ? [since, RANK_LIMIT] : [RANK_LIMIT];

    const rows = await q<{ user_id: string; total: string | number }>(
      `SELECT user_id, ${agg} AS total
         FROM wallet_transactions
        WHERE type = '${type}' ${sinceClause}
        GROUP BY user_id
        ORDER BY total DESC
        LIMIT ?`,
      params,
    );
    if (rows.length === 0) return [];

    const users = await getUsersByIds(rows.map((r) => r.user_id));
    return rows.flatMap((r) => {
      const u = users.get(r.user_id);
      return [
        {
          userId: r.user_id,
          userName: u ? (u.name ?? u.username) : r.user_id,
          metricValue: Number(r.total),
        },
      ];
    });
  }

  /** GET /rank/vip：活跃会员按到期时间倒序（充值会员 + 角色带的会员权益，角色会员按永久） */
  async vipRank(): Promise<VipRankRow[]> {
    const rows = await q<{ user_id: string; expires_at: string | number }>(
      `SELECT t.user_id, MAX(t.expires_at) AS expires_at
         FROM (
           SELECT m.user_id, m.expires_at FROM memberships m WHERE m.expires_at > ?
           UNION ALL
           SELECT ur.user_id, ? AS expires_at
             FROM user_roles ur JOIN roles r ON r.id = ur.role_id
            WHERE r.grants_vip = 1
         ) t
        GROUP BY t.user_id
        ORDER BY expires_at DESC
        LIMIT ?`,
      [Date.now(), 4102444800000, RANK_LIMIT],
    );
    if (rows.length === 0) return [];

    const users = await getUsersByIds(rows.map((r) => r.user_id));
    return rows.flatMap((r) => {
      const u = users.get(r.user_id);
      return [
        {
          userId: r.user_id,
          userName: u ? (u.name ?? u.username) : r.user_id,
          expiresAt: Number(r.expires_at),
        },
      ];
    });
  }
}
