import { spawn } from "child_process";
import { EventEmitter } from "node:events";
import { promises as fs } from "fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/**
 * 直播封面 单测：一场直播只截一两张，存成图片文件反复用。
 * - 不真的起 ffmpeg：mock child_process.spawn，由用例决定这一次截成功 / 失败 / 拖着不出
 * - 封面目录用系统临时目录下的一个子目录，用完删掉
 * - mock ../common/mysql（本场开始时间）/ room-store（房间信息）/ config
 * - 定时相关的用例把 setTimeout 和 Date 换成假时钟；文件读写是真实的异步，按真实时间等到条件成立再断言
 * - 这些用例的快慢取决于机器忙不忙（全量一起跑时事件循环会被挤）：单个用例的超时放宽到 30 秒
 */
const SLOW = 30_000;

const db = vi.hoisted(() => ({
  /** rooms.last_ok_at：这一场从什么时候开始 */
  since: 0,
  /** getRoom 的返回；按房间 id 取 */
  rooms: new Map<string, Record<string, unknown>>(),
}));

vi.mock("../common/mysql", () => ({
  q1: vi.fn(async () => ({ last_ok_at: db.since })),
}));
vi.mock("../common/room-store", () => ({
  getRoom: vi.fn(async (id: string) => db.rooms.get(id) ?? null),
}));
vi.mock("../config/config", () => ({
  config: {
    thumbnailDir: "",
    recordingDir: "",
    hlsProxyTarget: "http://127.0.0.1:8888/",
    ffmpegPath: "ffmpeg",
  },
}));

type FakeProc = EventEmitter & { stdout: EventEmitter; kill: ReturnType<typeof vi.fn> };
const FIRST_JPEG = "not-really-a-jpeg";
const SECOND_JPEG = "a-fresher-frame";
const ff = vi.hoisted(() => ({
  procs: [] as unknown[],
  /** 这一次 ffmpeg「截出来」的图 */
  jpeg: Buffer.from("not-really-a-jpeg"),
}));
/** 假 ffmpeg：什么都不做，等用例让它出图 / 报错 / 被杀 */
function fakeFfmpeg(): FakeProc {
  const p = new EventEmitter() as FakeProc;
  p.stdout = new EventEmitter();
  p.kill = vi.fn(() => p.emit("close", null));
  return p;
}
vi.mock("child_process", () => ({
  spawn: vi.fn(() => {
    const p = fakeFfmpeg();
    ff.procs.push(p);
    return p;
  },
  ),
}));

import { invalidateCache } from "../common/cache";
import { config } from "../config/config";
import { ThumbnailService, thumbnailDir, thumbnailFileFor } from "./thumbnail.service";

/** 真实的定时器：假时钟开着的时候也要能等真实的文件读写做完 */
const realSetTimeout = globalThis.setTimeout;
/** 等到条件成立（按真实时间每 5 毫秒看一次，最多 20 秒）：文件读写、起进程都是真实的异步，不能靠固定睡眠
 *  （按耗时而不是次数算上限：机器忙的时候一轮远远不止 5 毫秒。Date 被换成假时钟了，所以用 performance.now） */
async function until(cond: () => boolean | Promise<boolean>, what: string): Promise<void> {
  const t0 = performance.now();
  while (performance.now() - t0 < 20_000) {
    if (await cond()) return;
    await new Promise<void>((r) => realSetTimeout(r, 5));
  }
  throw new Error(`等太久：${what}`);
}

const spawnMock = vi.mocked(spawn);
const procs = () => ff.procs as FakeProc[];
/** 等第 n 个 ffmpeg 起来 */
const untilSpawned = (n: number) => until(() => spawnMock.mock.calls.length >= n, `第 ${n} 个 ffmpeg 起来`);
/** 等封面文件写好（内容对得上） */
const untilFile = (file: string, content: string) =>
  until(async () => {
    try {
      return (await fs.readFile(file, "utf8")) === content;
    } catch {
      return false;
    }
  }, `封面写好 ${path.basename(file)}`);
/** 每次起 ffmpeg 时 -i 后面的那一路流 */
const inputs = () => spawnMock.mock.calls.map((c) => c[1] as string[]).map((a) => a[a.indexOf("-i") + 1]);
/** 按流的名字找这一路对应的假 ffmpeg 进程 */
const procOf = (pathName: string) =>
  procs()[spawnMock.mock.calls.findIndex((c) => (c[1] as string[]).some((v) => v.includes(`/${pathName}/`)))]!;
