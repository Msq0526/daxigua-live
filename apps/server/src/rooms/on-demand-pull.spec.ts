import { EventEmitter } from "node:events";
import { ErrorCode } from "@starlive/shared";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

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
  config: {
    ffmpegPath: "ffmpeg",
    appBaseUrl: "http://127.0.0.1:3000",
    mediamtxApi: "",
    maxTotalPulls: 8,
    /** 巡检开关（ensurePull 据此决定「在播」只认巡检的结论）；各用例按需改 */
    roomHealthEnabled: false,
  },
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
import { config } from "../config/config";
import {
  OnDemandPullService,
  isDirectSourceUrl,
  isRestreamRoom,
  restreamPath,
  retryDelayMs,
} from "./on-demand-pull.service";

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

describe("isRestreamRoom / restreamPath：观众看服务器转推出来的流", () => {
  it("导入频道（redirect 房 + 第三方直链源）才是；主播自己的房间、后台「外部直播源」的房间不是", () => {
    expect(isRestreamRoom({ roomType: "redirect", playbackUrl: "http://src/a.flv" })).toBe(true);
    expect(isRestreamRoom({ roomType: "redirect", playbackUrl: "https://src/a.m3u8?sign=1" })).toBe(true);
    expect(isRestreamRoom({ roomType: "normal", playbackUrl: "http://src/a.flv" })).toBe(false);
    expect(isRestreamRoom({ roomType: "redirect", playbackUrl: "/hls/ext_src_1/index.m3u8" })).toBe(false);
    expect(isRestreamRoom({ roomType: "redirect", playbackUrl: null })).toBe(false);
    expect(isRestreamRoom(null)).toBe(false);
  });

  it("播放地址是流服务器上 od_<房间 id> 那一路的 HLS", () => {
    expect(restreamPath("room_1")).toBe("/hls/od_room_1/index.m3u8");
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
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
  });

  it("启动后对账：在播频道自动拉起，无需观众", async () => {
    rows.push({ id: "r1", playback_url: "http://src/a.flv", status: "active", banned: 0 });
    const svc = new OnDemandPullService();
    await (svc as unknown as { sweep: () => Promise<void> }).sweep();
    expect(spawned.length).toBe(1);
    expect(svc["procs"].has("r1")).toBe(true);
    svc.onModuleDestroy();
  });

  it("没有观众也不回收：不查 MediaMTX readersCount，远超旧 5/30 分钟阈值也继续推", async () => {
    rows.push({ id: "r1", playback_url: "http://src/a.flv", status: "active", banned: 0 });
    // 若还有按观众数回收的逻辑，一定会去读 MediaMTX 的 paths/list（readersCount）
    const fetchSpy = vi.fn();
    vi.stubGlobal("fetch", fetchSpy);
    const svc = new OnDemandPullService();
    await (svc as unknown as { sweep: () => Promise<void> }).sweep();
    expect(spawned.length).toBe(1);

    // 模拟已经无人观看很久（旧实现 5 分钟 / 硬上限 30 分钟都会回收）
    svc["procs"].get("r1")!.startedAt = Date.now() - 31 * 60_000;
    await (svc as unknown as { sweep: () => Promise<void> }).sweep();
    await (svc as unknown as { sweep: () => Promise<void> }).sweep();

    expect(svc["procs"].has("r1")).toBe(true);
    expect(spawned[0].killed).toBe(false);
    expect(fetchSpy).not.toHaveBeenCalled();
    vi.unstubAllGlobals();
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

function roomRow(id: string, playbackUrl: string, status: "idle" | "active") {
  return { id, roomType: "redirect", playbackUrl, status, banned: false } as never;
}

describe("观众打开频道（ensurePull）与巡检的配合", () => {
  beforeEach(() => {
    spawned.length = 0;
    rows.length = 0;
    vi.clearAllMocks();
    vi.mocked(getRoom).mockReset();
  });
  afterEach(() => {
    vi.unstubAllEnvs();
    config.roomHealthEnabled = false;
  });

  it("常驻 + 巡检开着：没被巡检确认在播的频道不拉——登录观众和游客都一样（等巡检探到源恢复后自动上架）", async () => {
    config.roomHealthEnabled = true;
    vi.mocked(getRoom).mockResolvedValue(roomRow("r1", "http://src/a.flv", "idle"));
    const svc = new OnDemandPullService();
    await expect(svc.ensurePull("r1")).rejects.toMatchObject({
      code: ErrorCode.NOT_FOUND,
      message: "频道暂时无法播放，请稍后再试",
    });
    await expect(svc.ensurePull("r1", { guest: true })).rejects.toMatchObject({ code: ErrorCode.NOT_FOUND });
    expect(spawned.length).toBe(0);
    expect(svc.pullStartedAt("r1")).toBeUndefined();

    // 巡检确认在播的：照常拉起，给的是服务器转推出来的地址（不是源站地址）
    vi.mocked(getRoom).mockResolvedValue(roomRow("r1", "http://src/a.flv", "active"));
    await expect(svc.ensurePull("r1")).resolves.toEqual({ playUrl: "/hls/od_r1/index.m3u8", reused: false });
    expect(svc.pullStartedAt("r1")).toEqual(expect.any(Number));
    expect(spawned.length).toBe(1);
    // 再打开：已经在推，复用
    await expect(svc.ensurePull("r1")).resolves.toEqual({ playUrl: "/hls/od_r1/index.m3u8", reused: true });
    expect(spawned.length).toBe(1);
    svc.onModuleDestroy();
  });

  it("游客只能看确认在播的频道（巡检关着也一样）：不让未登录的人把闲置频道的转推都点起来", async () => {
    config.roomHealthEnabled = false;
    vi.mocked(getRoom).mockResolvedValue(roomRow("r1", "http://src/a.flv", "idle"));
    const svc = new OnDemandPullService();
    await expect(svc.ensurePull("r1", { guest: true })).rejects.toMatchObject({ code: ErrorCode.NOT_FOUND });
    expect(spawned.length).toBe(0);
    // 登录观众可以：巡检关着时没有谁去把频道置为在播，只能让观众自己触发
    await expect(svc.ensurePull("r1")).resolves.toMatchObject({ reused: false });
    expect(spawned.length).toBe(1);
    svc.onModuleDestroy();
  });

  it("旧的 OD_ALWAYS_ON=0 不再生效：仍是常驻，不会退回「观众打开才拉」的按需模式", async () => {
    vi.stubEnv("OD_ALWAYS_ON", "0");
    config.roomHealthEnabled = true;
    const svc = new OnDemandPullService();
    expect(svc.alwaysOnMode).toBe(true);
    // 巡检没确认在播的频道，登录观众也不能把它点起来（和常驻模式口径一致）
    vi.mocked(getRoom).mockResolvedValue(roomRow("r1", "http://src/a.flv", "idle"));
    await expect(svc.ensurePull("r1")).rejects.toMatchObject({ code: ErrorCode.NOT_FOUND });
    expect(spawned.length).toBe(0);
    // 在播频道由对账自动拉起，不需要观众
    rows.push({ id: "r1", playback_url: "http://src/a.flv", status: "active", banned: 0 });
    await (svc as unknown as { sweep: () => Promise<void> }).sweep();
    expect(spawned.length).toBe(1);
    svc.onModuleDestroy();
  });

  it("恒为常驻模式（无观众回收已删除，巡检的旧判断恒为 true）", () => {
    expect(new OnDemandPullService().alwaysOnMode).toBe(true);
  });

  it("路数上限只受 OD_MAX_PULLS 资源限制，和观众数无关", async () => {
    vi.stubEnv("OD_MAX_PULLS", "2");
    for (let i = 1; i <= 3; i++) {
      rows.push({ id: `r${i}`, playback_url: `http://src/${i}.flv`, status: "active", banned: 0 });
    }
    const svc = new OnDemandPullService();
    await (svc as unknown as { sweep: () => Promise<void> }).sweep();
    expect(spawned.length).toBe(2); // 达到资源上限，第 3 路等槽位
    expect(svc["procs"].has("r3")).toBe(false);
    // r1 下播（不再需要推）释放一个槽位 → 下一轮补上 r3（不需要任何观众）
    rows[0].status = "idle";
    svc.stopPull("r1");
    await (svc as unknown as { sweep: () => Promise<void> }).sweep();
    expect(spawned.length).toBe(3);
    expect(svc["procs"].has("r3")).toBe(true);
    svc.onModuleDestroy();
  });
});

describe("restartPull：巡检探到源恢复后重新拉起转推", () => {
  beforeEach(() => {
    spawned.length = 0;
    rows.length = 0;
    vi.clearAllMocks();
    vi.mocked(getRoom).mockReset();
  });
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it("不管房间现在是什么状态都立刻起一路；已经在推的先停掉再用新地址起", async () => {
    rows.push({ id: "r1", playback_url: "http://src/old.flv?sign=1", status: "active", banned: 0 });
    const svc = new OnDemandPullService();
    await (svc as unknown as { sweep: () => Promise<void> }).sweep();
    expect(spawned.length).toBe(1);

    // 巡检判它断了（房间被置 idle、转推被停），之后探到源换了新签名
    rows[0].status = "idle";
    rows[0].playback_url = "http://src/new.flv?sign=2";
    svc.stopPull("r1");
    expect(svc.pullStartedAt("r1")).toBeUndefined();

    await expect(svc.restartPull("r1", "http://src/new.flv?sign=2")).resolves.toBe(true);
    expect(spawned.length).toBe(2);
    expect(svc["procs"].get("r1")?.src).toBe("http://src/new.flv?sign=2");
    expect(svc.pullStartedAt("r1")).toEqual(expect.any(Number));

    // 紧跟着的对账：房间还是 idle，转推刚起 → 宽限期内不掐（等巡检看到服务器自己的流出画面）
    await (svc as unknown as { sweep: () => Promise<void> }).sweep();
    expect(svc["procs"].has("r1")).toBe(true);
    expect(spawned[1].killed).toBe(false);
    svc.onModuleDestroy();
  });

  it("地址不是第三方直链 → 不拉（返回 false）", async () => {
    const svc = new OnDemandPullService();
    await expect(svc.restartPull("r1", "/hls/ext_src_1/index.m3u8")).resolves.toBe(false);
    expect(spawned.length).toBe(0);
    svc.onModuleDestroy();
  });

  it("转推路数达到 OD_MAX_PULLS 资源上限 → 返回 false（巡检据此按间隔再探）", async () => {
    vi.stubEnv("OD_MAX_PULLS", "8"); // 资源限制可配置，与观众数无关
    const svc = new OnDemandPullService();
    for (let i = 1; i <= 8; i++) await expect(svc.restartPull(`r${i}`, `http://src/${i}.flv`)).resolves.toBe(true);
    await expect(svc.restartPull("r9", "http://src/9.flv")).resolves.toBe(false);
    expect(spawned.length).toBe(8);
    svc.onModuleDestroy();
  });

  it("pullStartedAt：在推时是转推是什么时候起的；停了变回 undefined（巡检据此认出「转推重启了」）", async () => {
    const svc = new OnDemandPullService();
    expect(svc.pullStartedAt("r1")).toBeUndefined();
    await svc.restartPull("r1", "http://src/a.flv");
    const started = svc.pullStartedAt("r1");
    expect(started).toEqual(expect.any(Number));
    svc.stopPull("r1");
    expect(svc.pullStartedAt("r1")).toBeUndefined();
    // 重新拉起：时间变了
    await svc.restartPull("r1", "http://src/a.flv");
    expect(svc.pullStartedAt("r1")).toBeGreaterThanOrEqual(started as number);
    svc.onModuleDestroy();
  });
});
