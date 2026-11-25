import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/**
 * 播放会话（流地址鉴权凭据）的授权范围：
 *   - 房间级会话：只能看「这个房间」的流（主画面 / 混流 / 按需转推 / 外部源转推 / 麦位），别的房间不行
 *   - 绝不能看私密通话的流（pv_ / pvo_）——那是通话级会话的事
 *   - 通话级会话：只能看这一路通话的两条流
 *   - 会话到期即失效（不发心跳 90 秒内断流）、游客与登录用户同一套规则；吊销后立刻失效
 * redis 用内存假实现（带 TTL），不连真实依赖。
 */
const store = vi.hoisted(() => {
  const kv = new Map<string, { type: "hash" | "string"; value: Map<string, string> | string; expiresAt: number }>();
  const live = (key: string) => {
    const e = kv.get(key);
    if (!e) return undefined;
    if (e.expiresAt <= Date.now()) {
      kv.delete(key);
      return undefined;
    }
    return e;
  };
  const client = {
    hset: vi.fn(async (key: string, obj: Record<string, string>) => {
      const e = kv.get(key) ?? { type: "hash", value: new Map(), expiresAt: Infinity };
      for (const [k, v] of Object.entries(obj)) (e.value as Map<string, string>).set(k, v);
      kv.set(key, e);
    }),
    hgetall: vi.fn(async (key: string) => Object.fromEntries((live(key)?.value as Map<string, string>) ?? [])),
    pexpire: vi.fn(async (key: string, ms: number) => {
      const e = live(key);
      if (!e) return false;
      e.expiresAt = Date.now() + ms;
      return true;
    }),
    set: vi.fn(async (key: string, value: string, ...args: unknown[]) => {
      const i = args.indexOf("PX");
      kv.set(key, { type: "string", value, expiresAt: i >= 0 ? Date.now() + Number(args[i + 1]) : Infinity });
    }),
    get: vi.fn(async (key: string) => (live(key)?.value as string) ?? null),
    del: vi.fn(async (...keys: string[]) => {
      for (const k of keys) kv.delete(k);
    }),
    reset: () => kv.clear(),
  };
  return { client, kv };
});
vi.mock("./redis", () => ({ redis: () => store.client }));

// 房间表：stream_key → 房间；按 id 查存在性与封禁
const rooms = vi.hoisted(() => ({
  byKey: new Map<string, string>(),
  byId: new Map<string, { banned: boolean }>(),
}));
vi.mock("./mysql", () => ({
  q1: vi.fn(async (sql: string, params: unknown[] = []) => {
    const id = String(params[0]);
    if (String(sql).includes("stream_key = ?")) {
      const roomId = rooms.byKey.get(id);
      return roomId ? { id: roomId, banned: rooms.byId.get(roomId)?.banned ? 1 : 0 } : null;
    }
    const r = rooms.byId.get(id);
    return r ? { id, banned: r.banned ? 1 : 0 } : null;
  }),
}));

vi.mock("./mic-store", () => ({
  getMicApplication: vi.fn(async (id: string) => (id === "mic_in_room" ? { roomId: "room_a" } : { roomId: "room_other" })),
}));

vi.mock("../external/external-store", () => ({
  getExternalSource: vi.fn(async (id: string) => (id === "in_room" ? { roomId: "room_a" } : { roomId: "room_other" })),
}));

const tvbox = vi.hoisted(() => ({ valid: new Set<string>() }));
vi.mock("../tvbox/tvbox.service", () => ({
  authorizeTvboxToken: vi.fn(async (token: string) => (tvbox.valid.has(token) ? { userId: "u_member" } : null)),
}));

import { invalidateCache } from "./cache";
import {
  authorizeStreamPath,
  callPlaySession,
  callMonitorSession,
  issueRoomPlaySession,
  PLAY_SESSION_CACHE_MS,
  revokeCallPlaySession,
  revokePlaySession,
  renewRoomPlaySession,
  streamPathOf,
  withPlayToken,
} from "./play-session";

