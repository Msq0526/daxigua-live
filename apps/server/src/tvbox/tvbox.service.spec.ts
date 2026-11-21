import { beforeEach, describe, expect, it, vi } from "vitest";

/**
 * TVBox 直播源接口单测（不连真实 MySQL/Redis）：
 * - mock ../common/mysql：按 SQL 文本返回假房间行 / 会员记录
 * - mock ../common/jwt：verifyJwt 按预置 token 表判定
 * - buildTxt/buildM3u/buildConfig：纯函数，直接断言格式
 * 重点：会员门禁三态（无 token 403 / 无效 token 403 / 过期会员 403 / 有效会员 200）、
 *       active 过滤、名称转义（含逗号的房间名）。
 */
const db = vi.hoisted(() => {
  const state = {
    rooms: [] as Array<Record<string, unknown>>,
    memberUserIds: [] as string[],
  };

  // 模拟 listChannels 的 SQL：WHERE status='active' AND banned=0 AND is_public=1
  // AND password_hash IS NULL AND stream_key IS NOT NULL（与真实查询同口径）
  const q = vi.fn(async () =>
    state.rooms.filter(
      (r) =>
        r.status === "active" &&
        Number(r.banned) === 0 &&
        Number(r.is_public) === 1 &&
        r.password_hash == null &&
        r.stream_key != null,
    ),
  );

  const q1 = vi.fn(async (sql: string, params: unknown[] = []) => {
    const s = String(sql).replace(/\s+/g, " ");
    if (s.includes("FROM memberships")) {
      const userId = String(params[0]);
      const now = Number(params[1] ?? 0);
      // 模拟「会员 2026-01-01 过期」的用户：now 晚于过期时间则查不到记录
      const expiredAt = 1767225600000; // 2026-01-01
      const active =
        state.memberUserIds.includes(userId) &&
        (state.memberUserIds.length === 0 || now < expiredAt || userId === "u_vip_ok");
      return active ? { n: 1 } : { n: 0 };
    }
    return null;
  });

  return { state, q, q1 };
});

vi.mock("../common/mysql", () => ({ q: db.q, q1: db.q1, exec: vi.fn(async () => ({})) }));

const jwt = vi.hoisted(() => ({
  tokens: new Map<string, { sub: string } | null>(),
}));
vi.mock("../common/jwt", () => ({
  signJwt: vi.fn(async () => "signed.jwt.token"),
  verifyJwt: vi.fn(async (token: string) => jwt.tokens.get(token) ?? null),
}));

const mix = vi.hoisted(() => ({ active: new Set<string>() }));
vi.mock("../mix/mix.service", () => ({
  __esModule: true,
  MixService: class {
    hasActiveMix(roomId: string) {
      return mix.active.has(roomId);
    }
  },
}));
// 从被 mock 的模块拿不到原实现，这里仅用于 new TvboxService(mix) 注入；
// 上面 vi.mock 工厂返回的 MixService 类会通过下面的动态 import 获得。
async function newService(): Promise<TvboxService> {
  const mod = await import("../mix/mix.service");
  return new TvboxService(new mod.MixService() as InstanceType<typeof MixService>);
}

import type { Request, Response } from "express";
import { config } from "../config/config";
import {
  buildConfig,
  buildM3u,
  buildTxt,
  hlsUrl,
  MixService,
  sanitizeChannelName,
  TvboxService,
} from "./tvbox.service";

const BASE = "http://192.168.1.10:3000";

function room(partial: {
  id: string;
  title: string;
  status: string;
  stream_key?: string | null;
  is_public?: number;
  banned?: number;
  password_hash?: string | null;
}) {
  return {
    is_public: 1,
    banned: 0,
    password_hash: null,
    stream_key: `key_${partial.id}`,
    ...partial,
  };
}

/** 构造 Express res 桩：记录 status/header/body，供断言 */
function resStub() {
  const headers: Record<string, string> = {};
  const res = {
    statusCode: 200,
    headers,
    body: "" as string,
    setHeader(k: string, v: string) {
      headers[k.toLowerCase()] = v;
    },
    status(code: number) {
      this.statusCode = code;
      return this;
    },
    send(b: string) {
      this.body = b;
      return this;
    },
  };
  return res as unknown as Response & { statusCode: number; headers: Record<string, string>; body: string };
}

function reqStub(query: Record<string, string> = {}) {
  return { query, protocol: "http", get: () => "127.0.0.1:3000" } as unknown as Request;
}

/** 直接调用 controller.render 的三个格式（走同一套鉴权逻辑） */
async function renderAll(service: TvboxService, query: Record<string, string>) {
  const { TvboxController } = await import("./tvbox.controller");
  const ctrl = new TvboxController(service);
  const out: Record<string, ReturnType<typeof resStub>> = {};
  for (const fmt of ["txt", "m3u", "config"] as const) {
    const res = resStub();
    await (
      ctrl as unknown as {
        render: (req: Request, res: Response, f: typeof fmt) => Promise<void>;
      }
    ).render(reqStub(query), res, fmt);
    out[fmt] = res;
  }
  return out;
}

