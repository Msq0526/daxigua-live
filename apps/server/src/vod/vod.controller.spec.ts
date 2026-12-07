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

// 后台上传视频的站内封面要补成完整地址：站点地址固定
vi.mock("../common/runtime-config", () => ({ getAppBaseUrl: async () => "https://site" }));

// 影视库开关（后台功能开关，存在 Redis）：默认当成开着，关着的情形在专门用例里改
const features = vi.hoisted(() => ({ hget: vi.fn(async (): Promise<string | null> => "true") }));
vi.mock("../common/redis", () => ({ redis: () => ({ hget: features.hget }) }));

import { ErrorCode } from "@starlive/shared";
import { resolveAdmin } from "../common/admin";
import { BizException } from "../common/errors";
import { AdminVodController, VodController } from "./vod.controller";
import { createVodSource, deleteVodSource, listHotVodCards, listVodCards, updateVodSource } from "./vod-store";

/** 上传视频模块的桩：只关心 play 时签发的地址（站点地址由控制器按这次请求访问的主机给） */
const uploads = {
  signPlayUrl: vi.fn(async (vodId: string, userId: string, base?: string) => `${base ?? "https://site"}/api/vod-media/${vodId}/tok.${userId}.sig/video`),
};
function makeCtrl(): VodController {
  return new VodController(new (class { isVipActive = vip.isVipActive })() as never, uploads as never);
}

