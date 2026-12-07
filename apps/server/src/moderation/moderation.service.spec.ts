import { beforeEach, describe, expect, it, vi } from "vitest";
import { ErrorCode, Keys } from "@starlive/shared";
import { FakeRedis, makeRedisPipeline } from "../common/__testutils__/fake-redis";

/**
 * 直播间内容治理 单测（内存版 Redis；用户资料 / 房间走 mock 的 mysql）：
 * - 谁有房管权力：房主 / 房主任命的房管 / 有内容治理权限的管理员 / 持有「房管」权限点的账号
 * - 房管只能管本直播间的普通观众：不能对房主、别的房管、管理员操作
 * - 禁言（10 分钟 / 1 小时 / 本场 / 永久）、踢出（断流 + 一段时间不能进）、拉黑（永久）
 * - 名单和治理日志只给有房管权力的人看；下播自动解除「本场」禁言
 */
const holder = vi.hoisted(() => ({ r: null as unknown as FakeRedis }));

const db = vi.hoisted(() => {
  const users = new Map<string, Record<string, unknown>>();
  const rooms = new Map<string, Record<string, unknown>>();
  const q = vi.fn(async (sql: string, params: unknown[] = []) => {
    if (String(sql).includes("FROM users WHERE id IN")) {
      return params.map((id) => users.get(String(id))).filter(Boolean);
    }
    return [] as unknown[];
  });
  const q1 = vi.fn(async (sql: string, params: unknown[] = []) => {
    const s = String(sql);
    if (s.includes("FROM users WHERE id = ?")) return users.get(String(params[0])) ?? null;
    if (s.includes("FROM rooms WHERE id = ?")) return rooms.get(String(params[0])) ?? null;
    return null;
  });
  const exec = vi.fn(async () => ({ affectedRows: 1 }));
  return { users, rooms, q, q1, exec };
});

const mocks = vi.hoisted(() => ({
  resolveAdmin: vi.fn(),
  revokeRoomPlaySession: vi.fn(async () => undefined),
  publishEvent: vi.fn(),
}));

vi.mock("../common/redis", () => ({
  redis: () => holder.r,
  redisPipeline: <T>(fn: (p: unknown) => void) => makeRedisPipeline(holder.r)<T>(fn as never),
}));
vi.mock("../common/mysql", () => ({ q: db.q, q1: db.q1, exec: db.exec }));
vi.mock("../common/admin", async (orig) => ({
  ...(await orig<typeof import("../common/admin")>()),
  resolveAdmin: mocks.resolveAdmin,
}));
vi.mock("../common/play-session", () => ({ revokeRoomPlaySession: mocks.revokeRoomPlaySession }));
vi.mock("../common/event-bus", async (orig) => ({
  ...(await orig<typeof import("../common/event-bus")>()),
  publishEvent: mocks.publishEvent,
}));

import { eventBus, EVT } from "../common/event-bus";
import { ModerationService, KICK_DURATION_SEC, MUTE_CHOICES_SEC } from "./moderation.service";

