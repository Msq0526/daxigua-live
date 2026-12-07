import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/**
 * 导入频道健康检查 单测（不发真实网络请求、不真的起 ffmpeg）：
 * 巡检看的是「服务器自己转推出来的流有没有新画面」（流服务器控制接口里的已收字节数），
 * 不去探在播频道的源；只有下架的频道才按间隔探源。
 * - mock ../common/mysql：频道名单走内存表
 * - mock ../common/room-store / audit：上下架标记与审计只记录调用
 * - 假的转推服务（OnDemandPullService）：一张「房间 → 转推是什么时候起的」表
 * - mock 全局 fetch：/v3/paths/list 回流服务器路径表；源站按 URL 决定可达 / 不可达 / 超时
 * - 只把 Date 换成假时钟（setTimeout 等照常），直接调私有的 watchTick / probeTick 推进轮次
 */
const db = vi.hoisted(() => {
  const state = {
    /** rooms 表里 room_type = 'redirect' 且有播放地址的行 */
    rooms: [] as Array<{ id: string; playback_url: string | null; status: string; banned: number }>,
  };
  return { state };
});
vi.mock("../common/mysql", () => ({
  q: vi.fn(async () => db.state.rooms.filter((r) => r.playback_url !== null && r.playback_url !== "")),
}));
vi.mock("../common/room-store", () => ({
  setRoomCheckFailed: vi.fn(async () => undefined),
  setRoomStatus: vi.fn(async () => undefined),
}));
vi.mock("./plaza-pool.service", () => ({ PlazaPoolService: class {} }));
vi.mock("./thumbnail.service", () => ({ ThumbnailService: class {} }));

const audits = vi.hoisted(() => ({ entries: [] as Array<{ action: string; detail: unknown }> }));
vi.mock("../common/audit", () => ({
  writeAdminAuditLog: vi.fn(async (action: string, adminId: string, detail: unknown) => {
    audits.entries.push({ action, adminId, detail });
  }),
}));

/** 流服务器控制接口的返回；unreachable = 接口不可达（抛错） */
const mtx = {
  unreachable: false,
  paths: [] as Array<{ name: string; ready: boolean; bytesReceived?: number }>,
};
let fetchCalls: string[] = [];
vi.stubGlobal(
  "fetch",
  vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
    const url = typeof input === "string" ? input : input.toString();
    fetchCalls.push(url);
    if (url.includes("/v3/paths/list")) {
      if (mtx.unreachable) throw new Error("connect ECONNREFUSED 127.0.0.1:19997");
      return new Response(JSON.stringify({ items: mtx.paths }), { status: 200 });
    }
    if (url.includes("dead:")) return new Response("nope", { status: 404 });
    if (url.includes("segfail.example")) {
      // 索引 200 但视频分片仅 512B（<10KB）→ 深探测判不可播
      if (/\.m3u8/i.test(url)) return new Response("#EXTM3U\n#EXTINF:4,\nseg1.ts\n", { status: 200 });
      return new Response(new Uint8Array(512), { status: 200 });
    }
    if (url.includes("slow.")) {
      // 挂到 init.signal 上：probeUrlOnce 的 AbortController 超时会 abort 它
      return new Promise<Response>((_resolve, reject) => {
        const signal = (init as RequestInit | undefined)?.signal as AbortSignal | undefined;
        signal?.addEventListener("abort", () => reject(new Error("This operation was aborted")));
      });
    }
    if (url.startsWith("https://redirect-a.example/")) {
      return new Response(null, { status: 302, headers: { location: "https://final.example/x.m3u8" } });
    }
    // 默认可达：m3u8 索引 + 大分片（>10KB）
    if (/\.m3u8/i.test(url)) return new Response("#EXTM3U\n#EXTINF:4,\nseg1.ts\n", { status: 200 });
    return new Response(new Uint8Array(64 * 1024), { status: 200 });
  }),
);

import { setRoomCheckFailed, setRoomStatus } from "../common/room-store";
import { writeAdminAuditLog } from "../common/audit";
import { config } from "../config/config";
import { nextProbeDelayMs, probePlayable, probeUrlOnce, RoomHealthService, type HealthStats } from "./room-health.service";