/** 这一次截成功 */
const finishOk = (p: FakeProc) => {
  p.stdout.emit("data", Buffer.from(ff.jpeg));
  p.emit("close", 0);
};
/** 这一次截失败 */
const finishFail = (p: FakeProc) => p.emit("close", 1);
/** 这一组用例要接管定时器：先还原（beforeEach 之前可能已经被别的用例接管过），再连 setTimeout 一起接管 */
const fakeClock = () => {
  vi.useRealTimers();
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
};

function room(over: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id: "r1",
    roomType: "normal",
    playbackUrl: "",
    status: "active",
    provider: "selfhosted",
    streamKey: undefined,
    playbackId: undefined,
    ...over,
  };
}
/** 导入频道（服务器替它转推） */
const restream = (id = "r1") => room({ id, roomType: "redirect", playbackUrl: "http://src.example/live.m3u8" });

let dir = "";
let svc: ThumbnailService;
const PRIV = () =>
  svc as unknown as { timers: Map<string, NodeJS.Timeout>; concurrent: number; queue: unknown[] };

beforeEach(async () => {
  dir = await fs.mkdtemp(path.join(os.tmpdir(), "dxg-thumb-"));
  config.thumbnailDir = path.join(dir, "covers");
  config.recordingDir = path.join(dir, "rec");
  db.since = Date.now() - 60_000;
  db.rooms = new Map();
  ff.procs = [];
  ff.jpeg = Buffer.from(FIRST_JPEG);
  vi.clearAllMocks();
  invalidateCache();
  svc = new ThumbnailService();
}, SLOW);
afterEach(async () => {
  svc.onModuleDestroy();
  vi.useRealTimers();
  invalidateCache();
  await fs.rm(dir, { recursive: true, force: true, maxRetries: 5 });
}, SLOW);

describe("封面文件的位置", { timeout: SLOW }, () => {
  it("同一个房间永远是同一个文件，不同房间不冲突；房间 id 里的路径字符不会跑到目录外面", () => {
    const a = thumbnailFileFor("room_1");
    expect(thumbnailFileFor("room_1")).toBe(a);
    expect(thumbnailFileFor("room_2")).not.toBe(a);
    expect(a.startsWith(path.resolve(config.thumbnailDir) + path.sep)).toBe(true);
    const evil = thumbnailFileFor("../../etc/passwd");
    expect(evil.startsWith(path.resolve(config.thumbnailDir) + path.sep)).toBe(true);
    expect(path.basename(evil)).not.toContain("/");
  });

  it("没单独配目录时放录像目录下的 thumbnails/", () => {
    config.thumbnailDir = "";
    expect(thumbnailDir()).toBe(path.resolve(path.join(config.recordingDir, "thumbnails")));
  });
});