function userRow(id: string, name: string) {
  return {
    id,
    username: id,
    name,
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
function roomRow(id: string, ownerId: string, roomType: "normal" | "redirect" = "normal") {
  return {
    id,
    title: id,
    owner_id: ownerId,
    is_public: 1,
    status: "active",
    announcement: "",
    playback_url: "",
    stream_id: null,
    provider: "selfhosted",
    room_type: roomType,
    banned: 0,
    record_enabled: 0,
    created_at: 1,
  };
}

/** 每个人在后台是什么身份（resolveAdmin 的返回） */
let adminOf: Record<string, { isSuperAdmin: boolean; permissions: string[] }>;

const R = "r1";
const mutedListKey = `room:${R}:muted:list`;
const logOf = async (roomId = R) =>
  (await holder.r.lrange(Keys.roomModerationLog(roomId), 0, -1)).map((e) => JSON.parse(e));

beforeEach(() => {
  holder.r = new FakeRedis();
  vi.clearAllMocks();
  db.users.clear();
  db.rooms.clear();
  for (const [id, name] of [
    ["u_owner", "主播"],
    ["u_mod", "房管甲"],
    ["u_mod2", "房管乙"],
    ["u_vip", "观众丙"],
    ["u_admin", "管理员"],
    ["u_glob", "内容管理员"],
    ["u_roommod", "值班房管"],
  ]) {
    db.users.set(id, userRow(id, name));
  }
  db.rooms.set(R, roomRow(R, "u_owner"));
  db.rooms.set("imp", roomRow("imp", "u_owner", "redirect"));
  holder.r.seedSet(Keys.roomModerators(R), ["u_mod", "u_mod2"]);
  adminOf = {
    u_admin: { isSuperAdmin: true, permissions: [] },
    u_glob: { isSuperAdmin: false, permissions: ["moderation.*"] },
    u_roommod: { isSuperAdmin: false, permissions: ["moderation.room"] },
  };
  mocks.resolveAdmin.mockImplementation(async (id: string) => adminOf[id] ?? { isSuperAdmin: false, permissions: [] });
});
describe("谁有房管权力（requirePrivilege）", () => {
  let svc: ModerationService;
  beforeEach(() => {
    svc = new ModerationService();
  });

  it("房主、房主任命的房管、超管、有内容治理权限的管理员、持有「房管」权限点的账号", async () => {
    const authority = (actor: string) => svc.requirePrivilege(R, actor);
    expect(await authority("u_owner")).toBe("owner");
    expect(await authority("u_mod")).toBe("moderator");
    expect(await authority("u_admin")).toBe("admin");
    expect(await authority("u_glob")).toBe("admin");
    expect(await authority("u_roommod")).toBe("roommod");
  });

  it("和这个房间无关的人、没登录的人：没有权力", async () => {
    await expect(svc.requirePrivilege(R, "u_vip")).rejects.toMatchObject({
      code: ErrorCode.FORBIDDEN,
      message: "你在这个直播间没有管理权限",
    });
    await expect(svc.requirePrivilege(R, undefined)).rejects.toMatchObject({ code: ErrorCode.FORBIDDEN });
  });

  it("「房管」权限点对有弹幕的房间都有效：在别的直播间他也是房管；但在导入的直播间谁都不是", async () => {
    db.rooms.set("r_other", roomRow("r_other", "u_vip"));
    expect(await svc.requirePrivilege("r_other", "u_roommod")).toBe("roommod");
    await expect(svc.requirePrivilege("imp", "u_owner")).rejects.toMatchObject({
      code: ErrorCode.FORBIDDEN,
      message: "该直播间仅可观看，没有需要管理的内容",
    });
    await expect(svc.requirePrivilege("imp", "u_admin")).rejects.toMatchObject({ code: ErrorCode.FORBIDDEN });
  });

  it("房间不存在 → 404", async () => {
    await expect(svc.requirePrivilege("ghost", "u_admin")).rejects.toMatchObject({ code: ErrorCode.NOT_FOUND });
  });
});

describe("任命 / 撤销房管：只有房主和有内容治理权限的管理员", () => {
  let svc: ModerationService;
  beforeEach(() => {
    svc = new ModerationService();
  });

  it("房主任命、撤销都记进治理日志；名单里能看到的昵称取库里的", async () => {
    db.rooms.set("r2", roomRow("r2", "u_owner"));
    expect(await svc.addModerator("r2", "u_owner", "u_vip")).toEqual({ ok: true });
    expect(await holder.r.sismember(Keys.roomModerators("r2"), "u_vip")).toBe(1);
    // 任命之后他就有房管权力了
    expect(await svc.requirePrivilege("r2", "u_vip")).toBe("moderator");
    const list = await svc.listModerators("r2");
    expect(list).toEqual([{ id: "u_vip", name: "观众丙", avatarUrl: undefined }]);
    // 1 次 smembers + 1 条 IN 查询，与人数无关
    expect(db.q).toHaveBeenCalledTimes(1);
    expect(String(db.q.mock.calls[0]![0])).toContain("FROM users WHERE id IN (?)");

    expect(await svc.removeModerator("r2", "u_owner", "u_vip")).toEqual({ ok: true });
    expect(await holder.r.sismember(Keys.roomModerators("r2"), "u_vip")).toBe(0);
    await expect(svc.requirePrivilege("r2", "u_vip")).rejects.toMatchObject({ code: ErrorCode.FORBIDDEN });

    expect(await logOf("r2")).toEqual([
      { actorId: "u_owner", action: "remove_moderator", detail: { identity: "u_vip", name: "观众丙" }, ts: expect.any(Number) },
      { actorId: "u_owner", action: "add_moderator", detail: { identity: "u_vip", name: "观众丙" }, ts: expect.any(Number) },
    ]);
  });

  it("超管、有内容治理权限的管理员也可以", async () => {
    expect(await svc.addModerator(R, "u_admin", "u_vip")).toEqual({ ok: true });
    expect(await svc.addModerator(R, "u_glob", "u_roommod")).toEqual({ ok: true });
    expect(await svc.removeModerator(R, "u_glob", "u_vip")).toEqual({ ok: true });
  });

  it("房管、持有「房管」权限点的账号不行；普通用户、没登录的人更不行；名单不变", async () => {
    const before = await holder.r.smembers(Keys.roomModerators(R));
    for (const actor of ["u_mod", "u_roommod"]) {
      await expect(svc.addModerator(R, actor, "u_vip")).rejects.toMatchObject({
        code: ErrorCode.FORBIDDEN,
        message: "只有房主可以任命或撤销房管",
      });
      await expect(svc.removeModerator(R, actor, "u_mod2")).rejects.toMatchObject({
        message: "只有房主可以任命或撤销房管",
      });
    }
    for (const actor of ["u_vip", undefined]) {
      await expect(svc.addModerator(R, actor as string, "u_vip")).rejects.toMatchObject({
        code: ErrorCode.FORBIDDEN,
        message: "你在这个直播间没有管理权限",
      });
      await expect(svc.removeModerator(R, actor as string, "u_mod2")).rejects.toMatchObject({
        message: "你在这个直播间没有管理权限",
      });
    }
    expect(await holder.r.smembers(Keys.roomModerators(R))).toEqual(before);
    expect(await logOf()).toEqual([]);
  });

  it("房主不需要任命；没说要任命谁也不行", async () => {
    await expect(svc.addModerator(R, "u_owner", "u_owner")).rejects.toMatchObject({ message: "房主不需要任命" });
    await expect(svc.addModerator(R, "u_owner", "")).rejects.toMatchObject({ message: "请选择要任命的人" });
  });
});

describe("禁言（只影响在这个房间里发弹幕）", () => {
  let svc: ModerationService;
  beforeEach(() => {
    svc = new ModerationService();
  });

  it("房管禁言普通观众 10 分钟：到点自动解除；本人收到通知；治理日志记下是谁禁言了谁", async () => {
    const now = Date.now();
    expect(await svc.mute(R, "u_mod", { userId: "u_vip" }, 600)).toEqual({ ok: true, identity: "u_vip" });
    expect(await holder.r.ttl(Keys.roomMuted(R, "u_vip"))).toBe(600);
    // 禁言名单里记的是到期时间戳
    const until = Number(await holder.r.hget(mutedListKey, "u_vip"));
    expect(until).toBeGreaterThanOrEqual(now + 600_000);
    expect(until).toBeLessThan(now + 605_000);
    expect(mocks.publishEvent).toHaveBeenCalledWith(EVT.MUTE, {
      roomId: R,
      userId: "u_vip",
      guestId: undefined,
      durationSec: 600,
    });
    expect(await logOf()).toEqual([
      { actorId: "u_mod", action: "mute", detail: { identity: "u_vip", name: "观众丙", durationSec: 600 }, ts: expect.any(Number) },
    ]);
    // 别的房间不受影响
    expect(await holder.r.exists(Keys.roomMuted("r_other", "u_vip"))).toBe(0);
  });

  it("可选的时长：10 分钟 / 1 小时 / 本场（下播自动解除）/ 永久；不传时长 = 永久", async () => {
    expect([...MUTE_CHOICES_SEC]).toEqual([600, 3600, -1, 0]);

    await svc.mute(R, "u_owner", { userId: "u_vip" }, 0);
    expect(await holder.r.ttl(Keys.roomMuted(R, "u_vip"))).toBe(-1); // 永不过期
    expect(await holder.r.hget(mutedListKey, "u_vip")).toBe("0");

    await svc.mute(R, "u_owner", { userId: "u_vip" }); // 默认永久
    expect(await holder.r.hget(mutedListKey, "u_vip")).toBe("0");

    await svc.mute(R, "u_owner", { userId: "u_vip" }, -1); // 本场
    const ttl = await holder.r.ttl(Keys.roomMuted(R, "u_vip"));
    expect(ttl).toBeGreaterThan(0);
    expect(ttl).toBeLessThanOrEqual(24 * 3600); // 下播事件没收到时最多也就一天
    expect(await holder.r.hget(mutedListKey, "u_vip")).toBe("-1");

    await svc.mute(R, "u_owner", { userId: "u_vip" }, 3600);
    expect(await holder.r.ttl(Keys.roomMuted(R, "u_vip"))).toBe(3600);
  });

  it("游客也能被禁言；日志里游客只显示脱敏的名字", async () => {
    expect(await svc.mute(R, "u_mod", { guestId: "g_7f3a9c" }, 600)).toEqual({ ok: true, identity: "g_7f3a9c" });
    expect(await holder.r.ttl(Keys.roomMuted(R, "g_7f3a9c"))).toBe(600);
    expect(mocks.publishEvent).toHaveBeenCalledWith(EVT.MUTE, {
      roomId: R,
      userId: undefined,
      guestId: "g_7f3a9c",
      durationSec: 600,
    });
    expect(await logOf()).toEqual([
      {
        actorId: "u_mod",
        action: "mute",
        detail: { identity: "g_7f3a9c", name: "游客_3a9c", durationSec: 600 },
        ts: expect.any(Number),
      },
    ]);
  });

  it("房管只能管普通观众：不能对房主、别的房管、管理员、「房管」权限点账号操作", async () => {
    for (const actor of ["u_mod", "u_roommod"]) {
      for (const target of [
        { userId: "u_owner" },
        { userId: "u_mod" },
        { userId: "u_mod2" },
        { userId: "u_admin" },
        { userId: "u_glob" },
        { userId: "u_roommod" },
      ]) {
        await expect(svc.mute(R, actor, target, 600)).rejects.toMatchObject({
          code: ErrorCode.FORBIDDEN,
          message: "不能对房主或其他房管操作",
        });
      }
    }
    expect(await holder.r.hgetall(mutedListKey)).toEqual({});
    expect(mocks.publishEvent).not.toHaveBeenCalled();
    expect(await logOf()).toEqual([]);
  });

  it("房主可以禁言房管；管理员谁都能禁言", async () => {
    expect(await svc.mute(R, "u_owner", { userId: "u_mod2" }, 600)).toEqual({ ok: true, identity: "u_mod2" });
    expect(await svc.mute(R, "u_admin", { userId: "u_mod" }, 600)).toEqual({ ok: true, identity: "u_mod" });
    expect(await svc.mute(R, "u_glob", { userId: "u_roommod" }, 600)).toEqual({ ok: true, identity: "u_roommod" });
  });

  it("时长不对（超过 30 天、比「本场」还小）→ 拒绝；没给目标 → 目标无效", async () => {
    await expect(svc.mute(R, "u_owner", { userId: "u_vip" }, 30 * 24 * 3600 + 1)).rejects.toMatchObject({
      message: "禁言时长不对",
    });
    await expect(svc.mute(R, "u_owner", { userId: "u_vip" }, -2)).rejects.toMatchObject({ message: "禁言时长不对" });
    await expect(svc.mute(R, "u_owner", { userId: "u_vip" }, 30 * 24 * 3600)).resolves.toEqual({ ok: true, identity: "u_vip" });
    await expect(svc.mute(R, "u_owner", {}, 600)).rejects.toMatchObject({ message: "目标无效" });
    // 被拒绝的那几次没留下任何禁言，只有最后那次 30 天的生效
    expect(Object.keys(await holder.r.hgetall(mutedListKey))).toEqual(["u_vip"]);
  });

  it("解除禁言：本人又能发言了，名单里也摘掉；没有权力的人不能解除", async () => {
    await svc.mute(R, "u_owner", { userId: "u_vip" }, 0);
    await expect(svc.unmute(R, "u_vip", "u_vip")).rejects.toMatchObject({ code: ErrorCode.FORBIDDEN });
    expect(await svc.unmute(R, "u_mod", "u_vip")).toEqual({ ok: true });
    expect(await holder.r.exists(Keys.roomMuted(R, "u_vip"))).toBe(0);
    expect(await holder.r.hget(mutedListKey, "u_vip")).toBeNull();
    expect((await logOf())[0]).toMatchObject({ actorId: "u_mod", action: "unmute", detail: { identity: "u_vip", name: "观众丙" } });
    await expect(svc.unmute(R, "u_owner", "")).rejects.toMatchObject({ message: "目标无效" });
  });
});

describe("踢出 / 拉黑", () => {
  let svc: ModerationService;
  beforeEach(() => {
    svc = new ModerationService();
  });

  it("踢出：断流、从在线名单摘掉、10 分钟内不能再进、通知客户端退出、记日志", async () => {
    holder.r.seedZset(Keys.roomViewersUser(R), [["u_vip", 1], ["u_mod", 2]]);
    const before = Date.now();
    const out = await svc.kick(R, "u_mod", { userId: "u_vip" });
    expect(out).toMatchObject({ ok: true, identity: "u_vip" });
    expect(out.until).toBeGreaterThanOrEqual(before + KICK_DURATION_SEC * 1000);
    expect(KICK_DURATION_SEC).toBe(600);
    expect(await holder.r.ttl(Keys.roomKicked(R, "u_vip"))).toBe(600);
    expect(await holder.r.zcount(Keys.roomViewersUser(R), "-inf", "+inf")).toBe(1); // 只剩房管自己
    expect(mocks.revokeRoomPlaySession).toHaveBeenCalledWith("u:u_vip", R);
    expect(mocks.publishEvent).toHaveBeenCalledWith(EVT.ROOM_KICK, {
      roomId: R,
      userId: "u_vip",
      guestId: undefined,
      until: out.until,
      permanent: false,
    });
    expect(await logOf()).toEqual([
      {
        actorId: "u_mod",
        action: "kick",
        detail: { identity: "u_vip", name: "观众丙", durationSec: 600 },
        ts: expect.any(Number),
      },
    ]);
  });

  it("踢出游客：断的是游客的播放凭据", async () => {
    await svc.kick(R, "u_owner", { guestId: "g_1" });
    expect(await holder.r.ttl(Keys.roomKicked(R, "g_1"))).toBe(600);
    expect(mocks.revokeRoomPlaySession).toHaveBeenCalledWith("g:g_1", R);
    expect(mocks.publishEvent).toHaveBeenCalledWith(EVT.ROOM_KICK, {
      roomId: R,
      userId: undefined,
      guestId: "g_1",
      until: expect.any(Number),
      permanent: false,
    });
  });

  it("拉黑：永远不能进这个直播间 + 永久禁言（双保险）+ 立刻断流；黑名单里能看到", async () => {
    holder.r.seedZset(Keys.roomViewersUser(R), [["u_vip", 1]]);
    expect(await svc.blacklist(R, "u_mod", { userId: "u_vip" })).toEqual({ ok: true, identity: "u_vip" });
    expect(await holder.r.sismember(Keys.roomBlacklist(R), "u_vip")).toBe(1);
    expect(await holder.r.ttl(Keys.roomMuted(R, "u_vip"))).toBe(-1);
    expect(await holder.r.zcount(Keys.roomViewersUser(R), "-inf", "+inf")).toBe(0);
    expect(mocks.revokeRoomPlaySession).toHaveBeenCalledWith("u:u_vip", R);
    expect(mocks.publishEvent).toHaveBeenCalledWith(EVT.ROOM_KICK, {
      roomId: R,
      userId: "u_vip",
      guestId: undefined,
      permanent: true,
    });
    expect(await svc.blacklistUsers(R, "u_owner")).toEqual([{ identity: "u_vip", name: "观众丙" }]);
    expect((await svc.mutedUsers(R, "u_owner"))[0]).toMatchObject({ identity: "u_vip", expiresAt: 0 });
  });

  it("解除拉黑：可以进了（禁言不会跟着解除，要单独解）", async () => {
    await svc.blacklist(R, "u_owner", { userId: "u_vip" });
    expect(await svc.unblacklist(R, "u_owner", "u_vip")).toEqual({ ok: true });
    expect(await holder.r.sismember(Keys.roomBlacklist(R), "u_vip")).toBe(0);
    expect(await svc.blacklistUsers(R, "u_owner")).toEqual([]);
    expect(await holder.r.exists(Keys.roomMuted(R, "u_vip"))).toBe(1);
    await expect(svc.unblacklist(R, "u_owner", "")).rejects.toMatchObject({ message: "目标无效" });
  });

  it("房管不能踢出 / 拉黑房主、别的房管、管理员；没有权力的人谁都不能动", async () => {
    for (const actor of ["u_mod", "u_roommod"]) {
      for (const target of [{ userId: "u_owner" }, { userId: "u_mod2" }, { userId: "u_admin" }, { userId: "u_roommod" }]) {
        await expect(svc.kick(R, actor, target)).rejects.toMatchObject({ message: "不能对房主或其他房管操作" });
        await expect(svc.blacklist(R, actor, target)).rejects.toMatchObject({ message: "不能对房主或其他房管操作" });
      }
    }
    await expect(svc.kick(R, "u_vip", { userId: "u_vip" })).rejects.toMatchObject({ message: "你在这个直播间没有管理权限" });
    await expect(svc.blacklist(R, undefined, { userId: "u_vip" })).rejects.toMatchObject({ code: ErrorCode.FORBIDDEN });
    await expect(svc.kick(R, "u_owner", {})).rejects.toMatchObject({ message: "目标无效" });
    expect(mocks.revokeRoomPlaySession).not.toHaveBeenCalled();
    expect(mocks.publishEvent).not.toHaveBeenCalled();
    expect(await holder.r.smembers(Keys.roomBlacklist(R))).toEqual([]);
  });
});

describe("禁言名单 / 黑名单 / 治理日志：只给有房管权力的人看", () => {
  let svc: ModerationService;
  beforeEach(() => {
    svc = new ModerationService();
  });

  it("过滤过期项；本场（-1）和永久（0）原样给出；游客显示脱敏名；注册用户一次 IN 查询取名", async () => {
    const now = Date.now();
    holder.r.seedHash(mutedListKey, {
      u_vip: "0", // 永久
      u_mod: String(now + 60_000), // 生效中
      u_owner: "-1", // 本场
      u_admin: String(now - 1000), // 已过期
      guest_abcd: "0", // 游客
    });

    const out = await svc.mutedUsers(R, "u_owner");

    expect(out.map((o) => o.identity).sort()).toEqual(["guest_abcd", "u_mod", "u_owner", "u_vip"]);
    expect(out.find((o) => o.identity === "u_vip")).toMatchObject({ name: "观众丙", expiresAt: 0 });
    expect(out.find((o) => o.identity === "u_owner")).toMatchObject({ name: "主播", expiresAt: -1 });
    expect(out.find((o) => o.identity === "u_mod")?.expiresAt).toBe(now + 60_000);
    expect(out.find((o) => o.identity === "guest_abcd")?.name).toBe("游客_abcd");
    // 1 次 hgetall + 1 条 IN 查询（且只查未过期、非游客的 u_ 前缀身份）
    expect(holder.r.roundTrips).toBe(1);
    expect(db.q).toHaveBeenCalledTimes(1);
    expect(db.q.mock.calls[0]![1]).toEqual(["u_vip", "u_mod", "u_owner"]);
  });

  it("无禁用项时返回空，不查用户", async () => {
    expect(await svc.mutedUsers(R, "u_owner")).toEqual([]);
    expect(db.q).not.toHaveBeenCalled();
  });

  it("和房间无关的人、没登录的人 → 403，不去查用户资料；房管和「房管」权限点账号可以看", async () => {
    for (const read of [
      (actor?: string) => svc.mutedUsers(R, actor),
      (actor?: string) => svc.blacklistUsers(R, actor),
      (actor?: string) => svc.moderationLog(R, actor),
    ]) {
      await expect(read("u_vip")).rejects.toMatchObject({ code: ErrorCode.FORBIDDEN });
      await expect(read(undefined)).rejects.toMatchObject({ code: ErrorCode.FORBIDDEN });
      expect(await read("u_mod")).toEqual([]);
      expect(await read("u_roommod")).toEqual([]);
    }
    expect(db.q).not.toHaveBeenCalled();
  });

  it("治理日志：谁禁言了谁（最新的在前）", async () => {
    await svc.mute(R, "u_mod", { userId: "u_vip" }, 600);
    await svc.mute(R, "u_owner", { guestId: "g_1" }, 0);
    const log = await svc.moderationLog(R, "u_owner");
    expect(log.map((e: { action: string; detail: { identity: string } }) => [e.action, e.detail.identity])).toEqual([
      ["mute", "g_1"],
      ["mute", "u_vip"],
    ]);
  });
});

describe("下播自动解除「本场」禁言", () => {
  it("收到「下播」：本场的禁言解除，定时的和永久的保留；「开播」不动任何禁言", async () => {
    const svc = new ModerationService();
    svc.onModuleInit();
    await svc.mute(R, "u_owner", { userId: "u_mod" }, -1); // 本场
    await svc.mute(R, "u_owner", { guestId: "g_1" }, -1); // 本场
    await svc.mute(R, "u_owner", { userId: "u_vip" }, 0); // 永久
    await svc.mute(R, "u_owner", { userId: "u_mod2" }, 3600); // 1 小时
    const flush = () => new Promise<void>((r) => setImmediate(r));

    eventBus.emit(EVT.ROOM_STATUS, { roomId: R, status: "active" });
    await flush();
    expect(await holder.r.exists(Keys.roomMuted(R, "u_mod"))).toBe(1);

    eventBus.emit(EVT.ROOM_STATUS, { roomId: R, status: "idle" });
    await flush();
    expect(await holder.r.exists(Keys.roomMuted(R, "u_mod"))).toBe(0);
    expect(await holder.r.exists(Keys.roomMuted(R, "g_1"))).toBe(0);
    expect(await holder.r.exists(Keys.roomMuted(R, "u_vip"))).toBe(1);
    expect(await holder.r.ttl(Keys.roomMuted(R, "u_mod2"))).toBe(3600);
    expect(Object.keys(await holder.r.hgetall(mutedListKey)).sort()).toEqual(["u_mod2", "u_vip"]);
  });

  it("别的房间下播不影响这个房间", async () => {
    const svc = new ModerationService();
    svc.onModuleInit();
    await svc.mute(R, "u_owner", { userId: "u_vip" }, -1);
    eventBus.emit(EVT.ROOM_STATUS, { roomId: "r_other", status: "idle" });
    await new Promise<void>((r) => setImmediate(r));
    expect(await holder.r.exists(Keys.roomMuted(R, "u_vip"))).toBe(1);
  });
});