beforeEach(() => {
  vi.clearAllMocks();
  store.client.reset();
  invalidateCache();
  vi.useRealTimers();
  rooms.byKey = new Map([["room_a_key", "room_a"], ["room_b_key", "room_b"]]);
  rooms.byId = new Map([
    ["room_a", { banned: false }],
    ["room_b", { banned: false }],
    ["room_banned", { banned: true }],
    ["room_od", { banned: false }],
  ]);
});

afterEach(() => {
  vi.useRealTimers();
});

describe("issueRoomPlaySession / renewRoomPlaySession", () => {
  it("同一观众同一房间复用同一个 sid；不同房间 / 不同观众是不同 sid", async () => {
    const a1 = await issueRoomPlaySession({ subject: "u:u1", roomId: "room_a", ttlMs: 90_000 });
    const a2 = await issueRoomPlaySession({ subject: "u:u1", roomId: "room_a", ttlMs: 90_000 });
    const b = await issueRoomPlaySession({ subject: "u:u1", roomId: "room_b", ttlMs: 90_000 });
    const other = await issueRoomPlaySession({ subject: "u:u2", roomId: "room_a", ttlMs: 90_000 });
    expect(a1).toBe(a2);
    expect(new Set([a1, b, other]).size).toBe(3);
  });

  it("续期：只有本人的、同一房间的房间级会话可以续；别人的 / 别的房间的 / 通话级的都不行", async () => {
    const sid = await issueRoomPlaySession({ subject: "u:u1", roomId: "room_a", ttlMs: 90_000 });
    expect(await renewRoomPlaySession(sid, "u:u1", "room_a", 60_000)).toBe(true);
    expect(await renewRoomPlaySession(sid, "u:u2", "room_a", 60_000)).toBe(false);
    expect(await renewRoomPlaySession(sid, "u:u1", "room_b", 60_000)).toBe(false);
    expect(await renewRoomPlaySession("nope", "u:u1", "room_a", 60_000)).toBe(false);

    const call = await callPlaySession("pv_1", 60_000);
    expect(await renewRoomPlaySession(call, "u:u1", "room_a", 60_000)).toBe(false);
  });

  it("会话到期即失效（不发心跳 90 秒内断流）；按时续期的仍然有效", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(1_000_000);
    const idle = await issueRoomPlaySession({ subject: "u:u1", roomId: "room_a", ttlMs: 30_000 });
    const user = await issueRoomPlaySession({ subject: "u:u1", roomId: "room_b", ttlMs: 30_000 });
    vi.setSystemTime(1_000_000 + 20_000);
    expect(await renewRoomPlaySession(user, "u:u1", "room_b", 30_000)).toBe(true);
    invalidateCache();
    vi.setSystemTime(1_000_000 + 40_000);
    expect(await authorizeStreamPath("room_a_key", idle)).toBe(false);
    expect(await authorizeStreamPath("room_b_key", user)).toBe(true);
  });
});

