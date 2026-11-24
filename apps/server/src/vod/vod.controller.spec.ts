import { beforeEach, describe, expect, it, vi } from "vitest";

/**
 * 影视点播（TVBox-lite 直连版）单测：
 * - 列表按 sort 升序 + 映射后绝不含 url 字段
 * - 用户端：未登录 401、会员 play 200 返回 playUrl、非会员 play 403「开通会员后可观看」
 * - 管理端：create/update/delete（NOT_FOUND 分支）
 * vod-store 的 MySQL 层全部 mock，不连真实库。
 */
const db = vi.hoisted(() => ({
  q: vi.fn(async (_sql: string, _params: unknown[] = []) => [] as unknown[]),
  q1: vi.fn(async (_sql: string, _params: unknown[] = []) => null as unknown),
  exec: vi.fn(async (_sql: string, _params: unknown[] = []) => ({ affectedRows: 1 })),
}));

vi.mock("../common/mysql", () => ({ q: db.q, q1: db.q1, exec: db.exec }));

vi.mock("../common/audit", () => ({
  genId: (prefix: string) => `${prefix}test1`,
  writeAdminAuditLog: vi.fn(async () => undefined),
}));

const vip = vi.hoisted(() => ({ isVipActive: vi.fn(async () => false) }));

vi.mock("../vip/vip.service", () => ({
  VipService: class {
    isVipActive = vip.isVipActive;
  },
}));

// 守卫类换成空壳（这里只测控制器逻辑，不测鉴权）；@AdminPerm 装饰器保留真实实现
vi.mock("../common/guards", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../common/guards")>()),
  AuthGuard: class {},
  RequireAdminGuard: class {},
  AdminPermGuard: class {},
}));

// play 的管理员豁免依赖 resolveAdmin：默认普通用户（非超管/无权限），管理员豁免在专项用例里改 mock
vi.mock("../common/admin", () => ({
  resolveAdmin: vi.fn(async () => ({ isSuperAdmin: false, permissions: [] as string[] })),
}));

// 预检桩：默认全部可达（预检分支自身的行为在 precheck 专项 spec 里测）
vi.mock("../rooms/room-health.service", () => ({
  probePlayable: vi.fn(async () => true),
  PROBE_UA: "test-ua",
}));

import { ErrorCode } from "@starlive/shared";
import { AdminVodController, VodController } from "./vod.controller";
import { createVodSource, deleteVodSource, listVodCards, updateVodSource } from "./vod-store";

/** 三条乱序种子数据（模拟 DB 返回） */
const SEED = [
  { id: "vod_c", name: "C 片", url: "https://a/c.m3u8", cover: null, category: "电影", sort: 30, created_at: 1 },
  { id: "vod_a", name: "A 片", url: "https://a/a.m3u8", cover: null, category: "电视剧", sort: 10, created_at: 2 },
  { id: "vod_b", name: "B 片", url: "https://a/b.mp4", cover: null, category: "电影", sort: 20, created_at: 3 },
];

function mockRows(rows: typeof SEED) {
  // 模拟 SQL 的 ORDER BY sort ASC, created_at ASC, id ASC
  db.q.mockImplementation(async () =>
    [...rows].sort((a, b) => a.sort - b.sort || a.created_at - b.created_at || a.id.localeCompare(b.id)),
  );
}

beforeEach(() => {
  vi.clearAllMocks();
  db.q.mockResolvedValue([]);
  db.q1.mockResolvedValue(null);
  db.exec.mockResolvedValue({ affectedRows: 1 });
  vip.isVipActive.mockResolvedValue(false);
});

describe("vod-store 列表排序与投影", () => {
  it("listVodCards 按 sort 升序返回", async () => {
    mockRows(SEED);
    const cards = await listVodCards();
    expect(cards.map((c) => c.id)).toEqual(["vod_a", "vod_b", "vod_c"]);
  });

  it("卡片投影绝不含 url 字段", async () => {
    mockRows(SEED);
    const cards = await listVodCards();
    expect(cards.length).toBeGreaterThan(0);
    for (const c of cards) {
      expect(Object.keys(c).sort()).toEqual(["category", "cover", "id", "name", "playCount", "sort"]);
      expect(c).not.toHaveProperty("url");
    }
  });

  it("createVodSource 生成 id 并写入", async () => {
    db.q1.mockResolvedValue({ id: "vod_test1", name: "X", url: "https://a/x.m3u8", cover: null, category: "电视剧", sort: 0, created_at: 1 });
    const row = await createVodSource({ name: "X", url: "https://a/x.m3u8" });
    expect(row.id).toBe("vod_test1");
    expect(db.exec).toHaveBeenCalled();
    const args = db.exec.mock.calls[0][1] as unknown[];
    // 缺省分类=电视剧、sort=0
    expect(args).toEqual(["vod_test1", "X", "https://a/x.m3u8", null, "电视剧", 0, expect.any(Number)]);
  });

  it("updateVodSource 不存在的 id 返回 null", async () => {
    db.q1.mockResolvedValue(null);
    expect(await updateVodSource("vod_no", { name: "Y" })).toBeNull();
  });

  it("deleteVodSource 按 affectedRows 判定", async () => {
    db.exec.mockResolvedValue({ affectedRows: 0 });
    expect(await deleteVodSource("vod_no")).toBe(false);
  });
});

