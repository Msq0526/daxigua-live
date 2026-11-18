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
}));

vi.mock("../common/room-store", () => ({ getRoom: mocks.getRoom }));
vi.mock("../common/user-store", () => ({ getUserById: mocks.getUserById }));
vi.mock("../common/level-store", () => ({ buildEntryEffect: mocks.buildEntryEffect }));
vi.mock("../common/admin", () => ({ resolveAdmin: mocks.resolveAdmin }));
vi.mock("../common/jwt", () => ({ verifyJwt: mocks.verifyJwt }));
vi.mock("../common/event-bus", () => ({
  EVT: { ROOM_ENTRY: "room.entry", SYSTEM_RELOAD: "system.reload" },
  eventBus: { on: vi.fn() },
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