describe("ThumbnailService：一场直播只截一两张", { timeout: SLOW }, () => {
  it("这一场已经有了封面：直接给文件，不起 ffmpeg", async () => {
    db.rooms.set("r1", restream());
    await fs.mkdir(thumbnailDir(), { recursive: true });
    await fs.writeFile(thumbnailFileFor("r1"), "old-but-this-session");
    expect(await svc.resolve("r1", 4000)).toBe(thumbnailFileFor("r1"));
    expect(spawnMock).not.toHaveBeenCalled();
  });

  it("上一场留下的封面不算：文件比本场开始早 → 现截一张新的", async () => {
    db.rooms.set("r1", restream());
    await fs.mkdir(thumbnailDir(), { recursive: true });
    const file = thumbnailFileFor("r1");
    await fs.writeFile(file, "last-session");
    const old = new Date(db.since - 3600_000);
    await fs.utimes(file, old, old);

    const pending = svc.resolve("r1", 4000);
    await untilSpawned(1);
    expect(inputs()).toEqual(["http://127.0.0.1:8888/od_r1/index.m3u8"]);
    finishOk(procs()[0]);
    expect(await pending).toBe(file);
    expect(await fs.readFile(file, "utf8")).toBe(FIRST_JPEG);
    // 留 3 秒余量：文件只比「本场开始」早一两秒也算这一场的（巡检先记时间再写房间状态）
    const near = new Date(db.since - 1000);
    await fs.utimes(file, near, near);
    invalidateCache();
    expect(await svc.resolve("r1")).toBe(file);
    expect(spawnMock).toHaveBeenCalledTimes(1);
  });

  it("截的是服务器自己的流（本机流服务器上的 HLS），不是源站地址", async () => {
    db.rooms.set("imp", restream("imp"));
    db.rooms.set("ext", room({ roomType: "redirect", playbackUrl: "/hls/ext_src_1/index.m3u8" }));
    db.rooms.set("streamer", room({ streamKey: "sk_abc", playbackId: "pb_1" }));
    db.rooms.set("muxless", room({ playbackId: "pb_2" }));
    const jobs = ["imp", "ext", "streamer", "muxless"].map((id) => svc.resolve(id, 4000));
    await untilSpawned(4);
    expect(inputs().sort()).toEqual(
      [
        "http://127.0.0.1:8888/od_imp/index.m3u8",
        "http://127.0.0.1:8888/ext_src_1/index.m3u8",
        "http://127.0.0.1:8888/sk_abc/index.m3u8",
        "http://127.0.0.1:8888/pb_2/index.m3u8",
      ].sort(),
    );
    // 一次只取一帧；源 8 秒读不到数据就退出，不会挂住
    for (const a of spawnMock.mock.calls.map((c) => c[1] as string[])) {
      expect(a[a.indexOf("-frames:v") + 1]).toBe("1");
      expect(a[a.indexOf("-rw_timeout") + 1]).toBe("8000000");
      expect(a.some((v) => v.includes("src.example"))).toBe(false);
    }
    for (const p of procs()) finishOk(p);
    expect((await Promise.all(jobs)).every((f) => f !== null)).toBe(true);
  });

  it("同一房间同时来很多请求只起一个 ffmpeg；先写临时文件再改名，不留写了一半的图", async () => {
    db.rooms.set("r1", restream());
    const jobs = Array.from({ length: 6 }, () => svc.resolve("r1", 4000));
    await untilSpawned(1);
    expect(spawnMock).toHaveBeenCalledTimes(1);
    finishOk(procs()[0]);
    const out = await Promise.all(jobs);
    expect(out.every((f) => f === thumbnailFileFor("r1"))).toBe(true);
    expect((await fs.readdir(thumbnailDir())).sort()).toEqual([path.basename(thumbnailFileFor("r1"))]);
  });

  it("没在播的房间、Mux 房间、查不到的房间：不截（返回 null）", async () => {
    db.rooms.set("idle", restream("idle"));
    db.rooms.get("idle")!.status = "idle";
    db.rooms.set("mux", room({ provider: "mux" }));
    expect(await svc.resolve("idle", 4000)).toBeNull();
    expect(await svc.resolve("mux", 4000)).toBeNull();
    expect(await svc.resolve("ghost", 4000)).toBeNull();
    expect(spawnMock).not.toHaveBeenCalled();
  });

  it("不让请求等的时候（waitMs=0）：只把截图排上，这一次先回 null，下一次就有了", async () => {
    db.rooms.set("r1", restream());
    expect(await svc.resolve("r1")).toBeNull();
    await untilSpawned(1);
    finishOk(procs()[0]);
    await untilFile(thumbnailFileFor("r1"), FIRST_JPEG);
    expect(await svc.resolve("r1")).toBe(thumbnailFileFor("r1"));
  });

  it("截得太慢：等满 waitMs 先回 null，截图在后台接着做，做完就能拿到", async () => {
    fakeClock();
    db.rooms.set("r1", restream());
    const pending = svc.resolve("r1", 4000);
    await untilSpawned(1); // 截图排上了，「最多等 4 秒」的计时也已开始
    await vi.advanceTimersByTimeAsync(4001);
    expect(await pending).toBeNull();
    finishOk(procs()[0]);
    await untilFile(thumbnailFileFor("r1"), FIRST_JPEG);
    expect(await svc.resolve("r1")).toBe(thumbnailFileFor("r1"));
  });

  it("ffmpeg 挂了 / 拖到超时：返回 null、不写文件、不删上一张；别的房间照常截", async () => {
    fakeClock();
    db.rooms.set("bad", restream("bad"));
    db.rooms.set("slow", restream("slow"));
    db.rooms.set("good", restream("good"));
    await fs.mkdir(thumbnailDir(), { recursive: true });
    const stale = thumbnailFileFor("bad");
    await fs.writeFile(stale, "previous-session");
    const previousSession = new Date(db.since - 3600_000);
    await fs.utimes(stale, previousSession, previousSession);

    const bad = svc.resolve("bad", 4000);
    const slow = svc.resolve("slow", 20_000);
    const good = svc.resolve("good", 4000);
    await untilSpawned(3);
    finishFail(procOf("od_bad"));
    finishOk(procOf("od_good"));
    const badRes = await bad;
    const goodRes = await good;
    expect(badRes).toBeNull();
    expect(goodRes).toBe(thumbnailFileFor("good"));
    // 截失败不会把上一张删掉
    expect(await fs.readFile(stale, "utf8")).toBe("previous-session");

    // 拖着不出图：10 秒超时，把 ffmpeg 杀掉
    const slowProc = procOf("od_slow");
    await vi.advanceTimersByTimeAsync(10_000);
    await until(() => slowProc.kill.mock.calls.length > 0, "超时后杀掉 ffmpeg");
    expect(await slow).toBeNull();
    await until(() => PRIV().concurrent === 0, "截图名额都还回去了");
    expect((await fs.readdir(thumbnailDir())).sort()).toEqual(
      [path.basename(thumbnailFileFor("good")), path.basename(stale)].sort(),
    );
  });

  it("同一时间最多截 4 张，多的排队，有空位再起", async () => {
    for (const id of ["a", "b", "c", "d", "e", "f"]) db.rooms.set(id, restream(id));
    const jobs = ["a", "b", "c", "d", "e", "f"].map((id) => svc.resolve(id, 4000));
    await untilSpawned(4);
    await until(() => PRIV().queue.length === 2, "多出来的两个在排队");
    finishOk(procs()[0]);
    await untilSpawned(5);
    finishOk(procs()[1]);
    await untilSpawned(6);
    for (const p of procs().slice(2)) finishOk(p);
    expect((await Promise.all(jobs)).every((f) => f !== null)).toBe(true);
    expect((await fs.readdir(thumbnailDir())).length).toBe(6);
  });

  it("一场直播：开播 5 秒截一张、40 秒再换一张，之后整场都不变；这些截好的图反复用、不再起 ffmpeg", async () => {
    fakeClock();
    db.rooms.set("r1", restream());
    const since = Date.now() - 1000;
    db.since = since;
    svc.onLive("r1", since);
    expect(PRIV().timers.has("r1")).toBe(true);

    await vi.advanceTimersByTimeAsync(3_999);
    expect(spawnMock).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    await untilSpawned(1);
    finishOk(procs()[0]);
    await untilFile(thumbnailFileFor("r1"), FIRST_JPEG);

    // 这期间不管来多少次封面请求，都是直接给文件
    invalidateCache();
    for (let i = 0; i < 20; i++) expect(await svc.resolve("r1")).toBe(thumbnailFileFor("r1"));
    expect(spawnMock).toHaveBeenCalledTimes(1);

    // 35 秒后（本场第 40 秒）再换一张
    ff.jpeg = Buffer.from(SECOND_JPEG);
    await vi.advanceTimersByTimeAsync(34_999);
    expect(spawnMock).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);
    await untilSpawned(2);
    finishOk(procs()[1]);
    await untilFile(thumbnailFileFor("r1"), SECOND_JPEG);

    // 之后整场（哪怕播 3 小时）都不再截
    await vi.advanceTimersByTimeAsync(3 * 3600_000);
    expect(spawnMock).toHaveBeenCalledTimes(2);
    expect(PRIV().timers.size).toBe(0);
  });

  it("下播后补截的那一次取消；下播再上播才重新截", async () => {
    fakeClock();
    db.rooms.set("r1", restream());
    await fs.mkdir(thumbnailDir(), { recursive: true });
    await fs.writeFile(thumbnailFileFor("r1"), "previous-session");

    svc.onLive("r1", Date.now() - 1000);
    svc.onOffline("r1");
    expect(PRIV().timers.has("r1")).toBe(false);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(spawnMock).not.toHaveBeenCalled();

    // 新的一场
    const since = Date.now();
    db.since = since;
    invalidateCache();
    svc.onLive("r1", since);
    await vi.advanceTimersByTimeAsync(5_000);
    await untilSpawned(1);
    finishOk(procs()[0]);
    await untilFile(thumbnailFileFor("r1"), FIRST_JPEG);
  });

  it("服务停止时把排着的截图清掉", () => {
    db.rooms.set("r1", restream());
    svc.onLive("r1", Date.now());
    svc.onModuleDestroy();
    expect(PRIV().timers.size).toBe(0);
  });
});
