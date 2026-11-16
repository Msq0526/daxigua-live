import { beforeEach, describe, expect, it, vi } from "vitest";

/**
 * RankService 单测：mock ../common/mysql 与 ../common/room-store（Redis 在线人数），
 * 不连真实数据库/Redis。验证：
 *   - 房间礼物榜：gift_send 按 ref_id 聚合 + reward 记录归属房间 + 跨奖励合并
 *   - 用户榜：gift_send 绝对值=消费榜 / gift_receive 正金额=收礼榜
 *   - VIP 榜：活跃会员按 expires_at 倒序
 *   - period 时间窗参数与 metric 容错
 */
const db = vi.hoisted(() => {
  const norm = (sql: string) => sql.replace(/\s+/g, " ");

  const state = {
    tx: [] as Array<Record<string, unknown>>,
    memberships: [] as Array<Record<string, unknown>>,
    rooms: [] as Array<Record<string, unknown>>,
  };

  const q = vi.fn(async (sql: string, params: unknown[] = []) => {
    const s = norm(String(sql));

    if (s.includes("FROM wallet_transactions")) {
      const since = s.includes("created_at >=") ? Number(params[0]) : 0;
      const limit = Number(params[params.length - 1]);
      const type = /type = '(\w+)'/.exec(s)?.[1] ?? "";
      const useAbs = s.includes("SUM(ABS(amount))");
      const byRef = s.includes("GROUP BY ref_id");
      const agg = new Map<string, number>();
      for (const row of state.tx) {
        if (String(row.type) !== type) continue;
        if (since > 0 && Number(row.created_at) < since) continue;
        const amount = Number(row.amount);
        const val = useAbs ? Math.abs(amount) : amount;
        const key = String((byRef ? row.ref_id : row.user_id) ?? "");
        agg.set(key, (agg.get(key) ?? 0) + val);
      }
      return [...agg.entries()]
        .map(([k, total]) => ({
          user_id: byRef ? null : k,
          ref_id: byRef ? k : null,
          total,
        }))
        .sort((a, b) => b.total - a.total)
        .slice(0, Number.isFinite(limit) ? limit : 50);
    }

    if (s.includes("FROM memberships")) {
      const now = Number(params[0]);
      const limit = Number(params[params.length - 1]);
      return state.memberships
        .filter((m) => Number(m.expires_at) > now)
        .reduce((acc, m) => {
          // MAX(expires_at) GROUP BY user_id
          const found = acc.find((x) => x.user_id === m.user_id);
          if (!found) acc.push({ ...m });
          else if (Number(m.expires_at) > Number(found.expires_at)) found.expires_at = m.expires_at;
          return acc;
        }, [] as Array<Record<string, unknown>>)
        .sort((a, b) => Number(b.expires_at) - Number(a.expires_at))
        .slice(0, Number.isFinite(limit) ? limit : 50);
    }

    if (s.includes("FROM rooms r LEFT JOIN users u")) {
      // viewers 榜是全量扫描（无参数）；礼物榜按房间 id IN 查询
      const ids = params.map(String);
      return ids.length > 0
        ? state.rooms.filter((rm) => ids.includes(String(rm.id)))
        : state.rooms;
    }

    return [];
  });

  const q1 = vi.fn(async (_sql: string, _params: unknown[] = []) => null as unknown);
  const exec = vi.fn(async (_sql: string, _params: unknown[] = []) => ({ affectedRows: 1 }));

  return { state, q, q1, exec };
});

const viewerCounts = vi.hoisted(() =>
  vi.fn(async (roomIds: string[]) => {
    const map = new Map<string, { viewerCount: number; registeredCount: number; guestCount: number }>();
    for (const id of roomIds) {
      const n = mockViewerCounts.get(id) ?? 0;
      map.set(id, { viewerCount: n, registeredCount: n, guestCount: 0 });
    }
    return map;
  }),
);
const mockViewerCounts = new Map<string, number>();

vi.mock("../common/mysql", () => ({ q: db.q, q1: db.q1, exec: db.exec }));
vi.mock("../common/room-store", () => ({ countViewersBatch: viewerCounts }));

// reward 记录（Redis hgetall 结果）：rewardId -> { roomId }
const mockRewardRecords = new Map<string, Record<string, string>>();
vi.mock("../common/redis", () => ({
  redisPipeline: vi.fn(async (fn: (p: { hgetall: (k: string) => void }) => void) => {
    const keys: string[] = [];
    fn({ hgetall: (k: string) => keys.push(k) });
    return keys.map((k) => {
      const id = k.replace("reward:record:", "");
      return mockRewardRecords.get(id) ?? {};
    });
  }),
}));

import { invalidateCache } from "../common/cache";
import { RankService } from "./rank.service";

const NOW = 1_700_000_000_000;

function txRow(over: Record<string, unknown>) {
  return { id: "tx", type: "gift_send", amount: -10, user_id: "u1", ref_id: null, created_at: NOW, ...over };
}

function roomRow(id: string, over: Record<string, unknown> = {}) {
  return { id, title: `房间${id}`, owner_id: "u1", owner_name: "主播一号", ...over };
}