interface OfflineRec {
  since: number;
  nextProbeAt: number;
  failed: number;
  probing: boolean;
}
type Priv = {
  watchTick(): Promise<HealthStats | null>;
  probeTick(force?: boolean): Promise<void>;
  offline: Map<string, OfflineRec>;
  warming: Map<string, number>;
  known: Map<string, { id: string; url: string; status: string }>;
  watchTimer: NodeJS.Timeout | null;
  probeTimer: NodeJS.Timeout | null;
  warnedNoBytes: boolean;
};
const priv = (svc: RoomHealthService) => svc as unknown as Priv;

/** 假的转推服务：pulls = 房间 → 转推是什么时候起的 */
function fakeOd() {
  const pulls = new Map<string, number>();
  return {
    pulls,
    alwaysOnMode: true,
    pullStartedAt: (id: string) => pulls.get(id),
    stopPull: vi.fn((id: string) => {
      pulls.delete(id);
    }),
    restartPull: vi.fn(async (id: string) => {
      pulls.set(id, Date.now());
      return true;
    }),
  };
}

function seed(id: string, url: string | null, over: { status?: string; banned?: number } = {}) {
  db.state.rooms.push({ id, playback_url: url, status: over.status ?? "active", banned: over.banned ?? 0 });
}

const T0 = 1_700_000_000_000;
/** 时间往前拨 ms（假时钟） */
const elapse = (ms: number) => vi.setSystemTime(Date.now() + ms);

let od: ReturnType<typeof fakeOd>;
let thumbs: { onLive: ReturnType<typeof vi.fn>; onOffline: ReturnType<typeof vi.fn> };
let plaza: { refresh: ReturnType<typeof vi.fn> };

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(T0);
  db.state.rooms = [];
  mtx.unreachable = false;
  mtx.paths = [];
  fetchCalls = [];
  audits.entries = [];
  vi.clearAllMocks();
  config.roomHealthEnabled = true;
  config.roomHealthStallMs = 20_000;
  config.roomHealthWatchMs = 5_000;
  config.roomHealthTimeoutMs = 120; // 测试里短超时
  config.roomHealthConcurrency = 4;
  od = fakeOd();
  thumbs = { onLive: vi.fn(), onOffline: vi.fn() };
  plaza = { refresh: vi.fn(async () => undefined) };
});
afterEach(() => {
  vi.useRealTimers();
});

const statusCalls = () => vi.mocked(setRoomStatus).mock.calls;
const flagCalls = () => vi.mocked(setRoomCheckFailed).mock.calls;

describe("nextProbeDelayMs：下架的频道越探越稀", () => {
  it("10s、20s、40s、80s、2 分钟、4 分钟、8 分钟，之后固定 10 分钟", () => {
    expect([1, 2, 3, 4, 5, 6, 7, 8].map(nextProbeDelayMs)).toEqual([
      10_000, 20_000, 40_000, 80_000, 120_000, 240_000, 480_000, 600_000,
    ]);
    expect([9, 50].map(nextProbeDelayMs)).toEqual([600_000, 600_000]);
    expect([0, -3].map(nextProbeDelayMs)).toEqual([10_000, 10_000]);
  });
});

describe("probeUrlOnce / probePlayable（只用来探下架的频道）", () => {
  it("2xx 可达、4xx 不可达、超时不可达、3xx 跟随后可达", async () => {
    expect(await probeUrlOnce("https://ok.example/x.m3u8", 100)).toBe(true);
    expect(await probeUrlOnce("https://dead:1.example/x.m3u8", 100)).toBe(false);
    expect(await probeUrlOnce("https://slow.example/x.m3u8", 80)).toBe(false);
    expect(await probeUrlOnce("https://redirect-a.example/x.m3u8", 200)).toBe(true);
  });

  it("能播 = 索引 200 且最新分片 >10KB；索引在但分片只有几百字节的空转源不算", async () => {
    expect(await probePlayable("https://ok.example/live.m3u8", 500)).toBe(true);
    expect(await probePlayable("https://segfail.example/live.m3u8", 500)).toBe(false);
    // 先探索引、再拉分片
    expect(fetchCalls[0]).toBe("https://ok.example/live.m3u8");
    expect(fetchCalls[1]).toContain(".ts");
  });
});