describe("authorizeStreamPath：房间级会话的授权范围", () => {
  it("可以看本房间的：主画面、混流、按需转推、外部源转推、麦位", async () => {
    const sid = await issueRoomPlaySession({ subject: "u:u1", roomId: "room_a", ttlMs: 90_000 });
    for (const p of ["room_a_key", "mix_room_a", "od_room_od" /* 不属于 room_a → 应拒绝，见下一条 */, "ext_in_room", "mic_in_room"]) {
      const ok = await authorizeStreamPath(p, sid);
      // od_ 的路径名就是 roomId；room_od 不是 room_a
      expect(ok).toBe(p === "od_room_od" ? false : true);
    }
  });

  it("混流 / 按需转推的流路径名 = 前缀 + 房间 ID（mix_ 4 个字符、od_ 3 个）：本房间的会话能看，别的房间不能", async () => {
    // 两种前缀曾共用一个截断长度：od_room_x 被截成 oom_x → 查不到房间 → 所有按需转推频道（导入的 flv 源）
    // 一律 403。上面那条用例只断言了「别的房间不能看」，所以没拦住；这里两种前缀都要有正向断言。
    const odSid = await issueRoomPlaySession({ subject: "u:u1", roomId: "room_od", ttlMs: 90_000 });
    expect(await authorizeStreamPath("od_room_od", odSid)).toBe(true);
    expect(await authorizeStreamPath("mix_room_od", odSid)).toBe(true);
    expect(await authorizeStreamPath("od_room_od9", odSid)).toBe(false);
    const otherSid = await issueRoomPlaySession({ subject: "u:u2", roomId: "room_a", ttlMs: 90_000 });
    expect(await authorizeStreamPath("od_room_od", otherSid)).toBe(false);
  });

  it("不能看别的房间的流，也不能看被封禁房间的流", async () => {
    const sid = await issueRoomPlaySession({ subject: "u:u1", roomId: "room_a", ttlMs: 90_000 });
    expect(await authorizeStreamPath("room_b_key", sid)).toBe(false);
    expect(await authorizeStreamPath("mix_room_b", sid)).toBe(false);
    expect(await authorizeStreamPath("mic_other", sid)).toBe(false);
    expect(await authorizeStreamPath("ext_other", sid)).toBe(false);

    rooms.byKey.set("banned_key", "room_banned");
    const bannedSid = await issueRoomPlaySession({ subject: "u:u1", roomId: "room_banned", ttlMs: 90_000 });
    expect(await authorizeStreamPath("banned_key", bannedSid)).toBe(false);
  });

  it("房间级会话绝不能看私密通话的流；没有凭据 / 乱写的凭据一律拒绝", async () => {
    const sid = await issueRoomPlaySession({ subject: "u:u1", roomId: "room_a", ttlMs: 90_000 });
    expect(await authorizeStreamPath("pv_x", sid)).toBe(false);
    expect(await authorizeStreamPath("pvo_x", sid)).toBe(false);
    expect(await authorizeStreamPath("room_a_key", undefined)).toBe(false);
    expect(await authorizeStreamPath("room_a_key", "")).toBe(false);
    expect(await authorizeStreamPath("room_a_key", "garbage")).toBe(false);
    expect(await authorizeStreamPath("room_a_key", "x".repeat(500))).toBe(false);
  });

  it("吊销后立刻失效（不等缓存过期）", async () => {
    const sid = await issueRoomPlaySession({ subject: "u:u1", roomId: "room_a", ttlMs: 90_000 });
    expect(await authorizeStreamPath("room_a_key", sid)).toBe(true);
    await revokePlaySession(sid);
    expect(await authorizeStreamPath("room_a_key", sid)).toBe(false);
    void PLAY_SESSION_CACHE_MS;
  });

  it("到期后失效（最多再活一个缓存周期）", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(0);
    const sid = await issueRoomPlaySession({ subject: "u:u1", roomId: "room_a", ttlMs: 30_000 });
    expect(await authorizeStreamPath("room_a_key", sid)).toBe(true);
    vi.setSystemTime(29_000);
    invalidateCache();
    expect(await authorizeStreamPath("room_a_key", sid)).toBe(true);
    vi.setSystemTime(31_000 + PLAY_SESSION_CACHE_MS);
    invalidateCache();
    expect(await authorizeStreamPath("room_a_key", sid)).toBe(false);
  });
});

