import { EventEmitter } from "node:events";
import { beforeEach, describe, expect, it, vi } from "vitest";

/**
 * 导入频道转推的生命周期（2026-11-25 起默认常驻）：
 * 房间在播就一直推，跟有没有观众无关；只有房间下播/被封/被删才停。
 * 这里用假 ffmpeg 进程验证对账逻辑，不真的拉流。
 */

const rows: { id: string; playback_url: string | null }[] = [];
vi.mock("../common/mysql", () => ({
  q: vi.fn(async () => rows),
}));
vi.mock("../common/room-store", () => ({ getRoom: vi.fn() }));
vi.mock("../config/config", () => ({
  config: { ffmpegPath: "ffmpeg", appBaseUrl: "http://127.0.0.1:3000", mediamtxApi: "", maxTotalPulls: 8 },
}));

/** 假 ffmpeg：只实现服务用到的事件与 kill */
function fakeProc() {
  const p = new EventEmitter() as EventEmitter & { pid: number; stderr: EventEmitter; kill: (s?: string) => void; killed: boolean };
  p.pid = Math.floor(Math.random() * 100000);
  p.stderr = new EventEmitter();
  p.killed = false;
  p.kill = () => {
    p.killed = true;
    p.emit("close", 0);
  };
  return p;
}
const spawned: ReturnType<typeof fakeProc>[] = [];
vi.mock("child_process", () => ({
  spawn: vi.fn(() => {
    const p = fakeProc();
    spawned.push(p);
    return p;
  }),
}));

import { getRoom } from "../common/room-store";
import { OnDemandPullService, isDirectSourceUrl, retryDelayMs } from "./on-demand-pull.service";

describe("retryDelayMs：失败退避", () => {
  it("3s 起、翻倍、最长 60s", () => {
    expect(retryDelayMs(0)).toBe(3000);
    expect(retryDelayMs(1)).toBe(6000);
    expect(retryDelayMs(2)).toBe(12000);
    expect(retryDelayMs(3)).toBe(24000);
    expect(retryDelayMs(4)).toBe(48000);
    expect(retryDelayMs(5)).toBe(60000);
    expect(retryDelayMs(99)).toBe(60000);
  });
});

describe("isDirectSourceUrl：只有第三方直链才算转推源", () => {
  it("http(s) 绝对地址是源；平台自己的 /hls/… 相对地址、空值都不是", () => {
    expect(isDirectSourceUrl("http://src/a.flv")).toBe(true);
    expect(isDirectSourceUrl("https://src/a.m3u8?sign=1")).toBe(true);
    expect(isDirectSourceUrl("/hls/ext_src_1/index.m3u8")).toBe(false);
    expect(isDirectSourceUrl("/hls/od_room_1/index.m3u8")).toBe(false);
    expect(isDirectSourceUrl("")).toBe(false);
    expect(isDirectSourceUrl(null)).toBe(false);
    expect(isDirectSourceUrl(undefined)).toBe(false);
  });
});

