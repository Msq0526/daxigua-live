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
  /** 进房准入：默认没被踢出 / 拉黑 */
  roomEntryDenial: vi.fn(),
  /** 握手 Cookie 里的游客身份：默认没有 */
  guestIdOfHandshake: vi.fn(),
}));

vi.mock("../common/room-authority", () => ({ roomEntryDenial: mocks.roomEntryDenial }));
vi.mock("../common/guest-identity", () => ({ guestIdOfHandshake: mocks.guestIdOfHandshake }));

vi.mock("../common/room-store", () => ({ getRoom: mocks.getRoom }));
vi.mock("../common/user-store", () => ({
  getUserById: mocks.getUserById,
  getSessionGuard: mocks.getSessionGuard,
}));
vi.mock("../common/level-store", () => ({ buildEntryEffect: mocks.buildEntryEffect }));
vi.mock("../common/admin", () => ({ resolveAdmin: mocks.resolveAdmin }));
vi.mock("../common/jwt", () => ({ verifyJwt: mocks.verifyJwt }));
vi.mock("../common/event-bus", () => ({
  EVT: {
    ROOM_ENTRY: "room.entry",
    SYSTEM_RELOAD: "system.reload",
    PV_UPDATED: "pv.updated",
    ROOM_KICK: "room.kick",
    MUTE: "mute",
  },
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
  mocks.roomEntryDenial.mockResolvedValue(null);
  mocks.guestIdOfHandshake.mockReturnValue(undefined);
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

describe("RealtimeGateway 进房准入：被踢出 / 拉黑的人进不来", () => {
  it("登录用户被踢出（时限内）→ join_denied reason=kicked：不加入房间、不广播进场", async () => {
    const gw = new RealtimeGateway();
    mocks.verifyJwt.mockResolvedValue({ sub: "u_kicked" });
    mocks.roomEntryDenial.mockResolvedValue("kicked");

    const client = makeSocket({ handshake: { auth: { token: "t" }, headers: {} } });
    await gw.handleJoinRoom(client, { roomId: "r1" });

    expect(mocks.roomEntryDenial).toHaveBeenCalledWith("r1", { userId: "u_kicked", guestId: undefined });
    expect(client.emit).toHaveBeenCalledWith("join_denied", { roomId: "r1", reason: "kicked" });
    expect(client.join).not.toHaveBeenCalled();
    expect(mocks.publishEvent).not.toHaveBeenCalled();
  });

  it("被拉黑 → reason=blacklisted；进房准入检查出错时按没被拦处理（不影响正常观众）", async () => {
    const gw = new RealtimeGateway();
    mocks.verifyJwt.mockResolvedValue({ sub: "u_bad" });
    mocks.roomEntryDenial.mockResolvedValue("blacklisted");
    const bad = makeSocket({ handshake: { auth: { token: "t" }, headers: {} } });
    await gw.handleJoinRoom(bad, { roomId: "r1" });
    expect(bad.emit).toHaveBeenCalledWith("join_denied", { roomId: "r1", reason: "blacklisted" });

    mocks.roomEntryDenial.mockRejectedValue(new Error("redis down"));
    const ok = makeSocket({ handshake: { auth: { token: "t" }, headers: {} } });
    await gw.handleJoinRoom(ok, { roomId: "r1" });
    expect(ok.join).toHaveBeenCalledWith("room:r1");
  });

  it("游客按握手 Cookie 里签发的身份认：被踢的游客也进不来", async () => {
    const gw = new RealtimeGateway();
    mocks.verifyJwt.mockResolvedValue(undefined);
    mocks.guestIdOfHandshake.mockReturnValue("g_kicked");
    mocks.roomEntryDenial.mockResolvedValue("kicked");
    const guest = makeSocket({ handshake: { auth: {}, headers: { cookie: "viewer=g_kicked.sig" } } });
    await gw.handleJoinRoom(guest, { roomId: "r1" });
    expect(mocks.guestIdOfHandshake).toHaveBeenCalledWith("viewer=g_kicked.sig");
    expect(mocks.roomEntryDenial).toHaveBeenCalledWith("r1", { userId: undefined, guestId: "g_kicked" });
    expect(guest.join).not.toHaveBeenCalled();

    // 没被拦的游客：正常进房，并把游客身份记在这条连接上
    mocks.roomEntryDenial.mockResolvedValue(null);
    const fine = makeSocket({ handshake: { auth: {}, headers: { cookie: "viewer=g_ok.sig" } } });
    mocks.guestIdOfHandshake.mockReturnValue("g_ok");
    await gw.handleJoinRoom(fine, { roomId: "r1" });
    expect(fine.join).toHaveBeenCalledWith("room:r1");
    expect(fine.data.guestId).toBe("g_ok");
    // 登录用户不再去看游客身份
    mocks.verifyJwt.mockResolvedValue({ sub: "u_vip3" });
    mocks.getUserById.mockResolvedValue({ id: "u_vip3", name: "小明", username: "xm" });
    mocks.buildEntryEffect.mockResolvedValue({ level: 1, levelBadge: "", effectTier: 0 });
    const user = makeSocket({ handshake: { auth: { token: "t" }, headers: { cookie: "viewer=g_ok.sig" } } });
    await gw.handleJoinRoom(user, { roomId: "r1" });
    expect(user.data.guestId).toBeUndefined();
  });
});

describe("RealtimeGateway 踢出 / 拉黑（room.kick）", () => {
  /** 造一个带 5 个在线 socket 的网关：被踢的用户 / 同名的别人 / 被踢的游客 / 房主 / 没身份的连接 */
  function gatewayWithSockets() {
    const gw = new RealtimeGateway();
    const sockets = {
      target: { data: { userId: "u_target" }, emit: vi.fn(), leave: vi.fn() },
      guest: { data: { guestId: "g_target" }, emit: vi.fn(), leave: vi.fn() },
      other: { data: { userId: "u_other", guestId: "g_target" }, emit: vi.fn(), leave: vi.fn() },
      owner: { data: { userId: "u_owner" }, emit: vi.fn(), leave: vi.fn() },
      anon: { data: {}, emit: vi.fn(), leave: vi.fn() },
    };
    const room = { emit: vi.fn(), fetchSockets: async () => Object.values(sockets) };
    (gw as unknown as { server: unknown }).server = { to: vi.fn(() => room) };
    gw.onModuleInit();
    const handlers = mocks.eventBusOn.mock.calls.filter((c) => c[0] === "room.kick").map((c) => c[1]);
    return { gw, sockets, room, handlers };
  }

  it("只注册一次（不走通用房间广播，由专门的处理器发）", () => {
    const { handlers } = gatewayWithSockets();
    expect(handlers).toHaveLength(1);
    expect(mocks.eventBusOn.mock.calls.map((c) => c[0])).toContain("room.entry");
  });

  it("踢出：房间里的人都能收到事件（本人的客户端据此退出），并把被踢的人的连接从房间里摘掉", async () => {
    const { sockets, room, handlers } = gatewayWithSockets();
    const payload = { roomId: "r1", userId: "u_target", guestId: undefined, until: 123, permanent: false };
    handlers[0]!(payload);
    await new Promise((r) => setTimeout(r, 0));

    expect(room.emit).toHaveBeenCalledWith("room.kick", payload);
    expect(sockets.target.leave).toHaveBeenCalledWith("room:r1");
    for (const name of ["guest", "other", "owner", "anon"]) {
      expect(sockets[name as keyof typeof sockets].leave, name).not.toHaveBeenCalled();
    }
  });

  it("拉黑：permanent=true；踢游客时按游客身份摘连接（别人的游客身份相同但登录了，不受影响）", async () => {
    const { sockets, room, handlers } = gatewayWithSockets();
    const payload = { roomId: "r1", userId: undefined, guestId: "g_target", permanent: true };
    handlers[0]!(payload);
    await new Promise((r) => setTimeout(r, 0));

    expect(room.emit).toHaveBeenCalledWith("room.kick", payload);
    expect(sockets.guest.leave).toHaveBeenCalledWith("room:r1");
    // 已登录的连接按账号认，不会被同名的游客身份误伤
    for (const name of ["target", "other", "owner", "anon"]) {
      expect(sockets[name as keyof typeof sockets].leave, name).not.toHaveBeenCalled();
    }
  });

  it("取不到房间里的连接列表时不抛错（事件照发）", async () => {
    const gw = new RealtimeGateway();
    const room = { emit: vi.fn(), fetchSockets: async () => { throw new Error("adapter down"); } };
    (gw as unknown as { server: unknown }).server = { to: () => room };
    gw.onModuleInit();
    const handler = mocks.eventBusOn.mock.calls.find((c) => c[0] === "room.kick")![1] as (p: unknown) => void;
    expect(() => handler({ roomId: "r1", userId: "u_target", permanent: false })).not.toThrow();
    await new Promise((r) => setTimeout(r, 0));
    expect(room.emit).toHaveBeenCalledTimes(1);
  });
});