describe("tvbox 纯函数：格式生成", () => {
  it("buildTxt：首行分组 + 每行「名称,地址」", () => {
    const txt = buildTxt(
      [{ name: "小明的直播间", url: `${BASE}/hls/k1/index.m3u8` }],
    );
    const lines = txt.trimEnd().split("\n");
    expect(lines[0]).toBe("大西瓜直播,#genre#");
    expect(lines[1]).toBe(`小明的直播间,${BASE}/hls/k1/index.m3u8`);
    expect(lines).toHaveLength(2);
  });

  it("buildTxt：空频道列表也保留分组行", () => {
    const lines = buildTxt([]).trimEnd().split("\n");
    expect(lines).toEqual(["大西瓜直播,#genre#"]);
  });

  it("sanitizeChannelName：房间名含半角/全角逗号替换为 ·，换行压成空格", () => {
    expect(sanitizeChannelName("a,b")).toBe("a·b");
    expect(sanitizeChannelName("a，b")).toBe("a·b");
    expect(sanitizeChannelName("第一行\n第二行")).toBe("第一行 第二行");
    expect(sanitizeChannelName("  前后空格  ")).toBe("前后空格");
    expect(sanitizeChannelName("")).toBe("未命名频道");
    // 转义后行内逗号唯一：名称不再破坏「名称,地址」切分
    const txt = buildTxt([{ name: "哦,逗号", url: "http://x/1.m3u8" }]);
    const dataLine = txt.trimEnd().split("\n")[1];
    expect(dataLine).toBe("哦·逗号,http://x/1.m3u8");
  });

  it("buildM3u：EXTM3U 头 + EXTINF 属性 + 分组", () => {
    const m3u = buildM3u(
      [{ name: "频道A", url: `${BASE}/hls/k2/index.m3u8` }],
      "大西瓜直播",
      "",
    );
    const lines = m3u.trimEnd().split("\n");
    expect(lines[0]).toBe("#EXTM3U");
    expect(lines[1]).toBe(
      `#EXTINF:-1 tvg-logo="" group-title="大西瓜直播",频道A`,
    );
    expect(lines[2]).toBe(`${BASE}/hls/k2/index.m3u8`);
  });

  it("buildConfig：live 数组 + type:0 + txt 地址 + epg，vod 留空数组", () => {
    const cfg = JSON.parse(buildConfig(BASE));
    expect(Array.isArray(cfg.live)).toBe(true);
    expect(cfg.live[0].name).toBe("大西瓜直播");
    expect(cfg.live[0].type).toBe(0);
    expect(cfg.live[0].url).toBe(`${BASE}/api/tvbox/live.txt`);
    expect(typeof cfg.live[0].epg).toBe("string");
    expect(cfg.live[0].epg).toContain("epg");
    expect(Array.isArray(cfg.vod)).toBe(true);
    expect(cfg.vod).toHaveLength(0);
  });

  it("hlsUrl：拼全 appBaseUrl + /hls/<key>/index.m3u8", () => {
    expect(hlsUrl(BASE, "room_x")).toBe(`${BASE}/hls/room_x/index.m3u8`);
    expect(hlsUrl("http://h:3000/", "k")).toBe("http://h:3000/hls/k/index.m3u8");
  });
});

describe("tvbox listChannels：active 过滤 + 混流切换", () => {
  let service: TvboxService;

  beforeEach(async () => {
    db.state.rooms = [];
    db.state.memberUserIds = [];
    jwt.tokens.clear();
    mix.active.clear();
    service = await newService();
  });

  it("只输出 active 房间；idle/banned/私密/密码房不出现", async () => {
    db.state.rooms = [
      room({ id: "a", title: "在播房", status: "active" }),
      room({ id: "b", title: "未播房", status: "idle" }),
      room({ id: "c", title: "被封房", status: "active", banned: 1 }),
      room({ id: "d", title: "私密房", status: "active", is_public: 0 }),
      room({ id: "e", title: "密码房", status: "active", password_hash: "x" }),
      room({ id: "f", title: "无推流key", status: "active", stream_key: null }),
    ];
    const channels = await service.listChannels();
    expect(channels.map((c) => c.name)).toEqual(["在播房"]);
    // base 来自 config.appBaseUrl（测试环境从仓库 .env 读到 http://127.0.0.1:3000）
    expect(channels[0].url).toBe(hlsUrl(config.appBaseUrl, "key_a"));
  });

  it("混流中的房间切 mix_<roomId>", async () => {
    db.state.rooms = [room({ id: "mixer", title: "连麦房", status: "active" })];
    mix.active.add("mixer");
    const channels = await service.listChannels();
    expect(channels[0].url).toContain("/hls/mix_mixer/index.m3u8");
  });

  it("房间名含逗号时输出行已转义（txt 与 m3u 一致）", async () => {
    db.state.rooms = [
      room({ id: "cm", title: "脱口秀,之夜", status: "active" }),
    ];
    const channels = await service.listChannels();
    const txt = buildTxt(channels);
    expect(txt).toContain("脱口秀·之夜,");
    expect(txt).not.toContain("脱口秀,之夜,");
    const m3u = buildM3u(channels);
    expect(m3u).toContain('group-title="大西瓜直播",脱口秀·之夜');
  });
});