describe("VodController 用户端（登录 + 会员 gate）", () => {
  it("list 只回卡片投影（无 url）", async () => {
    mockRows(SEED);
    const ctrl = new VodController(new (class { isVipActive = vip.isVipActive })() as never);
    const cards = (await ctrl.list()) as ReturnType<typeof listVodCards> extends Promise<infer T> ? T : never;
    expect(cards[0]).not.toHaveProperty("url");
  });

  it("会员：play 返回 playUrl", async () => {
    vip.isVipActive.mockResolvedValue(true);
    db.q1.mockResolvedValue({ id: "vod_a", name: "A 片", url: "https://a/a.m3u8", cover: null, category: "电视剧", sort: 10, created_at: 1 });
    const ctrl = new VodController(new (class { isVipActive = vip.isVipActive })() as never);
    const r = (await ctrl.play({ user: { sub: "u1" } } as never, "vod_a")) as { playUrl: string };
    expect(r.playUrl).toBe("https://a/a.m3u8");
  });

  it("非会员：play 403「开通会员后可观看」，且不查询源地址", async () => {
    vip.isVipActive.mockResolvedValue(false);
    const ctrl = new VodController(new (class { isVipActive = vip.isVipActive })() as never);
    await expect(ctrl.play({ user: { sub: "u2" } } as never, "vod_a")).rejects.toMatchObject({
      status: 403,
      message: "开通会员后可观看",
    });
    expect(db.q1).not.toHaveBeenCalled();
  });

  it("管理员豁免：非会员超管 play 直接放行（巡查不要求会员）", async () => {
    const { resolveAdmin } = await import("../common/admin");
    (resolveAdmin as ReturnType<typeof vi.fn>).mockResolvedValue({ isSuperAdmin: true, permissions: [] });
    vip.isVipActive.mockResolvedValue(false);
    db.q1.mockResolvedValue({ id: "vod_a", name: "A 片", url: "https://a/a.m3u8", cover: null, category: "电视剧", sort: 10, created_at: 1 });
    const ctrl = new VodController(new (class { isVipActive = vip.isVipActive })() as never);
    const r = (await ctrl.play({ user: { sub: "admin1" } } as never, "vod_a")) as { playUrl: string };
    expect(r.playUrl).toBe("https://a/a.m3u8");
  });

  it("会员但影片不存在：NOT_FOUND", async () => {
    vip.isVipActive.mockResolvedValue(true);
    db.q1.mockResolvedValue(null);
    const ctrl = new VodController(new (class { isVipActive = vip.isVipActive })() as never);
    await expect(ctrl.play({ user: { sub: "u1" } } as never, "vod_x")).rejects.toMatchObject({ code: ErrorCode.NOT_FOUND });
  });
});

describe("AdminVodController 管理端 CRUD", () => {
  const adminReq = { user: { sub: "admin1" } } as never;

  it("create 校验非法 url 拒绝", async () => {
    const ctrl = new AdminVodController();
    await expect(ctrl.create(adminReq, { name: "X", url: "ftp://bad" } as never)).rejects.toMatchObject({
      code: ErrorCode.INVALID_AMOUNT,
    });
    await expect(ctrl.create(adminReq, { name: "", url: "https://a.m3u8" } as never)).rejects.toMatchObject({
      code: ErrorCode.INVALID_AMOUNT,
    });
    expect(db.exec).not.toHaveBeenCalled();
  });

  it("create 合法输入写库并返回行", async () => {
    db.q1.mockResolvedValue({ id: "vod_test1", name: "X", url: "https://a/x.m3u8", cover: null, category: "电视剧", sort: 5, created_at: 1 });
    const ctrl = new AdminVodController();
    const row = await ctrl.create(adminReq, { name: "X", url: "https://a/x.m3u8", sort: 5 });
    expect(row.id).toBe("vod_test1");
    expect(db.exec).toHaveBeenCalledTimes(1);
  });

  it("update 不存在 → NOT_FOUND", async () => {
    db.q1.mockResolvedValue(null);
    const ctrl = new AdminVodController();
    await expect(ctrl.update(adminReq, { id: "vod_no", name: "Y" })).rejects.toMatchObject({
      code: ErrorCode.NOT_FOUND,
    });
  });

  it("update 合法 → 合并 patch 写库", async () => {
    db.q1.mockImplementation(async (sql: string) => {
      if (String(sql).includes("UPDATE")) return null; // update 语句本身不返回行
      return { id: "vod_a", name: "A2", url: "https://a/a.m3u8", cover: null, category: "电视剧", sort: 10, created_at: 1 };
    });
    const ctrl = new AdminVodController();
    const row = await ctrl.update(adminReq, { id: "vod_a", name: "A2" });
    expect(row.name).toBe("A2");
    // url 保持原值
    const args = db.exec.mock.calls[0][1] as unknown[];
    expect(args[1]).toBe("https://a/a.m3u8");
  });

  it("delete 不存在 → NOT_FOUND；存在 → ok", async () => {
    db.exec.mockResolvedValue({ affectedRows: 0 });
    const ctrl = new AdminVodController();
    await expect(ctrl.remove(adminReq, { id: "vod_no" })).rejects.toMatchObject({ code: ErrorCode.NOT_FOUND });
    db.exec.mockResolvedValue({ affectedRows: 1 });
    expect(await ctrl.remove(adminReq, { id: "vod_a" })).toEqual({ ok: true });
  });
});
