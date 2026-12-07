import { beforeEach, describe, expect, it, vi } from "vitest";
import { ErrorCode, Keys } from "@starlive/shared";
import { FakeRedis, makeRedisPipeline } from "../common/__testutils__/fake-redis";

/**
 * 弹幕服务单测（内存版 Redis，不连真实依赖）：
 * - 发言频率限制（5 秒 8 条）
 * - 敏感词打码：命中的部分换成 ***，消息照发（关键字、单字、正则）
 * - 自动禁言：10 分钟 60 条 / 1 分钟 25 条 / 10 分钟 5 次违禁 → 本房间禁言 10 分钟，再犯翻倍
 * - 导入的直播间不能发弹幕（也就不参与内容治理）
 * mock room-store / user-store / runtime-config / event-bus。
 */
const holder = vi.hoisted(() => ({ r: null as unknown as FakeRedis }));
const mocks = vi.hoisted(() => ({
  getRoom: vi.fn(),
  getUserById: vi.fn(),
  runtimeConfig: vi.fn(),
  publishEvent: vi.fn(),
}));

vi.mock("../common/redis", () => ({
  redis: () => holder.r,
  redisPipeline: <T>(fn: (p: unknown) => void) => makeRedisPipeline(holder.r)<T>(fn as never),
}));
vi.mock("../common/room-store", () => ({ getRoom: mocks.getRoom }));
vi.mock("../common/user-store", () => ({ getUserById: mocks.getUserById }));
vi.mock("../common/runtime-config", () => ({ runtimeConfig: mocks.runtimeConfig }));
vi.mock("../common/event-bus", () => ({
  EVT: { DANMAKU: "danmaku", MUTE: "mute" },
  publishEvent: mocks.publishEvent,
}));

import { invalidateCache } from "../common/cache";
import { DanmakuService, SPAM_LIMITS, autoMuteDurationSec, spamReason } from "./danmaku.service";

const ROOM = "room_1";
const normalRoom = { id: ROOM, ownerId: "owner_1", roomType: "normal", status: "active", banned: false };
const me = { id: "u_1", name: "小张", username: "u1", avatarUrl: "/a.png", banned: "false", muted: "false" };
type Rejected = { code: number; message: string };
type Sent = { id: string; content: string };

/** 发一条弹幕；被拒绝时不抛，把异常返回来（方便连发） */
async function say(svc: DanmakuService, content = "哈哈", who: { userId?: string; guestId?: string } = { userId: "u_1" }) {
  try {
    return (await svc.send({ roomId: ROOM, content, name: "小张", ...who })) as Sent;
  } catch (e) {
    return e as Rejected;
  }
}
const isSent = (r: Sent | Rejected): r is Sent => !("code" in r && "message" in r);
/**
 * 以「每分钟 20 条」的速度连发 n 条：踩不到 1 分钟 25 条的线，但 3 分钟就能超过 10 分钟 60 条。
 */
async function steady(svc: DanmakuService, n: number, content = "哈哈", who?: { userId?: string; guestId?: string }) {
  let last: Sent | Rejected = { code: 0, message: "" };
  let inMinute = 0;
  for (let i = 0; i < n; i++) {
    if (i > 0 && i % 8 === 0) holder.r.advanceSeconds(5);
    inMinute += 1;
    if (inMinute === 20 && i < n - 1) {
      holder.r.advanceSeconds(61);
      inMinute = 0;
    }
    last = await say(svc, content, who);
  }
  return last;
}
/**
 * 连发 n 条。每 8 条把假时钟拨 5 秒，绕开「5 秒 8 条」的发言频率限制：
 * 所以 n 条总共只花 (n-1)/8 个 5 秒，1 分钟 / 10 分钟的刷屏窗口都还在（1 分钟 25 条的线很快就会踩到）。
 */
