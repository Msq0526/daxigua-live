import { beforeEach, describe, expect, it, vi } from "vitest";

/**
 * 房间状态对账（封盘路径）：
 *   - 推流已断（MediaMTX 路径不再 ready）→ 房间复位 idle 并封盘当前场次
 *   - 刚开播的宽限期内不判死（避免握手阶段被误封盘）
 *   - 推流在、房间 idle → 自愈为 active 并补建场次
 *   - 僵尸 live 场次对账 SQL 覆盖「主动下播 / 巡检判 idle」后房间已不在播的场次
 * 全部 mock，不发真实网络请求、不连库。
 */
const db = vi.hoisted(() => {
  const norm = (sql: string) => String(sql).replace(/\s+/g, " ").trim();
  const state = {
    active: [] as Array<Record<string, unknown>>,
    idle: [] as Array<Record<string, unknown>>,
    zombieSql: "",
  };
  const q = vi.fn(async (sql: string) => {
    const s = norm(sql);
    if (s.startsWith("SELECT id, stream_key, updated_at FROM rooms")) return state.active;
    if (s.startsWith("SELECT id, owner_id, title, stream_key FROM rooms")) return state.idle;
    if (s.startsWith("UPDATE live_sessions")) {
      state.zombieSql = s;
      return [];
    }
    return [];
  });
  return { state, q };
});
vi.mock("../common/mysql", () => ({ q: db.q }));

const roomStore = vi.hoisted(() => ({ setRoomStatus: vi.fn(async () => undefined) }));
vi.mock("../common/room-store", () => roomStore);

const liveStore = vi.hoisted(() => ({
  endLiveSession: vi.fn(async () => undefined),
  startLiveSession: vi.fn(async () => "ls_1"),
}));
vi.mock("../common/live-session-store", () => liveStore);

vi.mock("../config/config", () => ({
  config: { mediamtxApi: "http://mediamtx.test" },
}));

import { RoomReconciler } from "./room-reconciler.service";

const mtx = vi.hoisted(() => ({
  paths: [] as Array<{ name: string; ready: boolean }>,
  unreachable: false,
}));
vi.stubGlobal(
  "fetch",
  vi.fn(async () => {
    if (mtx.unreachable) throw new Error("connect ECONNREFUSED 127.0.0.1:19997");
    return new Response(JSON.stringify({ items: mtx.paths }), { status: 200 });
  }),
);

beforeEach(() => {
  vi.clearAllMocks();
  db.state.active = [];
  db.state.idle = [];
  db.state.zombieSql = "";
  mtx.paths = [];
  mtx.unreachable = false;
});

describe("RoomReconciler.reconcile 封盘 / 自愈", () => {
  it("推流已断：复位 idle 并封盘当前场次", async () => {
    db.state.active = [{ id: "room_dead", stream_key: "dead_key", updated_at: 0 }];

    await new RoomReconciler().reconcile();

    expect(roomStore.setRoomStatus).toHaveBeenCalledWith("room_dead", "idle");
    expect(liveStore.endLiveSession).toHaveBeenCalledWith("room_dead");
  });

  it("刚开播（宽限期内）：不误判断流、不封盘", async () => {
    db.state.active = [
      { id: "room_new", stream_key: "new_key", updated_at: Date.now() - 1000 },
    ];

    await new RoomReconciler().reconcile();

    expect(roomStore.setRoomStatus).not.toHaveBeenCalled();
    expect(liveStore.endLiveSession).not.toHaveBeenCalled();
  });

  it("推流在、房间 idle：自愈为 active 并补建场次", async () => {
    db.state.idle = [
      { id: "room_1", owner_id: "u1", title: "直播", stream_key: "alive_key" },
    ];
    mtx.paths = [{ name: "alive_key", ready: true }];

    await new RoomReconciler().reconcile();

    expect(roomStore.setRoomStatus).toHaveBeenCalledWith("room_1", "active");
    expect(liveStore.startLiveSession).toHaveBeenCalledWith("room_1", "u1", "直播");
  });

  it("僵尸场次对账覆盖「主动下播 / 巡检判 idle」：房间已不在播的 live 场次一律封盘", async () => {
    await new RoomReconciler().reconcile();

    // 主动下播 / 巡检把房间状态改成 idle 后，当前场次由这条 SQL 兜底封盘
    expect(db.state.zombieSql).toContain("UPDATE live_sessions");
    expect(db.state.zombieSql).toContain("ls.status = 'ended'");
    expect(db.state.zombieSql).toContain("ls.status = 'live'");
    expect(db.state.zombieSql).toContain("(r.id IS NULL OR r.status <> 'active')");
  });

  it("MediaMTX 不可达时也照常做僵尸场次封盘（只跳过推流路径对账）", async () => {
    mtx.unreachable = true;
    db.state.active = [{ id: "room_1", stream_key: "key_1", updated_at: 0 }];

    await new RoomReconciler().reconcile();

    expect(db.state.zombieSql).toContain("UPDATE live_sessions");
    // 取不到路径快照时保守不动房间状态 / 不封当前场次，等下一轮
    expect(roomStore.setRoomStatus).not.toHaveBeenCalled();
    expect(liveStore.endLiveSession).not.toHaveBeenCalled();
  });
});