describe("常驻转推：只要房间在播就一直推", () => {
  beforeEach(() => {
    rows.length = 0;
    spawned.length = 0;
    vi.clearAllMocks();
  });

  it("启动后对账：在播频道自动拉起，无需观众", async () => {
    rows.push({ id: "r1", playback_url: "http://src/a.flv" });
    const svc = new OnDemandPullService();
    await (svc as unknown as { sweep: () => Promise<void> }).sweep();
    expect(spawned.length).toBe(1);
    expect(svc["procs"].has("r1")).toBe(true);
    svc.onModuleDestroy();
  });

  it("没有观众也不回收（常驻模式不再看 readers）", async () => {
    rows.push({ id: "r1", playback_url: "http://src/a.flv" });
    const svc = new OnDemandPullService();
    await (svc as unknown as { sweep: () => Promise<void> }).sweep();
    // 再跑几轮对账：进程还在推，不能被回收
    await (svc as unknown as { sweep: () => Promise<void> }).sweep();
    await (svc as unknown as { sweep: () => Promise<void> }).sweep();
    expect(svc["procs"].has("r1")).toBe(true);
    expect(spawned[0].killed).toBe(false);
    svc.onModuleDestroy();
  });

  it("房间下播（status 不再 active）→ 停止转推", async () => {
    rows.push({ id: "r1", playback_url: "http://src/a.flv" });
    const svc = new OnDemandPullService();
    await (svc as unknown as { sweep: () => Promise<void> }).sweep();
    expect(svc["procs"].has("r1")).toBe(true);

    rows.length = 0; // 巡检把房间置 idle 后，active 列表里就没有它了
    await (svc as unknown as { sweep: () => Promise<void> }).sweep();
    expect(svc["procs"].has("r1")).toBe(false);
    expect(spawned[0].killed).toBe(true);
    svc.onModuleDestroy();
  });

  it("源地址被刷新（新签名）→ 用新地址重启，不会一直用旧签名", async () => {
    rows.push({ id: "r1", playback_url: "http://src/old.flv?sign=1" });
    const svc = new OnDemandPullService();
    await (svc as unknown as { sweep: () => Promise<void> }).sweep();
    expect(spawned.length).toBe(1);

    rows[0].playback_url = "http://src/new.flv?sign=2";
    await (svc as unknown as { sweep: () => Promise<void> }).sweep();
    // 旧进程被杀 + 用新地址起了一个
    expect(spawned[0].killed).toBe(true);
    expect(spawned.length).toBe(2);
    expect(svc["procs"].get("r1")?.src).toContain("sign=2");
    svc.onModuleDestroy();
  });

  it("进程异常退出后按退避重拉（房间仍在播）", async () => {
    rows.push({ id: "r1", playback_url: "http://src/a.flv" });
    const svc = new OnDemandPullService();
    await (svc as unknown as { sweep: () => Promise<void> }).sweep();
    expect(spawned.length).toBe(1);

    // 模拟源断流：进程退出
    spawned[0].emit("close", 1);
    expect(svc["procs"].has("r1")).toBe(false);

    // 退避期内不重拉
    await (svc as unknown as { sweep: () => Promise<void> }).sweep();
    expect(spawned.length).toBe(1);

    // 退避时间过后重拉
    const pending = svc["pendingRetry"].get("r1");
    expect(pending).toBeTruthy();
    pending!.at = Date.now() - 1;
    await (svc as unknown as { sweep: () => Promise<void> }).sweep();
    expect(spawned.length).toBe(2);
    svc.onModuleDestroy();
  });

  it("外部直播源建的房间（playback_url 是平台自己的 /hls/ext_…）不归常驻转推管", async () => {
    rows.push({ id: "r_ext", playback_url: "/hls/ext_src_1/index.m3u8" });
    rows.push({ id: "r1", playback_url: "http://src/a.flv" });
    const svc = new OnDemandPullService();
    await (svc as unknown as { sweep: () => Promise<void> }).sweep();
    // 只拉第三方直链那一间；拿平台自己的 HLS 当源只会 403 后无限重试
    expect(spawned.length).toBe(1);
    expect(svc["procs"].has("r_ext")).toBe(false);
    expect(svc["procs"].has("r1")).toBe(true);
    svc.onModuleDestroy();
  });

  it("外部直播源的房间不会被 ensurePull 拉起（返回 404，由外部源服务负责它的流）", async () => {
    vi.mocked(getRoom).mockResolvedValueOnce({
      id: "r_ext",
      roomType: "redirect",
      playbackUrl: "/hls/ext_src_1/index.m3u8",
    } as never);
    const svc = new OnDemandPullService();
    await expect(svc.ensurePull("r_ext")).rejects.toMatchObject({ code: 404 });
    expect(spawned.length).toBe(0);
    svc.onModuleDestroy();
  });
});
