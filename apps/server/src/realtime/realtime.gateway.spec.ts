import { beforeEach, describe, expect, it, vi } from "vitest";

/**
 * RealtimeGateway 进房广播单测（进场特效体系）：
 * - join_room 广播 room.entry 消息，登录用户附 {level, levelBadge, effectTier}（来自 buildEntryEffect）
 * - admin 进房 → effectTier 3（全屏横幅）、level 10、👑
 * - 普通用户按等级取档；游客进房不广播 entry
 * 全部依赖 mock，不连真实 DB/Redis/Socket.IO。
 */
const mocks = vi.hoisted(() => ({
  getRoom: vi.fn(),
  getUserById: vi.fn(),
  buildEntryEffect: vi.fn(),
  resolveAdmin: vi.fn(),
  verifyJwt: vi.fn(),
  publishEvent: vi.fn(),
  eventBusOn: vi.fn(),
  /** 会话快照：默认「有效且未被吊销」，需要时在用例里改成已吊销 / 已封禁 */
  getSessionGuard: vi.fn(),
}));

vi.mock("../common/room-store", () => ({ getRoom: mocks.getRoom }));
vi.mock("../common/user-store", () => ({
  getUserById: mocks.getUserById,
  getSessionGuard: mocks.getSessionGuard,
}));
vi.mock("../common/level-store", () => ({ buildEntryEffect: mocks.buildEntryEffect }));
vi.mock("../common/admin", () => ({ resolveAdmin: mocks.resolveAdmin }));
vi.mock("../common/jwt", () => ({ verifyJwt: mocks.verifyJwt }));
vi.mock("../common/event-bus", () => ({
  EVT: { ROOM_ENTRY: "room.entry", SYSTEM_RELOAD: "system.reload", PV_UPDATED: "pv.updated" },
  INTERNAL_EVENTS: { SESSIONS_REVOKED: "internal:sessions.revoked" },
  eventBus: { on: mocks.eventBusOn },
  publishEvent: mocks.publishEvent,
}));

import { RealtimeGateway } from "./realtime.gateway";

function makeSocket(overrides: Record<string, unknown> = {}) {
  const handlers = new Map<string, (...args: unknown[]) => void>();
  const socket = {
    handshake: { auth: {}, headers: {} as Record<string, string>, ...overrides.handshake },
    data: {},
    join: vi.fn(),
    leave: vi.fn(),
    emit: vi.fn(),
    on: (ev: string, fn: (...args: unknown[]) => void) => handlers.set(ev, fn),
    emitLocal: (ev: string) => handlers.get(ev)?.(),
    _handlers: handlers,
  };
  return socket as unknown as any; // eslint-disable-line @typescript-eslint/no-explicit-any
}

const ROOM = { id: "r1", ownerId: "u_owner", banned: false, passwordHash: null };

beforeEach(() => {
  vi.clearAllMocks();
  mocks.getRoom.mockResolvedValue(ROOM);
  mocks.resolveAdmin.mockResolvedValue({ isSuperAdmin: false, permissions: [] });
  mocks.getSessionGuard.mockResolvedValue({ tokenVersion: 0, banned: false, disabled: false });
});

describe("RealtimeGateway 握手身份：登录态被吊销的 token 不再被当成已登录用户", () => {
  it("token 版本对不上（封禁 / 改密后）→ 按游客处理，不广播进场特效", async () => {
    const gw = new RealtimeGateway();
    mocks.verifyJwt.mockResolvedValue({ sub: "u_revoked", tv: 0 });
    mocks.getSessionGuard.mockResolvedValue({ tokenVersion: 1, banned: false, disabled: false });
    mocks.getUserById.mockResolvedValue({ id: "u_revoked", name: "x", username: "x" });

    const client = makeSocket({ handshake: { auth: { token: "t" }, headers: {} } });
    await gw.handleJoinRoom(client, { roomId: "r1" });

    expect(client.join).toHaveBeenCalledWith("room:r1");
    expect(mocks.publishEvent).not.toHaveBeenCalled();
    expect(client.data.userId).toBeUndefined();
  });
});