async function burst(svc: DanmakuService, n: number, content = "哈哈", who?: { userId?: string; guestId?: string }) {
  let last: Sent | Rejected = { code: 0, message: "" };
  for (let i = 0; i < n; i++) {
    if (i > 0 && i % 8 === 0) holder.r.advanceSeconds(5);
    last = await say(svc, content, who);
  }
  return last;
}

describe("DanmakuService.checkRate（incr+expire 原子化）", () => {
  let svc: DanmakuService;

  beforeEach(() => {
    holder.r = new FakeRedis();
    svc = new DanmakuService();
  });

  // 通过 eval 单条命令实现限流：RATE_WINDOW_SEC=5s 内 RATE_MAX=8 条
  const check = (id: string) =>
    (svc as unknown as { checkRate(id: string): Promise<boolean> }).checkRate(id);

  it("窗口内前 8 条放行，第 9 条拒绝", async () => {
    const results: boolean[] = [];
    for (let i = 0; i < 9; i++) results.push(await check("u_1"));
    expect(results.slice(0, 8).every(Boolean)).toBe(true);
    expect(results[8]).toBe(false);
  });

  it("每次判定仅一次往返（单条 eval，非 incr+expire 两条）", async () => {
    await check("u_1");
    expect(holder.r.roundTrips).toBe(1);
  });

  it("不同身份独立计数", async () => {
    for (let i = 0; i < 8; i++) await check("u_1");
    // u_1 已到上限，u_2 仍应放行
    expect(await check("u_2")).toBe(true);
  });
});

describe("自动禁言的规则", () => {
  it("时长：第 1 次 10 分钟，之后每次翻倍，最长 12 小时", () => {
    expect(SPAM_LIMITS).toEqual({ per10m: 60, per1m: 25, hits10m: 5 });
    expect([1, 2, 3, 4].map(autoMuteDurationSec)).toEqual([600, 1200, 2400, 4800]);
    expect(autoMuteDurationSec(7)).toBe(38_400);
    expect(autoMuteDurationSec(8)).toBe(43_200);
    expect(autoMuteDurationSec(30)).toBe(43_200);
    expect(autoMuteDurationSec(0)).toBe(600);
    expect(autoMuteDurationSec(Number.NaN)).toBe(600);
  });

  it("刷屏线：条数要「超过」，违禁次数「达到」就算", () => {
    expect(spamReason({ per10m: 60, per1m: 25, hits10m: 4 })).toBeNull();
    expect(spamReason({ per10m: 61, per1m: 0, hits10m: 0 })).toBe("10 分钟内发言超过 60 条");
    expect(spamReason({ per10m: 20, per1m: 26, hits10m: 0 })).toBe("1 分钟内发言超过 25 条");
    expect(spamReason({ per10m: 3, per1m: 3, hits10m: 5 })).toBe("10 分钟内 5 次发送违禁内容");
  });
});