describe("RoomHealthService：看服务器自己的流", () => {
  it("在播的频道有新数据进来：算在播，不动房间状态、不去探源", async () => {
    seed("r1", "https://ok.example/a.m3u8");
    od.pulls.set("r1", T0);
    const svc = new RoomHealthService(od as never, thumbs as never, plaza as never);
    // 服务已经跑了一阵（过了启动宽限）
    elapse(120_000);
    mtx.paths = [{ name: "od_r1", ready: true, bytesReceived: 1000 }];
    const s1 = await priv(svc).watchTick();
    // 第一次只记基线
    expect(s1).toMatchObject({ total: 1, live: 1, offline: 0, warming: 0, stallMs: 20_000 });
    elapse(5_000);
    mtx.paths = [{ name: "od_r1", ready: true, bytesReceived: 2600 }];
    expect(await priv(svc).watchTick()).toMatchObject({ live: 1, offline: 0 });
    expect(statusCalls()).toEqual([]);
    expect(flagCalls()).toEqual([]);
    expect(od.stopPull).not.toHaveBeenCalled();
    expect(plaza.refresh).not.toHaveBeenCalled();
    // 在播的频道一次都不用探源
    expect(fetchCalls.every((u) => u.includes("/v3/paths/list"))).toBe(true);
  });

  it("超过 20 秒没有新数据：立刻下架（停转推、标记、置为不在播、广场重算），并马上去探源", async () => {
    seed("r1", "https://ok.example/a.m3u8");
    od.pulls.set("r1", T0);
    const svc = new RoomHealthService(od as never, thumbs as never, plaza as never);
    elapse(120_000);
    mtx.paths = [{ name: "od_r1", ready: true, bytesReceived: 1000 }];
    await priv(svc).watchTick();
    elapse(5_000);
    mtx.paths = [{ name: "od_r1", ready: true, bytesReceived: 2000 }];
    await priv(svc).watchTick();

    // 源断了：字节数停在 2000。满 20 秒这一轮还在播（≤ 20 秒不算断）
    elapse(20_000);
    expect(await priv(svc).watchTick()).toMatchObject({ live: 1, offline: 0 });
    expect(od.stopPull).not.toHaveBeenCalled();

    // 25 秒：下架
    elapse(5_000);
    expect(await priv(svc).watchTick()).toMatchObject({ live: 0, offline: 1 });
    expect(od.stopPull).toHaveBeenCalledWith("r1");
    expect(flagCalls()).toContainEqual(["r1", true]);
    expect(statusCalls()).toContainEqual(["r1", "idle"]);
    expect(thumbs.onOffline).toHaveBeenCalledWith("r1");
    expect(plaza.refresh).toHaveBeenCalledTimes(1);

    // 下架后马上排进探源：紧接着的探源轮次就会去探，源能播就重新拉起转推
    const probesBefore = fetchCalls.length;
    await priv(svc).probeTick();
    expect(fetchCalls.slice(probesBefore).some((u) => u === "https://ok.example/a.m3u8")).toBe(true);
    expect(od.restartPull).toHaveBeenCalledWith("r1", "https://ok.example/a.m3u8");
  });

  it("源探得到、重新拉起后：要等服务器自己的流出画面才回到在播（下架期间房间一直是不在播）", async () => {
    seed("r1", "https://ok.example/a.m3u8", { status: "idle" });
    const svc = new RoomHealthService(od as never, thumbs as never, plaza as never);
    elapse(120_000);
    // 刚导入：房间不在播，探源能播 → 重新拉起
    await priv(svc).watchTick();
    await priv(svc).probeTick();
    expect(od.restartPull).toHaveBeenCalledTimes(1);
    expect(priv(svc).warming.has("r1")).toBe(true);
    expect(statusCalls()).toEqual([]); // 还没上架

    // 转推起来了，但流还没出画面
    elapse(5_000);
    mtx.paths = [{ name: "od_r1", ready: false }];
    expect(await priv(svc).watchTick()).toMatchObject({ live: 0, offline: 0, warming: 1 });
    expect(statusCalls()).toEqual([]);

    // 第一次看到字节数：只记基线，仍不算出画面
    elapse(5_000);
    mtx.paths = [{ name: "od_r1", ready: true, bytesReceived: 400 }];
    expect(await priv(svc).watchTick()).toMatchObject({ live: 0, warming: 1 });

    // 字节数在涨 = 出画面了：置回在播、回到广场、让封面服务截这一场的封面
    elapse(5_000);
    mtx.paths = [{ name: "od_r1", ready: true, bytesReceived: 900 }];
    expect(await priv(svc).watchTick()).toMatchObject({ live: 1, offline: 0, warming: 0 });
    expect(flagCalls()).toContainEqual(["r1", false]);
    expect(statusCalls()).toContainEqual(["r1", "active"]);
    expect(thumbs.onLive).toHaveBeenCalledWith("r1", expect.any(Number));
    expect(plaza.refresh).toHaveBeenCalledTimes(1);
    expect(priv(svc).offline.has("r1")).toBe(false);
  });

  it("重新拉起后 15 秒进程就没了（源连不上）：不等满，按间隔排下一次探源", async () => {
    seed("r1", "https://ok.example/a.m3u8", { status: "idle" });
    const svc = new RoomHealthService(od as never, thumbs as never, plaza as never);
    await priv(svc).watchTick();
    await priv(svc).probeTick();
    expect(priv(svc).warming.has("r1")).toBe(true);

    // ffmpeg 连不上源、退出了
    elapse(16_000);
    od.pulls.delete("r1");
    mtx.paths = [];
    expect(await priv(svc).watchTick()).toMatchObject({ live: 0, offline: 1, warming: 0 });
    expect(priv(svc).offline.get("r1")).toMatchObject({ failed: 1, nextProbeAt: Date.now() + 10_000 });
    expect(flagCalls()).toContainEqual(["r1", true]);

    // 10 秒内不再探；到点再探
    const before = fetchCalls.length;
    await priv(svc).probeTick();
    elapse(9_000);
    await priv(svc).probeTick();
    expect(fetchCalls.slice(before).some((u) => u === "https://ok.example/a.m3u8")).toBe(false);
    elapse(2_000);
    await priv(svc).probeTick();
    expect(fetchCalls.slice(before).some((u) => u === "https://ok.example/a.m3u8")).toBe(true);
    expect(od.restartPull).toHaveBeenCalledTimes(2);
  });

  it("服务刚启动的 60 秒内不判下架（几百路转推同时起，慢的机器要等一会才出画面）", async () => {
    seed("r1", "https://ok.example/a.m3u8");
    od.pulls.set("r1", Date.now());
    const svc = new RoomHealthService(od as never, thumbs as never, plaza as never);
    mtx.paths = [{ name: "od_r1", ready: true, bytesReceived: 1000 }];
    elapse(5_000);
    await priv(svc).watchTick(); // 记基线
    // 启动第 30 秒：已经 25 秒没有新数据，但还在启动宽限里
    elapse(25_000);
    expect(await priv(svc).watchTick()).toMatchObject({ live: 1, offline: 0 });
    expect(od.stopPull).not.toHaveBeenCalled();
    // 距最后一次有新数据超过 55 秒（启动满 60 秒）：下架
    elapse(40_000);
    expect(await priv(svc).watchTick()).toMatchObject({ live: 0, offline: 1 });
    expect(od.stopPull).toHaveBeenCalledWith("r1");
  });

  it("还没看到过它出画面的在播频道（转推在对账里排队）：最多等 40 秒", async () => {
    od.pulls.set("r1", Date.now());
    const svc = new RoomHealthService(od as never, thumbs as never, plaza as never);
    seed("r1", "https://ok.example/a.m3u8");
    elapse(300_000); // 服务早就过了启动宽限
    mtx.paths = []; // 转推还没把流推上来
    await priv(svc).watchTick();
    elapse(39_000);
    expect(await priv(svc).watchTick()).toMatchObject({ live: 1, offline: 0 });
    elapse(2_000);
    expect(await priv(svc).watchTick()).toMatchObject({ live: 0, offline: 1 });
  });

  it("转推重启（字节数从头累计）、流服务器重启（字节数变小）都不会被误判成断流", async () => {
    seed("r1", "https://ok.example/a.m3u8");
    od.pulls.set("r1", T0);
    const svc = new RoomHealthService(od as never, thumbs as never, plaza as never);
    elapse(120_000);
    mtx.paths = [{ name: "od_r1", ready: true, bytesReceived: 5_000_000 }];
    await priv(svc).watchTick();

    // 进程换了一个（退避重拉）：字节数从头来，基线重新取，这一次不算有新数据也不算断
    elapse(5_000);
    od.pulls.set("r1", Date.now());
    mtx.paths = [{ name: "od_r1", ready: true, bytesReceived: 10 }];
    expect(await priv(svc).watchTick()).toMatchObject({ live: 1, offline: 0 });
    elapse(5_000);
    mtx.paths = [{ name: "od_r1", ready: true, bytesReceived: 9_000_000 }];
    expect(await priv(svc).watchTick()).toMatchObject({ live: 1, offline: 0 });

    // 流服务器自己重启了（转推进程没换）：字节数变小 = 有新数据进来，不是断流
    elapse(15_000);
    mtx.paths = [{ name: "od_r1", ready: true, bytesReceived: 700 }];
    expect(await priv(svc).watchTick()).toMatchObject({ live: 1, offline: 0 });
    // 之后字节数从新的基线继续涨
    elapse(10_000);
    mtx.paths = [{ name: "od_r1", ready: true, bytesReceived: 900 }];
    expect(await priv(svc).watchTick()).toMatchObject({ live: 1, offline: 0 });
    expect(od.stopPull).not.toHaveBeenCalled();
    expect(flagCalls()).toEqual([]);
  });

  it("流服务器控制接口不可达：这一轮不看，不动任何频道（宁可多留一会，也不误杀）", async () => {
    seed("r1", "https://ok.example/a.m3u8");
    od.pulls.set("r1", T0);
    const svc = new RoomHealthService(od as never, thumbs as never, plaza as never);
    elapse(120_000);
    mtx.unreachable = true;
    // 这间房哪怕已经很久没画面，控制接口不通时也不动它
    expect(await priv(svc).watchTick()).toBeNull();
    expect(statusCalls()).toEqual([]);
    expect(flagCalls()).toEqual([]);
    expect(od.stopPull).not.toHaveBeenCalled();
    expect(plaza.refresh).not.toHaveBeenCalled();

    // 接口恢复后：这一路流早没了（从没出过画面，已超过 40 秒的等待）→ 下架
    mtx.unreachable = false;
    mtx.paths = [];
    elapse(41_000);
    expect(await priv(svc).watchTick()).toMatchObject({ live: 0, offline: 1 });
  });

  it("流服务器接口没有返回字节数：退化为只看路径是否就绪（只提醒一次）", async () => {
    seed("r1", "https://ok.example/a.m3u8");
    od.pulls.set("r1", T0);
    const svc = new RoomHealthService(od as never, thumbs as never, plaza as never);
    elapse(120_000);
    mtx.paths = [{ name: "od_r1", ready: true }];
    await priv(svc).watchTick();
    await priv(svc).watchTick();
    expect(priv(svc).warnedNoBytes).toBe(true);
    expect(await priv(svc).watchTick()).toMatchObject({ live: 1, offline: 0 });
    // 路径没了：一样下架
    mtx.paths = [];
    elapse(25_000);
    expect(await priv(svc).watchTick()).toMatchObject({ live: 0, offline: 1 });
  });

  it("按需模式（OD_ALWAYS_ON=0）：没人在看的频道没有转推，不算断流也不动它", async () => {
    seed("r1", "https://ok.example/a.m3u8");
    od.alwaysOnMode = false;
    const svc = new RoomHealthService(od as never, thumbs as never, plaza as never);
    elapse(120_000);
    mtx.paths = [];
    expect(await priv(svc).watchTick()).toMatchObject({ total: 1, live: 0, offline: 0, warming: 0 });
    expect(statusCalls()).toEqual([]);
    expect(flagCalls()).toEqual([]);
  });

  it("下架的频道按间隔探源：10 秒、20 秒、40 秒、80 秒、2 分钟……探不到不重启转推", async () => {
    seed("r1", "https://dead:1.example/a.m3u8", { status: "idle" });
    const svc = new RoomHealthService(od as never, thumbs as never, plaza as never);
    await priv(svc).watchTick();
    const sourceCalls = () => fetchCalls.filter((u) => u === "https://dead:1.example/a.m3u8").length;
    await priv(svc).probeTick();
    expect(sourceCalls()).toBe(1); // 下架后马上探一次
    expect(priv(svc).offline.get("r1")).toMatchObject({ failed: 1 });

    elapse(9_000);
    await priv(svc).probeTick();
    expect(sourceCalls()).toBe(1);
    elapse(2_000); // 11 秒
    await priv(svc).probeTick();
    expect(sourceCalls()).toBe(2);
    expect(priv(svc).offline.get("r1")).toMatchObject({ failed: 2 });

    elapse(19_000);
    await priv(svc).probeTick();
    expect(sourceCalls()).toBe(2);
    elapse(2_000); // 距上次 21 秒
    await priv(svc).probeTick();
    expect(sourceCalls()).toBe(3);

    elapse(39_000);
    await priv(svc).probeTick();
    expect(sourceCalls()).toBe(3);
    elapse(2_000); // 距上次 41 秒
    await priv(svc).probeTick();
    expect(sourceCalls()).toBe(4);
    expect(od.restartPull).not.toHaveBeenCalled();
    expect(priv(svc).offline.get("r1")).toMatchObject({ failed: 4, nextProbeAt: Date.now() + 80_000 });
  });

  it("被封的、播放地址不是第三方直链的不归这里管；被删的频道从名单里去掉", async () => {
    seed("banned", "https://ok.example/b.m3u8", { banned: 1 });
    seed("ext", "/hls/ext_src_1/index.m3u8");
    seed("r1", "https://ok.example/a.m3u8");
    od.pulls.set("r1", T0);
    const svc = new RoomHealthService(od as never, thumbs as never, plaza as never);
    elapse(120_000);
    mtx.paths = [{ name: "od_r1", ready: true, bytesReceived: 1 }];
    expect(await priv(svc).watchTick()).toMatchObject({ total: 1, live: 1 });
    expect([...priv(svc).known.keys()]).toEqual(["r1"]);

    // 房间被删：下一轮重读名单（15 秒一次）后不再统计
    db.state.rooms = db.state.rooms.filter((r) => r.id !== "r1");
    elapse(16_000);
    expect(await priv(svc).watchTick()).toMatchObject({ total: 0, live: 0, offline: 0 });
    expect(priv(svc).known.size).toBe(0);
  });

  it("后台「立即检查」：名单强制重读，下架的频道不管到没到点全部马上探一遍，并写审计", async () => {
    seed("a", "https://dead:1.example/a.m3u8", { status: "idle" });
    seed("b", "https://dead:2.example/b.m3u8", { status: "idle" });
    const svc = new RoomHealthService(od as never, thumbs as never, plaza as never);
    await priv(svc).watchTick();
    await priv(svc).probeTick(); // 各探一次，下一次分别排在 10 秒后
    expect(fetchCalls.filter((u) => u.includes("dead:")).length).toBe(2);

    const stats = await svc.triggerNow();
    expect(fetchCalls.filter((u) => u.includes("dead:")).length).toBe(4);
    expect(stats).toMatchObject({ total: 2, live: 0, offline: 2 });
    expect(audits.entries).toHaveLength(1);
    expect(audits.entries[0]).toMatchObject({
      action: "room_health_round",
      detail: { trigger: "manual", total: 2, live: 0, offline: 2 },
    });
  });

  it("巡检关着（ROOM_HEALTH_ENABLED=false）：不起定时器，「立即检查」返回全 0、不读库", async () => {
    config.roomHealthEnabled = false;
    const { q } = await import("../common/mysql");
    const svc = new RoomHealthService(od as never, thumbs as never, plaza as never);
    svc.onModuleInit();
    expect(priv(svc).watchTimer).toBeNull();
    expect(priv(svc).probeTimer).toBeNull();
    expect(await svc.triggerNow()).toEqual({ total: 0, live: 0, offline: 0, warming: 0, stallMs: 20_000, watchedAt: 0 });
    expect(vi.mocked(q)).not.toHaveBeenCalled();
    expect(fetchCalls).toEqual([]);
  });

  it("定时器：启动 8 秒后看第一轮，之后每 5 秒一轮；探源每 5 秒一轮；销毁后停", async () => {
    vi.useRealTimers();
    vi.useFakeTimers(); // 这个用例要连定时器一起接管
    const svc = new RoomHealthService(od as never, thumbs as never, plaza as never);
    const watch = vi.spyOn(priv(svc), "watchTick").mockResolvedValue(null);
    const probe = vi.spyOn(priv(svc), "probeTick").mockResolvedValue(undefined);
    svc.onModuleInit();
    await vi.advanceTimersByTimeAsync(4_999);
    expect(watch).toHaveBeenCalledTimes(0);
    await vi.advanceTimersByTimeAsync(1); // 第 5 秒：定时的一轮
    expect(watch).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(2_999);
    expect(watch).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1); // 第 8 秒：启动后的第一轮
    expect(watch).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(2_000); // 第 10 秒
    expect(watch).toHaveBeenCalledTimes(3);
    expect(probe).toHaveBeenCalledTimes(2); // 探源：第 5 秒、第 10 秒
    svc.onModuleDestroy();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(watch).toHaveBeenCalledTimes(3);
    expect(probe).toHaveBeenCalledTimes(2);
    expect(writeAdminAuditLog).not.toHaveBeenCalled();
  });
});