describe("RealtimeGateway handleJoinRoom（room.entry 进场特效广播）", () => {
  it("普通用户 VIP3 进房 → 广播附 level=3 / levelBadge=🍇 / effectTier=1（银色字幕条）", async () => {
    const gw = new RealtimeGateway();
    mocks.verifyJwt.mockResolvedValue({ sub: "u_vip3" });
    mocks.resolveAdmin.mockResolvedValue({ isSuperAdmin: false, permissions: [] });
    mocks.getUserById.mockResolvedValue({ id: "u_vip3", name: "小明", username: "xiaoming", avatarUrl: "a.png" });
    mocks.buildEntryEffect.mockResolvedValue({ level: 3, levelBadge: "🍇", effectTier: 1 });

    const client = makeSocket({ handshake: { auth: { token: "t" }, headers: {} } });
    await gw.handleJoinRoom(client, { roomId: "r1" });

    expect(client.join).toHaveBeenCalledWith("room:r1");
    expect(mocks.publishEvent).toHaveBeenCalledTimes(1);
    const [event, msg] = mocks.publishEvent.mock.calls[0];
    expect(event).toBe("room.entry");
    expect(msg).toMatchObject({
      roomId: "r1",
      userId: "u_vip3",
      name: "小明",
      avatar: "a.png",
      level: 3,
      levelBadge: "🍇",
      effectTier: 1,
    });
    expect(typeof msg.ts).toBe("number");
  });

  it("admin（超管）进房 → effectTier=3（全屏横幅）/ level=10 / 👑，且验密码/封禁校验被短路豁免", async () => {
    const gw = new RealtimeGateway();
    mocks.getRoom.mockResolvedValue({ ...ROOM, banned: true, passwordHash: "h" });
    mocks.verifyJwt.mockResolvedValue({ sub: "u_admin" });
    mocks.resolveAdmin.mockResolvedValue({ isSuperAdmin: true, permissions: [] });
    mocks.getUserById.mockResolvedValue({ id: "u_admin", name: "管理员", username: "admin" });
    mocks.buildEntryEffect.mockResolvedValue({ level: 10, levelBadge: "👑", effectTier: 3 });

    const client = makeSocket({ handshake: { auth: { token: "t" }, headers: {} } });
    await gw.handleJoinRoom(client, { roomId: "r1" });

    expect(client.join).toHaveBeenCalledWith("room:r1"); // 封禁+密码房均放行
    const [event, msg] = mocks.publishEvent.mock.calls[0];
    expect(event).toBe("room.entry");
    expect(msg).toMatchObject({ userId: "u_admin", level: 10, levelBadge: "👑", effectTier: 3 });
  });

  it("普通 VIP9 用户进房 → effectTier=3；游客（未登录）进房不广播 entry", async () => {
    const gw = new RealtimeGateway();
    mocks.verifyJwt.mockResolvedValue({ sub: "u_vip9" });
    mocks.getUserById.mockResolvedValue({ id: "u_vip9", name: "大佬", username: "dl" });
    mocks.buildEntryEffect.mockResolvedValue({ level: 9, levelBadge: "🍋", effectTier: 3 });

    const client = makeSocket({ handshake: { auth: { token: "t" }, headers: {} } });
    await gw.handleJoinRoom(client, { roomId: "r1" });
    expect(mocks.publishEvent.mock.calls[0][1]).toMatchObject({ level: 9, levelBadge: "🍋", effectTier: 3 });

    // 游客：无 token/无头/无 cookie → userId undefined → 不广播
    mocks.publishEvent.mockClear();
    const guest = makeSocket({ handshake: { auth: {}, headers: {} } });
    mocks.verifyJwt.mockResolvedValue(undefined);
    await gw.handleJoinRoom(guest, { roomId: "r1" });
    expect(guest.join).toHaveBeenCalledWith("room:r1");
    expect(mocks.publishEvent).not.toHaveBeenCalled();
  });
});

describe("RealtimeGateway 私密通话事件（pv.updated）定向投递", () => {
  /** 造一个带 4 个在线 socket 的网关：房主 / 发起者 / 同房陌生观众 / 游客 */
  function gatewayWithRoomSockets() {
    const gw = new RealtimeGateway();
    const sockets = {
      owner: { data: { userId: "u_owner" }, emit: vi.fn() },
      caller: { data: { userId: "u_caller" }, emit: vi.fn() },
      stranger: { data: { userId: "u_stranger" }, emit: vi.fn() },
      guest: { data: {}, emit: vi.fn() },
    };
    (gw as unknown as { server: unknown }).server = {
      to: () => ({ fetchSockets: async () => Object.values(sockets) }),
    };
    gw.onModuleInit();
    const handler = mocks.eventBusOn.mock.calls.find((c) => c[0] === "pv.updated")?.[1] as
      | ((p: { roomId: string; userId: string }) => Promise<void>)
      | undefined;
    return { gw, sockets, handler };
  }

  it("只发给发起者与房主；同房其他观众和游客收不到（callId 可拼出不鉴权的流地址）", async () => {
    const { sockets, handler } = gatewayWithRoomSockets();
    expect(handler).toBeTypeOf("function");
    const payload = { callId: "pv_secret", roomId: "r1", userId: "u_caller", status: "pending", ts: 1 };
    await handler!(payload);
    // 定向投递内部有多次 await（查房间 → 取 socket 列表），等一个宏任务让微任务全部跑完
    await new Promise((r) => setTimeout(r, 0));
    expect(sockets.owner.emit).toHaveBeenCalledWith("pv.updated", payload);
    expect(sockets.caller.emit).toHaveBeenCalledWith("pv.updated", payload);
    expect(sockets.stranger.emit).not.toHaveBeenCalled();
    expect(sockets.guest.emit).not.toHaveBeenCalled();
  });

  it("pv.updated 绝不注册成房间广播（通用转发器只注册其他事件）", () => {
    gatewayWithRoomSockets();
    const registered = mocks.eventBusOn.mock.calls.map((c) => c[0]);
    // pv.updated 只出现 1 次（定向投递的专用订阅），不会走 emitToRoom 的通用订阅
    expect(registered.filter((e) => e === "pv.updated")).toHaveLength(1);
    // 通用房间广播里仍包含普通事件（证明通用转发器工作正常，只是排除了 pv.updated）
    expect(registered).toContain("room.entry");
  });
});