describe("tvbox 会员门禁：token 三态", () => {
  let service: TvboxService;

  beforeEach(async () => {
    db.state.rooms = [room({ id: "a", title: "在播房", status: "active" })];
    db.state.memberUserIds = [];
    jwt.tokens.clear();
    mix.active.clear();
    service = await newService();
  });

  it("无 token → 三个接口 403「会员无效」，Content-Type text/plain", async () => {
    const out = await renderAll(service, {});
    for (const fmt of ["txt", "m3u", "config"] as const) {
      expect(out[fmt].statusCode).toBe(403);
      expect(out[fmt].body).toBe("会员无效");
      expect(out[fmt].headers["content-type"]).toBe("text/plain; charset=utf-8");
      expect(out[fmt].headers["access-control-allow-origin"]).toBe("*");
    }
  });

  it("token 无效（签名不对/不存在）→ 403", async () => {
    jwt.tokens.set("bad-token", null);
    const out = await renderAll(service, { token: "bad-token" });
    for (const fmt of ["txt", "m3u", "config"] as const) {
      expect(out[fmt].statusCode).toBe(403);
      expect(out[fmt].body).toBe("会员无效");
    }
  });

  it("会员已过期 → 403（token 本身有效但 memberships 无未过期记录）", async () => {
    // u_vip_expired 有 token，但 memberUserIds 为空 → isMember=false
    jwt.tokens.set("expired-user-token", { sub: "u_vip_expired" });
    const out = await renderAll(service, { token: "expired-user-token" });
    for (const fmt of ["txt", "m3u", "config"] as const) {
      expect(out[fmt].statusCode).toBe(403);
    }
    // service 层再验一次
    expect((await service.authorize("expired-user-token")).ok).toBe(false);
  });

  it("有效会员 + 合法 TVBox token（scope=tvbox）→ 200 且格式正确", async () => {
    jwt.tokens.set("good-token", { sub: "u_vip_ok", scope: "tvbox" });
    db.state.memberUserIds.push("u_vip_ok");
    const out = await renderAll(service, { token: "good-token" });

    // txt
    expect(out.txt.statusCode).toBe(200);
    expect(out.txt.body).toContain("大西瓜直播,#genre#");
    expect(out.txt.body).toContain("在播房,");
    // m3u
    expect(out.m3u.statusCode).toBe(200);
    expect(out.m3u.body).toMatch(/^#EXTM3U\n/);
    expect(out.m3u.body).toContain('group-title="大西瓜直播",在播房');
    // config
    expect(out.config.statusCode).toBe(200);
    const cfg = JSON.parse(out.config.body);
    expect(cfg.live[0].name).toBe("大西瓜直播");
    expect(cfg.vod).toEqual([]);
  });

  it("authorize：scope=tvbox 的有效会员返回 ok=true + userId", async () => {
    jwt.tokens.set("t1", { sub: "u_vip_ok", scope: "tvbox" });
    db.state.memberUserIds.push("u_vip_ok");
    const r = await service.authorize("t1");
    expect(r.ok).toBe(true);
    expect(r.userId).toBe("u_vip_ok");
  });

  it("authorize：普通登录 JWT（无 scope）→ 拒绝（M3：登录态不得当订阅 token 用）", async () => {
    jwt.tokens.set("login-token", { sub: "u_vip_ok" });
    db.state.memberUserIds.push("u_vip_ok");
    expect((await service.authorize("login-token")).ok).toBe(false);
  });

  it("authorize：scope≠tvbox（其他服务 token）→ 拒绝", async () => {
    jwt.tokens.set("other-token", { sub: "u_vip_ok", scope: "recording" });
    db.state.memberUserIds.push("u_vip_ok");
    expect((await service.authorize("other-token")).ok).toBe(false);
  });

  it("issueMyUrls：返回三个带 token 的完整地址", async () => {
    const urls = await service.issueMyUrls("u_vip_ok");
    expect(urls.token).toBe("signed.jwt.token");
    expect(urls.txtUrl).toContain("/api/tvbox/live.txt?token=");
    expect(urls.m3uUrl).toContain("/api/tvbox/m3u?token=");
    expect(urls.configUrl).toContain("/api/tvbox/config.json?token=");
    expect(urls.expiresAt).toBeGreaterThan(Date.now());
  });
});
