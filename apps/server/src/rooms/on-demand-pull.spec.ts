import { EventEmitter } from "node:events";
import { beforeEach, describe, expect, it, vi } from "vitest";

/**
 * 导入频道转推的生命周期（2026-11-25 起默认常驻）：
 * 房间在播就一直推，跟有没有观众无关；只有房间下播/被封/被删才停。
 * 刚拉起的转推有 90 秒宽限期（idleGraceMs）：房间还没被巡检确认（status=idle）时对账不掐它。
 * 这里用假 ffmpeg 进程验证对账逻辑，不真的拉流。
 */

/**
 * 对账查出来的房间行（rooms 表）。
 * status 是 ENUM('idle','connected','active')；banned 是 TINYINT(1)，mysql2 返回 0/1 数字。
 */
const rows: { id: string; playback_url: string | null; status: string; banned: number }[] = [];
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

import { q } from "../common/mysql";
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
    // getRoom 只在 ensurePull 用到：清掉上一个用例留下的返回值，默认「查不到房间」
    vi.mocked(getRoom).mockReset();
  });

  it("启动后对账：在播频道自动拉起，无需观众", async () => {
    rows.push({ id: "r1", playback_url: "http://src/a.flv", status: "active", banned: 0 });
    const svc = new OnDemandPullService();
    await (svc as unknown as { sweep: () => Promise<void> }).sweep();
    expect(spawned.length).toBe(1);
    expect(svc["procs"].has("r1")).toBe(true);
    svc.onModuleDestroy();
  });

  it("没有观众也不回收（常驻模式不再看 readers）", async () => {
    rows.push({ id: "r1", playback_url: "http://src/a.flv", status: "active", banned: 0 });
    const svc = new OnDemandPullService();
    await (svc as unknown as { sweep: () => Promise<void> }).sweep();
    // 再跑几轮对账：进程还在推，不能被回收
    await (svc as unknown as { sweep: () => Promise<void> }).sweep();
    await (svc as unknown as { sweep: () => Promise<void> }).sweep();
    expect(svc["procs"].has("r1")).toBe(true);
    expect(spawned[0].killed).toBe(false);
    svc.onModuleDestroy();
  });

  it("不在播的房间（status=idle）不会被主动拉起：宽限期只保已经在跑的转推", async () => {
    rows.push({ id: "r_idle", playback_url: "http://src/dead.flv", status: "idle", banned: 0 });
    rows.push({ id: "r1", playback_url: "http://src/a.flv", status: "active", banned: 0 });
    const svc = new OnDemandPullService();
    await (svc as unknown as { sweep: () => Promise<void> }).sweep();
    await (svc as unknown as { sweep: () => Promise<void> }).sweep();
    // 只拉在播那一间；巡检判死的频道不能被对账重新拉起来
    expect(spawned.length).toBe(1);
    expect(svc["procs"].has("r_idle")).toBe(false);
    expect(svc["procs"].has("r1")).toBe(true);
    svc.onModuleDestroy();
  });

  it("房间下播（status 不再 active）超过宽限期 → 停止转推", async () => {
    rows.push({ id: "r1", playback_url: "http://src/a.flv", status: "active", banned: 0 });
    const svc = new OnDemandPullService();
    await (svc as unknown as { sweep: () => Promise<void> }).sweep();
    expect(svc["procs"].has("r1")).toBe(true);

    // 巡检判死：房间被置 idle；转推已经跑了很久（远超 90 秒宽限期）
    rows[0].status = "idle";
    svc["procs"].get("r1")!.startedAt = Date.now() - 91_000;
    await (svc as unknown as { sweep: () => Promise<void> }).sweep();
    expect(svc["procs"].has("r1")).toBe(false);
    expect(spawned[0].killed).toBe(true);
    // 停了也不会补拉（不在播的房间不补）
    expect(spawned.length).toBe(1);
    svc.onModuleDestroy();
  });

  it("对账查询不按 status 过滤（idle 房也要查得出来，才分得清「房间没了」和「巡检还没确认」）", async () => {
    const svc = new OnDemandPullService();
    await (svc as unknown as { sweep: () => Promise<void> }).sweep();
    const sql = String(vi.mocked(q).mock.calls[0][0]);
    expect(sql).toContain("room_type = 'redirect'");
    // 修复前 WHERE 里有 status = 'active'：只查在播房，刚拉起、房间还是 idle 的转推查不到 → 被当成下播掐掉
    expect(sql.replace(/SELECT[\s\S]*?FROM/i, "")).not.toMatch(/\bstatus\b/);
    svc.onModuleDestroy();
  });

  it("刚拉起的转推：房间还没被巡检确认（status=idle）→ 不掐，等巡检确认", async () => {
    rows.push({ id: "r1", playback_url: "http://src/a.flv", status: "active", banned: 0 });
    const svc = new OnDemandPullService();
    await (svc as unknown as { sweep: () => Promise<void> }).sweep();
    expect(spawned.length).toBe(1);

    // 房间不是 active 了，但转推刚起（远在宽限期内）→ 连跑几轮对账都不动它
    rows[0].status = "idle";
    await (svc as unknown as { sweep: () => Promise<void> }).sweep();
    await (svc as unknown as { sweep: () => Promise<void> }).sweep();
    expect(svc["procs"].has("r1")).toBe(true);
    expect(spawned[0].killed).toBe(false);
    expect(spawned.length).toBe(1);

    // 巡检确认源活着 → 房间回到 active：还是原来那个进程，不重启
    rows[0].status = "active";
    await (svc as unknown as { sweep: () => Promise<void> }).sweep();
    expect(svc["procs"].get("r1")?.proc).toBe(spawned[0]);
    expect(spawned.length).toBe(1);
    expect(spawned[0].killed).toBe(false);
    svc.onModuleDestroy();
  });

  it("观众打开还没被巡检确认的频道：ensurePull 立即拉起，紧跟着的对账不掐它，超过宽限期才停", async () => {
    // 刚导入的频道：房间还是 idle，巡检（45 秒一轮）还没跑到它
    rows.push({ id: "r1", playback_url: "http://src/a.flv", status: "idle", banned: 0 });
    vi.mocked(getRoom).mockResolvedValueOnce({
      id: "r1",
      roomType: "redirect",
      playbackUrl: "http://src/a.flv",
      status: "idle",
      banned: false,
    } as never);
    const svc = new OnDemandPullService();
    await expect(svc.ensurePull("r1")).resolves.toMatchObject({ reused: false });
    expect(spawned.length).toBe(1);

    // 观众打开几秒后对账就跑了一轮：房间仍是 idle，但转推刚起 → 不掐（之前就是这样被误杀的）
    await (svc as unknown as { sweep: () => Promise<void> }).sweep();
    expect(svc["procs"].has("r1")).toBe(true);
    expect(spawned[0].killed).toBe(false);
    // 宽限期内再对账几轮也还在
    await (svc as unknown as { sweep: () => Promise<void> }).sweep();
    await (svc as unknown as { sweep: () => Promise<void> }).sweep();
    expect(spawned[0].killed).toBe(false);
    expect(spawned.length).toBe(1);

    // 巡检一直没确认（源其实已经死了）→ 转推超过宽限期就停
    svc["procs"].get("r1")!.startedAt = Date.now() - 91_000;
    await (svc as unknown as { sweep: () => Promise<void> }).sweep();
    expect(svc["procs"].has("r1")).toBe(false);
    expect(spawned[0].killed).toBe(true);
    expect(spawned.length).toBe(1);
    svc.onModuleDestroy();
  });

  it("房间被封 → 立即停止转推（转推刚起也不等宽限期）", async () => {
    rows.push({ id: "r1", playback_url: "http://src/a.flv", status: "active", banned: 0 });
    rows.push({ id: "r2", playback_url: "http://src/b.flv", status: "active", banned: 0 });
    const svc = new OnDemandPullService();
    await (svc as unknown as { sweep: () => Promise<void> }).sweep();
    expect(spawned.length).toBe(2);

    // 两路转推都刚起（远在宽限期内）就被封：房间是在播还是 idle 都立刻停
    rows[0].banned = 1;
    rows[1].banned = 1;
    rows[1].status = "idle";
    await (svc as unknown as { sweep: () => Promise<void> }).sweep();
    expect(svc["procs"].has("r1")).toBe(false);
    expect(svc["procs"].has("r2")).toBe(false);
    expect(spawned[0].killed).toBe(true);
    expect(spawned[1].killed).toBe(true);
    svc.onModuleDestroy();
  });

  it("房间被删除 → 立即停止转推（转推刚起也不等宽限期）", async () => {
    rows.push({ id: "r1", playback_url: "http://src/a.flv", status: "active", banned: 0 });
    const svc = new OnDemandPullService();
    await (svc as unknown as { sweep: () => Promise<void> }).sweep();
    expect(svc["procs"].has("r1")).toBe(true);

    // 房间行没了 = 被删
    rows.length = 0;
    await (svc as unknown as { sweep: () => Promise<void> }).sweep();
    expect(svc["procs"].has("r1")).toBe(false);
    expect(spawned[0].killed).toBe(true);
    svc.onModuleDestroy();
  });

  it("播放源不再是第三方直链 → 立即停止转推（转推刚起也不等宽限期）", async () => {
    rows.push({ id: "r1", playback_url: "http://src/a.flv", status: "active", banned: 0 });
    const svc = new OnDemandPullService();
    await (svc as unknown as { sweep: () => Promise<void> }).sweep();
    expect(svc["procs"].has("r1")).toBe(true);

    // 地址被换成了平台自己的播放地址（不是源）：停掉，也不拿它重新拉
    rows[0].playback_url = "/hls/ext_src_1/index.m3u8";
    await (svc as unknown as { sweep: () => Promise<void> }).sweep();
    expect(svc["procs"].has("r1")).toBe(false);
    expect(spawned[0].killed).toBe(true);
    expect(spawned.length).toBe(1);
    svc.onModuleDestroy();
  });

  it("源地址被刷新（新签名）→ 用新地址重启，不会一直用旧签名", async () => {
    rows.push({ id: "r1", playback_url: "http://src/old.flv?sign=1", status: "active", banned: 0 });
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
    rows.push({ id: "r1", playback_url: "http://src/a.flv", status: "active", banned: 0 });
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
    rows.push({ id: "r_ext", playback_url: "/hls/ext_src_1/index.m3u8", status: "active", banned: 0 });
    rows.push({ id: "r1", playback_url: "http://src/a.flv", status: "active", banned: 0 });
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