/** 已登录的请求；带 host 时表示用户是通过这个主机（备用域名 / IP，可带端口）进来的 */
const reqOf = (host?: string) => ({ user: { sub: "u1" }, headers: host ? { host } : {} }) as never;
const BACKUP = "backup.example.com:18443";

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
  features.hget.mockReset();
  features.hget.mockResolvedValue("true");
  // clearAllMocks 不会还原实现：把「管理员豁免」用例里改过的 resolveAdmin 恢复成普通用户，用例之间不串
  vi.mocked(resolveAdmin).mockResolvedValue({ isSuperAdmin: false, permissions: [] });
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

  it("后台上传视频的站内封面（/api/vod-cover/…）在卡片里补成完整地址（App 的图片组件只认完整地址）", async () => {
    mockRows([{ ...SEED[0]!, cover: "/api/vod-cover/vu_11111111111111111111" }]);
    const cards = await listVodCards();
    expect(cards[0]!.cover).toBe("https://site/api/vod-cover/vu_11111111111111111111");
  });

  it("调用方给了站点地址（这次请求访问的主机）：封面按它拼；直链的绝对地址封面不动", async () => {
    // 种子按 sort 升序：vod_a(10) → vod_b(20) → vod_c(30)
    mockRows([
      { ...SEED[1]!, cover: "/api/vod-cover/vu_11111111111111111111" },
      { ...SEED[2]!, cover: "https://cdn.example.com/b.jpg" },
    ]);
    const local = `https://${BACKUP}/api/vod-cover/vu_11111111111111111111`;
    const cards = await listVodCards(`https://${BACKUP}/`);
    expect(cards.map((c) => c.cover)).toEqual([local, "https://cdn.example.com/b.jpg"]);
    const hot = await listHotVodCards(100, `https://${BACKUP}`);
    expect(hot.map((c) => c.cover)).toEqual([local, "https://cdn.example.com/b.jpg"]);
    // 不给站点地址：用配置的站点地址
    expect((await listVodCards()).map((c) => c.cover)).toEqual(["https://site/api/vod-cover/vu_11111111111111111111", "https://cdn.example.com/b.jpg"]);
  });

  it("createVodSource 生成 id 并写入", async () => {
    db.q1.mockResolvedValue({ id: "vod_test1", name: "X", url: "https://a/x.m3u8", cover: null, category: "电视剧", sort: 0, created_at: 1 });
    const row = await createVodSource({ name: "X", url: "https://a/x.m3u8" });
    expect(row.id).toBe("vod_test1");
    expect(db.exec).toHaveBeenCalled();
    const args = db.exec.mock.calls[0][1] as unknown[];
    // 缺省分类=电视剧、sort=0；手动添加的不记来源订阅（sub_id 为空）
    expect(args).toEqual(["vod_test1", "X", "https://a/x.m3u8", null, "电视剧", 0, expect.any(Number), null]);
  });

  it("createVodSource 由源目录同步带入时记下是哪条订阅（sub_id），删除订阅时据此级联", async () => {
    db.q1.mockResolvedValue({ id: "vod_test2", name: "Y", url: "https://a/y.mp4", cover: null, category: "电视剧", sort: 0, created_at: 1 });
    await createVodSource({ name: "Y", url: "https://a/y.mp4", subId: "sub_abc" });
    const args = db.exec.mock.calls[0][1] as unknown[];
    expect(args.at(-1)).toBe("sub_abc");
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
  it("list / hot 只回卡片投影（无 url）", async () => {
    mockRows(SEED);
    const ctrl = makeCtrl();
    const cards = (await ctrl.list(reqOf())) as ReturnType<typeof listVodCards> extends Promise<infer T> ? T : never;
    expect(cards[0]).not.toHaveProperty("url");
    const hot = (await ctrl.hot(reqOf())) as ReturnType<typeof listVodCards> extends Promise<infer T> ? T : never;
    expect(hot.map((c) => c.id)).toEqual(["vod_a", "vod_b", "vod_c"]);
  });

  it("用户走备用域名进来（请求的 Host 是备用域名）：list / hot 里的封面按备用域名拼，协议沿用站点地址", async () => {
    mockRows([{ ...SEED[0]!, cover: "/api/vod-cover/vu_11111111111111111111" }]);
    const ctrl = makeCtrl();
    const cards = (await ctrl.list(reqOf(BACKUP))) as { cover: string | null }[];
    expect(cards[0]!.cover).toBe(`https://${BACKUP}/api/vod-cover/vu_11111111111111111111`);
    const hot = (await ctrl.hot(reqOf(BACKUP))) as { cover: string | null }[];
    expect(hot[0]!.cover).toBe(`https://${BACKUP}/api/vod-cover/vu_11111111111111111111`);
  });

  it("会员：play 返回 playUrl", async () => {
    vip.isVipActive.mockResolvedValue(true);
    db.q1.mockResolvedValue({ id: "vod_a", name: "A 片", url: "https://a/a.m3u8", cover: null, category: "电视剧", sort: 10, created_at: 1 });
    const ctrl = makeCtrl();
    const r = (await ctrl.play(reqOf(), "vod_a")) as { playUrl: string };
    expect(r.playUrl).toBe("https://a/a.m3u8");
  });

  it("非会员：play 403「开通会员后可观看」，且不查询源地址", async () => {
    vip.isVipActive.mockResolvedValue(false);
    const ctrl = makeCtrl();
    await expect(ctrl.play({ user: { sub: "u2" }, headers: {} } as never, "vod_a")).rejects.toMatchObject({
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
    const ctrl = makeCtrl();
    const r = (await ctrl.play({ user: { sub: "admin1" }, headers: {} } as never, "vod_a")) as { playUrl: string };
    expect(r.playUrl).toBe("https://a/a.m3u8");
  });

  it("会员但影片不存在：NOT_FOUND", async () => {
    vip.isVipActive.mockResolvedValue(true);
    db.q1.mockResolvedValue(null);
    await expect(makeCtrl().play(reqOf(), "vod_x")).rejects.toMatchObject({ code: ErrorCode.NOT_FOUND });
  });

  it("后台上传的视频：play 返回带令牌的本站地址（不暴露 local:// 占位），并计数", async () => {
    vip.isVipActive.mockResolvedValue(true);
    db.q1.mockResolvedValue({
      id: "vod_u",
      name: "U",
      url: "local://vu_11111111111111111111",
      cover: "/api/vod-cover/vu_11111111111111111111",
      category: "电影",
      sort: 0,
      created_at: 1,
    });
    const r = (await makeCtrl().play(reqOf(), "vod_u")) as { playUrl: string };
    expect(r.playUrl).toBe("https://site/api/vod-media/vod_u/tok.u1.sig/video");
    expect(r.playUrl).not.toContain("local://");
    expect(uploads.signPlayUrl).toHaveBeenCalledWith("vod_u", "u1", "https://site");
    expect(db.exec).toHaveBeenCalledWith(expect.stringContaining("play_count"), ["vod_u"]);
  });

  it("用户走备用域名进来：play 签出的播放地址也是备用域名（否则他那里打不开）", async () => {
    vip.isVipActive.mockResolvedValue(true);
    db.q1.mockResolvedValue({ id: "vod_u", name: "U", url: "local://vu_11111111111111111111", cover: null, category: "电影", sort: 0, created_at: 1 });
    const r = (await makeCtrl().play(reqOf(BACKUP), "vod_u")) as { playUrl: string };
    expect(uploads.signPlayUrl).toHaveBeenCalledWith("vod_u", "u1", `https://${BACKUP}`);
    expect(r.playUrl).toBe(`https://${BACKUP}/api/vod-media/vod_u/tok.u1.sig/video`);
  });

  it("后台上传的视频还在处理中：签不出地址就报原因，且不计数", async () => {
    vip.isVipActive.mockResolvedValue(true);
    uploads.signPlayUrl.mockRejectedValueOnce(new BizException(ErrorCode.CONFLICT, "这个视频还在处理中，请稍后再看"));
    db.q1.mockResolvedValue({ id: "vod_u", name: "U", url: "local://vu_11111111111111111111", cover: null, category: "电影", sort: 0, created_at: 1 });
    await expect(makeCtrl().play(reqOf(), "vod_u")).rejects.toMatchObject({
      code: ErrorCode.CONFLICT,
      message: "这个视频还在处理中，请稍后再看",
    });
    expect(db.exec).not.toHaveBeenCalled();
  });

  it("非会员点后台上传的视频：同样先被会员校验拦住（不会签地址）", async () => {
    vip.isVipActive.mockResolvedValue(false);
    await expect(makeCtrl().play({ user: { sub: "u2" }, headers: {} } as never, "vod_u")).rejects.toMatchObject({ status: 403 });
    expect(uploads.signPlayUrl).not.toHaveBeenCalled();
  });
});

describe("影视库开关（后台功能开关，默认关）", () => {
  it("关着时：list / hot / tags / play 对普通用户一律 403「影视库暂未开放」", async () => {
    features.hget.mockResolvedValue(null); // 没开过 = 默认关
    const ctrl = makeCtrl();
    for (const call of [() => ctrl.list(reqOf()), () => ctrl.hot(reqOf()), () => ctrl.tags(), () => ctrl.play(reqOf(), "vod_a")]) {
      await expect(call()).rejects.toMatchObject({ status: 403, message: "影视库暂未开放" });
    }
    // 被开关拦住了，不去查片源
    expect(db.q1).not.toHaveBeenCalled();
  });

  it("存成 false 也是关；存成 true 才开放", async () => {
    features.hget.mockResolvedValue("false");
    await expect(makeCtrl().list(reqOf())).rejects.toMatchObject({ status: 403 });
    features.hget.mockResolvedValue("true");
    mockRows(SEED);
    expect(await makeCtrl().list(reqOf())).toHaveLength(3);
  });

  it("关着时管理员仍能播放（后台上传完先用会员身份之外的方式自测）", async () => {
    features.hget.mockResolvedValue("false");
    vi.mocked(resolveAdmin).mockResolvedValue({ isSuperAdmin: true, permissions: [] });
    vip.isVipActive.mockResolvedValue(false);
    db.q1.mockResolvedValue({ id: "vod_a", name: "A 片", url: "https://a/a.m3u8", cover: null, category: "电视剧", sort: 10, created_at: 1 });
    const r = (await makeCtrl().play({ user: { sub: "admin1" }, headers: {} } as never, "vod_a")) as { playUrl: string };
    expect(r.playUrl).toBe("https://a/a.m3u8");
  });

  it("开着时非会员 play 仍然要先开会员（开关不绕过会员校验）", async () => {
    vip.isVipActive.mockResolvedValue(false);
    await expect(makeCtrl().play({ user: { sub: "u2" }, headers: {} } as never, "vod_a")).rejects.toMatchObject({
      status: 403,
      message: "开通会员后可观看",
    });
  });
});

describe("AdminVodController 管理端 CRUD", () => {
  const adminReq = { user: { sub: "admin1" }, headers: {} } as never;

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

  it("管理列表不含后台上传的视频（由「视频库」管理）", async () => {
    mockRows(SEED);
    const ctrl = new AdminVodController();
    await ctrl.list();
    expect(db.q).toHaveBeenCalledWith(expect.stringContaining("url NOT LIKE 'local://%'"));
  });

  it("后台上传的视频不能走直链的编辑 / 删除接口（否则会把它的播放地址覆盖掉）", async () => {
    db.q1.mockResolvedValue({ id: "vod_u", name: "U", url: "local://vu_11111111111111111111", cover: null, category: "电影", sort: 0, created_at: 1 });
    const ctrl = new AdminVodController();
    await expect(ctrl.update(adminReq, { id: "vod_u", name: "X" })).rejects.toMatchObject({
      message: expect.stringContaining("视频库"),
    });
    await expect(ctrl.remove(adminReq, { id: "vod_u" })).rejects.toMatchObject({
      message: expect.stringContaining("视频库"),
    });
    expect(db.exec).not.toHaveBeenCalled();
  });
});