describe("authorizeStreamPath：通话级会话", () => {
  it("只能看这一路通话的两条流；不能看任何房间 / 别的通话的流", async () => {
    const sid = await callPlaySession("pv_abc", 120_000);
    expect(await authorizeStreamPath("pv_abc", sid)).toBe(true);
    expect(await authorizeStreamPath("pvo_abc", sid)).toBe(true);
    expect(await authorizeStreamPath("pv_other", sid)).toBe(false);
    expect(await authorizeStreamPath("room_a_key", sid)).toBe(false);
    expect(await authorizeStreamPath("mic_in_room", sid)).toBe(false);
  });

  it("双方共用同一个 sid；通话结束后吊销，再申请会得到新的", async () => {
    const s1 = await callPlaySession("pv_abc", 120_000);
    const s2 = await callPlaySession("pv_abc", 120_000);
    expect(s1).toBe(s2);
    await revokeCallPlaySession("pv_abc");
    expect(await authorizeStreamPath("pv_abc", s1)).toBe(false);
    const s3 = await callPlaySession("pv_abc", 120_000);
    expect(s3).not.toBe(s1);
  });

  it("管理员的监看凭据独立于双方共用的那个：双方的会话不会因为管理员来监看而被影响", async () => {
    const shared = await callPlaySession("pv_abc", 3_600_000);
    const monitor = await callMonitorSession("pv_abc", "u_admin", 60_000);
    expect(monitor).not.toBe(shared);
    expect(await authorizeStreamPath("pvo_abc", monitor)).toBe(true);
    await revokeCallPlaySession("pv_abc");
    // 共用的被吊销；监看的那个是另一条记录（它自己 60 秒后到期）
    expect(await authorizeStreamPath("pv_abc", shared)).toBe(false);
  });
});

describe("authorizeStreamPath：TVBox 订阅凭据", () => {
  it("订阅 token 有效 → 可以看任何未封禁房间的流；无效 / 会员过期 → 拒绝；看不到私密通话", async () => {
    tvbox.valid.add("member-token");
    expect(await authorizeStreamPath("room_a_key", "sub:member-token")).toBe(true);
    expect(await authorizeStreamPath("mix_room_b", "sub:member-token")).toBe(true);
    expect(await authorizeStreamPath("room_a_key", "sub:expired-token")).toBe(false);
    expect(await authorizeStreamPath("pv_abc", "sub:member-token")).toBe(false);

    rooms.byKey.set("banned_key", "room_banned");
    expect(await authorizeStreamPath("banned_key", "sub:member-token")).toBe(false);
  });
});

describe("工具函数", () => {
  it("streamPathOf：从完整路径 /hls/<流路径>/… 取流路径名；拒绝路径穿越与畸形路径", () => {
    expect(streamPathOf("/hls/room_abc/index.m3u8")).toBe("room_abc");
    expect(streamPathOf("/hls/mic_x/seg_1.mp4")).toBe("mic_x");
    expect(streamPathOf("/room_abc/index.m3u8")).toBe("");
    expect(streamPathOf("/hls/hls/index.m3u8")).toBe("hls");
    expect(streamPathOf("/hls/a.b_c-1/x.m3u8")).toBe("a.b_c-1");
    expect(streamPathOf("/hls/.hidden/x")).toBe("");
    expect(streamPathOf("/hls/" + "a".repeat(200) + "/x")).toBe("");
    expect(streamPathOf("/hls/../etc/passwd")).toBe("");
    expect(streamPathOf("/hls/")).toBe("");
    expect(streamPathOf("/hls/a b/c")).toBe("");
  });

  it("withPlayToken：追加凭据（已有查询串用 &），重复调用不重复追加", () => {
    expect(withPlayToken("/hls/x/index.m3u8", "abc")).toBe("/hls/x/index.m3u8?tok=abc");
    expect(withPlayToken("/hls/x/index.m3u8?_HLS_msn=3", "abc")).toBe("/hls/x/index.m3u8?_HLS_msn=3&tok=abc");
    expect(withPlayToken("/hls/x/index.m3u8?tok=abc", "abc")).toBe("/hls/x/index.m3u8?tok=abc");
    expect(withPlayToken("/hls/x/index.m3u8", undefined)).toBe("/hls/x/index.m3u8");
  });
});
