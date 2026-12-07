import { beforeEach, describe, expect, it, vi } from "vitest";
import { Keys } from "@starlive/shared";
import { FakeRedis, makeRedisPipeline } from "./__testutils__/fake-redis";

/** 直播间禁言（房管手动禁言和刷屏自动禁言共用）+ 房间治理日志 */
const holder = vi.hoisted(() => ({ r: null as unknown as FakeRedis }));

vi.mock("./redis", () => ({
  redis: () => holder.r,
  redisPipeline: <T>(fn: (p: unknown) => void) => makeRedisPipeline(holder.r)<T>(fn as never),
}));

import { clearRoomMute, clearSessionMutes, muteIdentity, pushModerationLog, setRoomMute } from "./room-mute";

const R = "room_1";
const listKey = `${Keys.room(R)}:muted:list`;

beforeEach(() => {
  holder.r = new FakeRedis();
});

describe("setRoomMute：禁言时长三种写法", () => {
  it("大于 0 = 定时：到点自动解除", async () => {
    await setRoomMute(R, "u_1", 600);
    expect(await holder.r.ttl(Keys.roomMuted(R, "u_1"))).toBe(600);
    const until = Number(await holder.r.hget(listKey, "u_1"));
    expect(until - Date.now()).toBeGreaterThanOrEqual(599_000);
    holder.r.advanceSeconds(601);
    expect(await holder.r.exists(Keys.roomMuted(R, "u_1"))).toBe(0);
  });

  it("0 = 永久；-1 = 本场（下播自动解除，名单里记 -1）", async () => {
    await setRoomMute(R, "u_perm", 0);
    await setRoomMute(R, "u_sess", -1);
    expect(await holder.r.ttl(Keys.roomMuted(R, "u_perm"))).toBe(-1);
    expect(await holder.r.hget(listKey, "u_perm")).toBe("0");
    const ttl = await holder.r.ttl(Keys.roomMuted(R, "u_sess"));
    expect(ttl).toBeGreaterThan(0);
    expect(ttl).toBeLessThanOrEqual(24 * 3600);
    expect(await holder.r.hget(listKey, "u_sess")).toBe("-1");
  });

  it("clearRoomMute：禁言键和名单条目一起清", async () => {
    await setRoomMute(R, "u_1", 0);
    await setRoomMute(R, "u_2", 0);
    await clearRoomMute(R, "u_1");
    expect(await holder.r.exists(Keys.roomMuted(R, "u_1"))).toBe(0);
    expect(Object.keys(await holder.r.hgetall(listKey))).toEqual(["u_2"]);
  });
});

describe("clearSessionMutes：下播只解除「本场」的", () => {
  it("定时的、永久的保留", async () => {
    await setRoomMute(R, "u_sess_a", -1);
    await setRoomMute(R, "g_sess", -1);
    await setRoomMute(R, "u_perm", 0);
    await setRoomMute(R, "u_timed", 3600);
    await clearSessionMutes(R);
    expect(await holder.r.exists(Keys.roomMuted(R, "u_sess_a"))).toBe(0);
    expect(await holder.r.exists(Keys.roomMuted(R, "g_sess"))).toBe(0);
    expect(await holder.r.exists(Keys.roomMuted(R, "u_perm"))).toBe(1);
    expect(await holder.r.ttl(Keys.roomMuted(R, "u_timed"))).toBe(3600);
    expect(Object.keys(await holder.r.hgetall(listKey)).sort()).toEqual(["u_perm", "u_timed"]);
  });

  it("没有本场的禁言时什么都不动", async () => {
    holder.r.roundTrips = 0;
    await clearSessionMutes(R);
    expect(holder.r.roundTrips).toBe(1); // 只读了一次名单
  });
});

describe("pushModerationLog", () => {
  it("最新的在前，最多留 200 条", async () => {
    for (let i = 0; i < 205; i++) await pushModerationLog(R, "u_mod", "mute", { n: i });
    const entries = (await holder.r.lrange(Keys.roomModerationLog(R), 0, -1)).map((e) => JSON.parse(e) as { detail: { n: number } });
    expect(entries).toHaveLength(200);
    expect(entries[0]!.detail.n).toBe(204);
    expect(entries[199]!.detail.n).toBe(5);
  });
});

describe("muteIdentity", () => {
  it("登录用户按用户 ID，游客按游客 ID；都没有返回 null", () => {
    expect(muteIdentity({ userId: "u_1", guestId: "g_1" })).toBe("u_1");
    expect(muteIdentity({ guestId: "g_1" })).toBe("g_1");
    expect(muteIdentity({})).toBeNull();
  });
});
