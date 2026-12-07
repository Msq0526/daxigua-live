import { beforeEach, describe, expect, it, vi } from "vitest";

/**
 * followingList 的数据源已迁移到 MySQL：
 *   follows（listFollowingIds） → users（一条 IN 批量查询） → rooms（每个主播取最近一个）。
 * 这里 mock ../common/mysql，按 SQL 文本返回假数据，不连真实数据库。
 * 关键保证仍是「用户批量取回，1 次查询与 N 无关」；房间列表查询（listRooms）目前仍按主播逐条。
 */
const db = vi.hoisted(() => {
  const norm = (sql: string) => sql.replace(/\s+/g, " ");

  const state = {
    follows: {} as Record<string, string[]>,
    users: [] as Array<Record<string, unknown>>,
    rooms: [] as Array<Record<string, unknown>>,
  };

  const q = vi.fn(async (sql: string, params: unknown[] = []) => {
    const s = norm(String(sql));

    if (s.includes("FROM follows")) {
      const ids = state.follows[String(params[0])] ?? [];
      return ids.map((streamer_id) => ({ streamer_id }));
    }

    if (s.includes("FROM users")) {
      const ids = params.map(String);
      return state.users.filter((u) => ids.includes(String(u.id)));
    }

    if (s.includes("FROM rooms")) {
      // listRooms 的 WHERE 参数在前，LIMIT 在最后
      const ownerId = String(params[0]);
      const limit = Number(params[params.length - 1]);
      return state.rooms
        .filter((r) => r.owner_id === ownerId)
        .sort((a, b) => Number(b.created_at) - Number(a.created_at))
        .slice(0, Number.isFinite(limit) ? limit : 200);
    }

    return [];
  });

  const q1 = vi.fn(async (_sql: string, _params: unknown[] = []) => null as unknown);
  const exec = vi.fn(async (_sql: string, _params: unknown[] = []) => ({ affectedRows: 1 }));

  return { state, q, q1, exec };
});

vi.mock("../common/mysql", () => ({ q: db.q, q1: db.q1, exec: db.exec }));

import { RoomsService } from "./rooms.service";
import type { StreamService } from "../stream/stream.service";

function userRow(id: string, username: string, name?: string) {
  return {
    id,
    username,
    name: name ?? username,
    email: null,
    password_hash: null,
    avatar_url: null,
    oauth_id: null,
    oauth_name: null,
    banned: 0,
    muted: 0,
    role_id: null,
    is_super_admin: 0,
    created_at: 1_700_000_000_000,
  };
}

function roomRow(
  id: string,
  ownerId: string,
  over: Record<string, unknown> = {},
) {
  return {
    id,
    title: id,
    owner_id: ownerId,
    is_public: 1,
    category: null,
    status: "idle",
    announcement: "",
    playback_url: "",
    banned: 0,
    created_at: 1,
    stream_id: null,
    provider: "selfhosted",
    ...over,
  };
}

const callsMatching = (fragment: string) =>
  db.q.mock.calls.filter(([sql]) => String(sql).includes(fragment));

describe("RoomsService.followingList（MySQL：批量取用户 + 每主播最近房间）", () => {
  let svc: RoomsService;

  beforeEach(() => {
    vi.clearAllMocks();
    db.state.follows = {};
    db.state.users = [];
    db.state.rooms = [];
    svc = new RoomsService({} as StreamService, {} as never, {} as never, {} as never);
  });

  it("无关注时返回空，且不查用户/房间", async () => {
    expect(await svc.followingList("me")).toEqual([]);
    expect(callsMatching("FROM follows")).toHaveLength(1);
    expect(callsMatching("FROM users")).toHaveLength(0);
    expect(callsMatching("FROM rooms")).toHaveLength(0);
  });

  it("组装用户+房间+开播状态：开播者排前，取每人最近创建的房间", async () => {
    db.state.follows.me = ["u_1", "u_2", "u_3"];
    db.state.users = [
      userRow("u_1", "alice", "Alice"),
      userRow("u_2", "bob"),
      userRow("u_3", "carol"),
    ];
    db.state.rooms = [
      roomRow("room_old", "u_1", { status: "idle", created_at: 100 }),
      roomRow("room1", "u_1", { status: "active", created_at: 300 }),
      roomRow("room2", "u_2", { status: "idle", created_at: 200 }),
      // u_3 无房间
    ];

    const out = await svc.followingList("me");

    expect(out).toHaveLength(3);
    // 开播的 u_1 排第一；同名次保持关注顺序
    expect(out.map((o) => o.userId)).toEqual(["u_1", "u_2", "u_3"]);
    expect(out[0]).toMatchObject({ userId: "u_1", name: "Alice", live: true, roomId: "room1" });
    expect(out[1]).toMatchObject({ userId: "u_2", name: "bob", live: false, roomId: "room2" });
    expect(out[2]).toMatchObject({ userId: "u_3", live: false });
    expect(out[2].roomId).toBeUndefined();

    // 用户仍是一条 IN 查询批量取回（与关注数无关）
    const userCalls = callsMatching("FROM users");
    expect(userCalls).toHaveLength(1);
    expect(userCalls[0][1]).toEqual(["u_1", "u_2", "u_3"]);
    // 房间按主播逐条查询：3 个关注 = 3 条（listRooms 尚未批量化）
    expect(callsMatching("FROM rooms")).toHaveLength(3);
  });

  it("跳过已不存在的被关注用户", async () => {
    db.state.follows.me = ["u_1", "u_gone"];
    db.state.users = [userRow("u_1", "alice")];

    const out = await svc.followingList("me");

    expect(out.map((o) => o.userId)).toEqual(["u_1"]);
  });
});
