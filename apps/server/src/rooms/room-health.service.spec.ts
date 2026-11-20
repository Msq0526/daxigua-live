import { beforeEach, describe, expect, it, vi } from "vitest";

/**
 * redirect 房死链健康检查 单测（不发真实网络请求）：
 * - mock ../common/mysql / room-store：redirect 房与 last_check_failed 标记走内存表
 * - mock ../common/audit：审计只记录
 * - mock 全局 fetch：按 URL 决定可达/不可达/超时
 * 断言：
 * 1. 连续 2 轮不可达 → last_check_failed=1；只失败 1 轮 → 挂起不落标记
 * 2. 已标记房恢复可达 → 清标记（recovered 计数）
 * 3. 无 playback_url 视为不可达（同样按连续 2 次规则）
 * 4. 统计数字（total/probed/alive/dead/markedDead/recovered）正确
 * 5. probeUrlOnce：2xx 可达 / 4xx 不可达 / 3xx 跟随跳转
 */
const db = vi.hoisted(() => {
  const state = {
    rooms: [] as Array<{ id: string; playback_url: string | null; last_check_failed: number }>,
  };
  const q = vi.fn(async (sql: string) => {
    const s = String(sql).replace(/\s+/g, " ");
    if (s.includes("SELECT id, playback_url FROM rooms")) {
      return state.rooms
        .filter((r) => r.playback_url !== null)
        .map((r) => ({ id: r.id, playback_url: r.playback_url }));
    }
    return [];
  });
  const q1 = vi.fn(async (sql: string, params: unknown[] = []) => {
    const s = String(sql).replace(/\s+/g, " ");
    if (s.includes("SELECT last_check_failed FROM rooms")) {
      const r = state.rooms.find((x) => x.id === String(params[0]));
      return r ? { last_check_failed: r.last_check_failed } : null;
    }
    return null;
  });
  const exec = vi.fn(async (sql: string, params: unknown[] = []) => {
    const s = String(sql).replace(/\s+/g, " ");
    if (s.startsWith("UPDATE rooms SET last_check_failed")) {
      const r = state.rooms.find((x) => x.id === String(params[1]));
      if (r) r.last_check_failed = Number(params[0]);
      return { affectedRows: r ? 1 : 0 };
    }
    return { affectedRows: 0 };
  });
  return { state, q, q1, exec };
});
vi.mock("../common/mysql", () => ({ q: db.q, q1: db.q1, exec: db.exec }));

vi.mock("../common/room-store", async (orig) => {
  const mod = await orig<typeof import("../common/room-store")>();
  return {
    ...mod,
    listRedirectRoomUrls: async () =>
      db.state.rooms.map((r) => ({ id: r.id, playbackUrl: r.playback_url })),
    getRoomCheckFailed: async (roomId: string) =>
      db.state.rooms.find((r) => r.id === roomId)?.last_check_failed === 1,
    setRoomCheckFailed: async (roomId: string, failed: boolean) => {
      const r = db.state.rooms.find((x) => x.id === roomId);
      if (r) r.last_check_failed = failed ? 1 : 0;
    },
    getRoom: async (roomId: string) => {
      const r = db.state.rooms.find((x) => x.id === roomId);
      return r ? { id: r.id, status: "active" as const } : null;
    },
    setRoomStatus: async (roomId: string, status: string) => {
      const r = db.state.rooms.find((x) => x.id === roomId);
      if (r) r.status = status;
    },
  };
});

const audits = vi.hoisted(() => ({ entries: [] as string[] }));
vi.mock("../common/audit", () => ({
  writeAdminAuditLog: vi.fn(async (action: string) => {
    audits.entries.push(action);
  }),
}));

/** fetch 桩：dead:url 前缀 → 404；segfail: → 索引 200 但分片仅几字节；ok: → 索引+大分片；slow: 挂起；redirect-a: 302 */
let fetchCalls: string[] = [];
vi.stubGlobal(
  "fetch",
  vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
    const url = typeof input === "string" ? input : input.toString();
    fetchCalls.push(url);
    if (url.includes("dead:")) {
      return new Response("nope", { status: 404 });
    }
    if (url.includes("segfail.example")) {
      // 索引 200 但视频分片仅 512B（<10KB）→ 深探测应判不可达（「等待信号/僵死」房）
      if (/\.m3u8/i.test(url)) {
        return new Response("#EXTM3U\n#EXTINF:4,\nseg1.ts\n", { status: 200 });
      }
      return new Response(new Uint8Array(512), { status: 200 });
    }
    if (url.includes("slow.")) {
      // 挂到 init.signal 上：probeUrlOnce 的 AbortController 超时会 abort 它
      return new Promise<Response>((_resolve, reject) => {
        const signal = (init as RequestInit | undefined)?.signal as AbortSignal | undefined;
        if (signal) {
          signal.addEventListener("abort", () =>
            reject(new Error("This operation was aborted")),
          );
        }
      });
    }
    if (url.startsWith("https://redirect-a.example/")) {
      return new Response(null, {
        status: 302,
        headers: { location: "https://final.example/x.m3u8" },
      });
    }
    // 默认 ok：m3u8 索引 + 大分片（>10KB）→ 深探测通过
    if (/\.m3u8/i.test(url)) {
      return new Response("#EXTM3U\n#EXTINF:4,\nseg1.ts\n", { status: 200 });
    }
    return new Response(new Uint8Array(64 * 1024), { status: 200 });
  }),
);