describe("RankService", () => {
  let svc: RankService;

  beforeEach(() => {
    vi.clearAllMocks();
    vi.setSystemTime(NOW);
    db.state.tx = [];
    db.state.memberships = [];
    db.state.rooms = [];
    mockViewerCounts.clear();
    mockRewardRecords.clear();
    invalidateCache(); // 清掉跨用例残留的榜单进程内缓存（rank:rooms:* TTL 60s）
    svc = new RankService();
  });

  it("用户消费榜：gift_send 负金额取绝对值累加，按消费降序", async () => {
    db.state.tx = [
      txRow({ id: "t1", user_id: "u1", amount: -100, created_at: NOW }),
      txRow({ id: "t2", user_id: "u1", amount: -30, created_at: NOW }),
      txRow({ id: "t3", user_id: "u2", amount: -200, created_at: NOW }),
      txRow({ id: "t4", user_id: "u3", type: "gift_receive", amount: 500, created_at: NOW }),
    ];

    const rows = await svc.userRank("coins_spent", "all");

    expect(rows).toHaveLength(2);
    expect(rows[0]).toEqual({ userId: "u2", userName: "u2", metricValue: 200 });
    expect(rows[1]).toEqual({ userId: "u1", userName: "u1", metricValue: 130 });
  });

  it("用户收礼榜：gift_receive 正金额 SUM", async () => {
    db.state.tx = [
      txRow({ id: "t1", user_id: "u2", type: "gift_receive", amount: 100, created_at: NOW }),
      txRow({ id: "t2", user_id: "u2", type: "gift_receive", amount: 50, created_at: NOW }),
      txRow({ id: "t3", user_id: "u1", type: "gift_receive", amount: 90, created_at: NOW }),
      txRow({ id: "t4", user_id: "u3", type: "gift_send", amount: -10, created_at: NOW }),
    ];

    const rows = await svc.userRank("gifts_received", "all");

    expect(rows).toHaveLength(2);
    expect(rows[0]).toEqual({ userId: "u2", userName: "u2", metricValue: 150 });
    expect(rows[1]).toEqual({ userId: "u1", userName: "u1", metricValue: 90 });
  });

  it("period=day 只聚合时间窗内的流水", async () => {
    db.state.tx = [
      txRow({ id: "t1", user_id: "u1", amount: -100, created_at: NOW }), // 窗口内
      txRow({ id: "t2", user_id: "u1", amount: -999, created_at: NOW - 25 * 3600 * 1000 }), // 窗口外
    ];

    const rows = await svc.userRank("coins_spent", "day");
    expect(rows[0]?.metricValue).toBe(100);

    const all = await svc.userRank("coins_spent", "all");
    expect(all[0]?.metricValue).toBe(1099);
  });

  it("房间礼物榜：按 ref_id 聚合并归属房间，同房间多奖励合并", async () => {
    db.state.tx = [
      txRow({ id: "t1", user_id: "u1", ref_id: "rw_a", amount: -100, created_at: NOW }),
      txRow({ id: "t2", user_id: "u1", ref_id: "rw_b", amount: -40, created_at: NOW }),
      txRow({ id: "t3", user_id: "u2", ref_id: "rw_c", amount: -300, created_at: NOW }),
    ];
    mockRewardRecords.set("rw_a", { roomId: "room1" });
    mockRewardRecords.set("rw_b", { roomId: "room1" });
    mockRewardRecords.set("rw_c", { roomId: "room2" });
    db.state.rooms = [roomRow("room1"), roomRow("room2")];

    const rows = await svc.roomRank("gifts", "all");

    expect(rows).toHaveLength(2);
    expect(rows[0]).toEqual({ roomId: "room2", title: "房间room2", ownerName: "主播一号", metricValue: 300 });
    expect(rows[1]).toEqual({ roomId: "room1", title: "房间room1", ownerName: "主播一号", metricValue: 140 });
  });

  it("房间礼物榜：reward 记录丢失的奖励不归属房间（不虚增）", async () => {
    db.state.tx = [txRow({ id: "t1", user_id: "u1", ref_id: "rw_gone", amount: -100, created_at: NOW })];

    const rows = await svc.roomRank("gifts", "all");
    expect(rows).toEqual([]);
  });

  it("房间在线榜：取 Redis viewerCount 排序，0 人不上榜", async () => {
    db.state.rooms = [roomRow("room1"), roomRow("room2"), roomRow("room3")];
    mockViewerCounts.set("room1", 5);
    mockViewerCounts.set("room2", 20);
    mockViewerCounts.set("room3", 0);

    const rows = await svc.roomRank("viewers", "day");

    expect(rows.map((r) => r.roomId)).toEqual(["room2", "room1"]);
    expect(rows[0]?.metricValue).toBe(20);
  });

  it("VIP 榜：只含未过期会员，按 expires_at 倒序", async () => {
    db.state.memberships = [
      { user_id: "u1", expires_at: NOW + 3600_000 },
      { user_id: "u2", expires_at: NOW + 10 * 3600_000 },
      { user_id: "u3", expires_at: NOW - 1000 }, // 已过期
    ];

    const rows = await svc.vipRank();

    expect(rows.map((r) => r.userId)).toEqual(["u2", "u1"]);
    expect(rows[0]).toEqual({ userId: "u2", userName: "u2", expiresAt: NOW + 10 * 3600_000 });
  });

  it("参数容错：非法 metric/period 回落默认值不抛错", async () => {
    db.state.tx = [
      txRow({ id: "t1", user_id: "u1", type: "gift_receive", amount: 66, created_at: NOW - 100 * 3600 * 1000 }),
    ];

    // 非法 metric → gifts / gifts_received；非法 period → all（含窗口外流水）
    const rows = await svc.roomRank("bogus", "bogus");
    expect(rows).toEqual([]); // 无 gift_send 流水 → 空榜

    const users = await svc.userRank("bogus", "bogus");
    expect(users[0]?.metricValue).toBe(66);
  });
});