describe("DanmakuService.send", () => {
  let svc: DanmakuService;

  beforeEach(() => {
    holder.r = new FakeRedis();
    invalidateCache();
    vi.clearAllMocks();
    mocks.getRoom.mockResolvedValue(normalRoom);
    mocks.runtimeConfig.mockResolvedValue("false");
    mocks.getUserById.mockImplementation(async (id: string) => (id === "u_1" ? me : null));
    svc = new DanmakuService();
  });

  it("空弹幕、超长弹幕不收", async () => {
    expect(await say(svc, "   ")).toMatchObject({ code: ErrorCode.INVALID_AMOUNT, message: "弹幕不能为空" });
    expect(await say(svc, "字".repeat(31))).toMatchObject({ message: "弹幕最长 30 字符" });
    expect(await say(svc, "字".repeat(30))).not.toHaveProperty("code");
    expect(mocks.publishEvent).toHaveBeenCalledTimes(1);
  });

  it("导入的直播间仅可观看：不能发弹幕，也不记刷屏账", async () => {
    mocks.getRoom.mockResolvedValue({ ...normalRoom, roomType: "redirect" });
    expect(await say(svc, "你好", { guestId: "g_1" })).toMatchObject({
      code: ErrorCode.FORBIDDEN,
      message: "该直播间仅可观看",
    });
    expect(await holder.r.exists(Keys.roomSpam10m(ROOM, "g_1"))).toBe(0);
    expect(mocks.publishEvent).not.toHaveBeenCalled();
  });

  it("敏感词打码：关键字、单字、正则命中的部分换成 ***，消息照发（存和广播的都是打码后的）", async () => {
    holder.r.seedSet(Keys.adminSensitiveWords, ["赌博", "加微信", "B", "/加.{0,3}微信/i"]);

    const a = await say(svc, "想赌博吗");
    const b = await say(svc, "加我微信聊"); // 关键字「加微信」没连着，但正则命中
    const c = await say(svc, "b站直播"); // 单个字母，不分大小写
    const d = await say(svc, "今天天气不错"); // 没命中：原样
    const e = await say(svc, "加微信");

    expect([a, b, c, d, e].map((m) => (m as Sent).content)).toEqual(["想***吗", "****聊", "***站直播", "今天天气不错", "***"]);
    // 敏感词在后台换了以后 60 秒内生效：这里每次用例都清了缓存
    expect(mocks.publishEvent).toHaveBeenCalledWith("danmaku", expect.objectContaining({ content: "想***吗" }));
    expect((await svc.recent(ROOM)).map((m) => m.content)).toEqual(["想***吗", "****聊", "***站直播", "今天天气不错", "***"]);
  });

  it("写错词条（存量脏数据）自动跳过，不影响发言", async () => {
    holder.r.seedSet(Keys.adminSensitiveWords, ["/([a-z/", "", "   "]);
    expect(await say(svc, "正常发言")).toMatchObject({ content: "正常发言" });
  });

  it("被房间禁言：定时禁言提示还剩多久，永久 / 本场的只说被禁言了", async () => {
    const key = Keys.roomMuted(ROOM, "u_1");
    await holder.r.set(key, "1", "EX", 600);
    expect(await say(svc)).toMatchObject({ code: ErrorCode.ROOM_MUTED, message: "你已被房间禁言，10 分钟后恢复" });
    await holder.r.set(key, "1", "EX", 3700);
    expect(await say(svc)).toMatchObject({ message: "你已被房间禁言，1 小时 2 分钟后恢复" });
    await holder.r.set(key, "1");
    expect(await say(svc)).toMatchObject({ message: "你已被房间禁言" });
    expect(mocks.publishEvent).not.toHaveBeenCalled();
  });

  it("1 分钟内超过 25 条：第 26 条不发，本人被本房间禁言 10 分钟，并收到提示", async () => {
    expect(isSent(await burst(svc, 25))).toBe(true);
    expect(await burst(svc, 1)).toMatchObject({
      code: ErrorCode.ROOM_MUTED,
      message: "1 分钟内发言超过 25 条，已被禁言 10 分钟",
    });
    expect(await holder.r.ttl(Keys.roomMuted(ROOM, "u_1"))).toBe(600);
    expect(mocks.publishEvent).toHaveBeenCalledWith("mute", {
      roomId: ROOM,
      userId: "u_1",
      guestId: undefined,
      durationSec: 600,
      reason: "1 分钟内发言超过 25 条",
    });
    // 禁言期间再发：不发、提示剩余时间；别的房间不受影响
    expect(await say(svc)).toMatchObject({ code: ErrorCode.ROOM_MUTED, message: "你已被房间禁言，10 分钟后恢复" });
    expect(await holder.r.exists(Keys.roomMuted("room_other", "u_1"))).toBe(0);
  });

  it("10 分钟内超过 60 条：第 61 条触发自动禁言；治理日志里记一笔（操作人 = system）", async () => {
    expect(isSent(await steady(svc, 60))).toBe(true);
    expect(await steady(svc, 1)).toMatchObject({
      code: ErrorCode.ROOM_MUTED,
      message: "10 分钟内发言超过 60 条，已被禁言 10 分钟",
    });
    const log = (await holder.r.lrange(Keys.roomModerationLog(ROOM), 0, -1)).map((e) => JSON.parse(e));
    expect(log).toEqual([
      {
        actorId: "system",
        action: "auto_mute",
        detail: { identity: "u_1", name: "小张", durationSec: 600, reason: "10 分钟内发言超过 60 条" },
        ts: expect.any(Number),
      },
    ]);
  });

  it("10 分钟内 5 次发违禁内容：前 4 次打码照发，第 5 次触发自动禁言", async () => {
    holder.r.seedSet(Keys.adminSensitiveWords, ["赌博"]);
    for (let i = 0; i < 4; i++) expect(await say(svc, "来赌博啊")).toMatchObject({ content: "来***啊" });
    expect(await say(svc, "来赌博啊")).toMatchObject({
      code: ErrorCode.ROOM_MUTED,
      message: "10 分钟内 5 次发送违禁内容，已被禁言 10 分钟",
    });
    expect(await holder.r.exists(Keys.roomMuted(ROOM, "u_1"))).toBe(1);
  });

  it("再犯翻倍：禁言期满后又刷屏 → 20 分钟；24 小时内没再犯就从头算", async () => {
    await steady(svc, 61);
    expect(await holder.r.ttl(Keys.roomMuted(ROOM, "u_1"))).toBe(600);

    holder.r.advanceSeconds(601); // 禁言期满
    expect(await steady(svc, 61)).toMatchObject({ message: "10 分钟内发言超过 60 条，已被禁言 20 分钟" });
    expect(await holder.r.ttl(Keys.roomMuted(ROOM, "u_1"))).toBe(1200);

    holder.r.advanceSeconds(1201);
    await steady(svc, 61);
    expect(await holder.r.ttl(Keys.roomMuted(ROOM, "u_1"))).toBe(2400);

    holder.r.advanceSeconds(2401 + 24 * 3600); // 禁言期满，而且一整天没再犯
    await steady(svc, 61);
    expect(await holder.r.ttl(Keys.roomMuted(ROOM, "u_1"))).toBe(600);
  });

  it("游客刷屏一样会被本房间自动禁言（按游客身份记）", async () => {
    await steady(svc, 61, "哈哈哈", { guestId: "g_spam" });
    expect(await holder.r.exists(Keys.roomMuted(ROOM, "g_spam"))).toBe(1);
    expect(await holder.r.exists(Keys.roomMuted(ROOM, "u_1"))).toBe(0);
  });

  it("计数按房间分开：在这个房间里发的条数不算到别的房间", async () => {
    await steady(svc, 30);
    mocks.getRoom.mockResolvedValue({ ...normalRoom, id: "room_other" });
    const other = await svc.send({ roomId: "room_other", content: "hi", userId: "u_1", name: "x" });
    expect(other.content).toBe("hi");
    expect(await holder.r.get(Keys.roomSpam10m("room_other", "u_1"))).toBe("1");
    expect(await holder.r.get(Keys.roomSpam10m(ROOM, "u_1"))).toBe("30");
  });

  it("正常发言最多留 150 条（旧的被截掉）", async () => {
    // 每 100 秒发 8 条（1 分钟、10 分钟的刷屏线都踩不到），发满 160 条
    let n = 0;
    for (let b = 0; b < 20; b++) {
      holder.r.advanceSeconds(100);
      expect(isSent(await burst(svc, 8, `第${n}条`))).toBe(true);
      n += 8;
    }
    const all = await svc.recent(ROOM, 1000);
    expect(all).toHaveLength(150);
    expect(all[149]!.content).toBe("第152条");
  });
});