import { probeUrlOnce, RoomHealthService } from "./room-health.service";
import { config } from "../config/config";

function seed(id: string, url: string | null, marked = 0) {
  db.state.rooms.push({ id, playback_url: url, last_check_failed: marked });
}

beforeEach(() => {
  db.state.rooms = [];
  fetchCalls = [];
  config.roomHealthTimeoutMs = 120; // 测试里短超时
  config.roomHealthConcurrency = 4;
});

describe("probeUrlOnce", () => {
  it("2xx 可达、4xx 不可达、超时不可达、3xx 跟随后可达", async () => {
    expect(await probeUrlOnce("https://ok.example/x.m3u8", 100)).toBe(true);
    expect(await probeUrlOnce("https://dead:1.example/x.m3u8", 100)).toBe(false);
    expect(await probeUrlOnce("https://slow.example/x.m3u8", 80)).toBe(false);
    expect(await probeUrlOnce("https://redirect-a.example/x.m3u8", 200)).toBe(true);
  });
});

describe("RoomHealthService.runRound：连续 2 次标记 / 恢复清除", () => {
  it("第一轮失败只挂起不落标记，第二轮仍失败落 last_check_failed=1", async () => {
    seed("r1", "https://dead:1.example/x.m3u8");
    const svc = new RoomHealthService();
    const s1 = await svc.runRound("manual");
    expect(s1).toMatchObject({ total: 1, probed: 1, alive: 0, dead: 1, markedDead: 0 });
    expect(db.state.rooms[0].last_check_failed).toBe(0);

    const s2 = await svc.runRound("manual");
    expect(s2.markedDead).toBe(1);
    expect(db.state.rooms[0].last_check_failed).toBe(1);
    expect(audits.entries.filter((a) => a === "room_health_round")).toHaveLength(2);
  });

  it("已标记房恢复可达 → 清标记 + recovered 计数", async () => {
    seed("r2", "https://ok.example/live.m3u8", 1);
    const svc = new RoomHealthService();
    const s = await svc.runRound("manual");
    expect(s).toMatchObject({ alive: 1, recovered: 1, markedDead: 0 });
    expect(db.state.rooms[0].last_check_failed).toBe(0);
  });

  it("无 playback_url 视为不可达：两轮后落标记", async () => {
    seed("r3", null);
    const svc = new RoomHealthService();
    await svc.runRound("manual");
    expect(db.state.rooms[0].last_check_failed).toBe(0);
    await svc.runRound("manual");
    expect(db.state.rooms[0].last_check_failed).toBe(1);
  });

  it("统计：活/死房混合时各计数正确", async () => {
    seed("a", "https://ok.example/1.m3u8", 1); // 恢复
    seed("b", "https://dead:1.example/2.m3u8"); // 第一次失败（挂起）
    seed("c", "https://dead:2.example/3.m3u8", 1); // 持续失败
    const svc = new RoomHealthService();
    const s = await svc.runRound("manual");
    expect(s.total).toBe(3);
    expect(s.probed).toBe(3);
    expect(s.alive).toBe(1);
    expect(s.dead).toBe(2);
    expect(s.recovered).toBe(1);
    expect(s.markedDead).toBe(0);
  });

  it("listRooms SQL 口径只含 redirect 房（service 走 listRedirectRoomUrls）", async () => {
    seed("only", "https://ok.example/x.m3u8");
    const svc = new RoomHealthService();
    const s = await svc.runRound("manual");
    expect(s.total).toBe(1);
    expect(s.alive).toBe(1);
    // 深探测：先拉索引（m3u8），再拉分片（.ts）——首调用必须是索引
    expect(fetchCalls[0]).toBe("https://ok.example/x.m3u8");
    expect(fetchCalls.some((u) => u.includes(".ts"))).toBe(true);
  });

  it("索引 200 但分片 <10KB（僵死/等待信号）→ 深探测判死，两轮后下线", async () => {
    seed("stale", "https://segfail.example/live.m3u8");
    const svc = new RoomHealthService();
    const s1 = await svc.runRound("manual");
    expect(s1.dead).toBe(1);
    expect(s1.alive).toBe(0);
    expect(db.state.rooms[0].last_check_failed).toBe(0); // 第一轮挂起
    const s2 = await svc.runRound("manual");
    expect(s2.markedDead).toBe(1);
    expect(db.state.rooms[0].last_check_failed).toBe(1);
    expect(db.state.rooms[0].status).toBe("idle"); // 无流房已下线
  });
});
