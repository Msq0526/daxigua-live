import { beforeEach, describe, expect, it, vi } from "vitest";

/**
 * 收款码上传/切换/删除/健康监测（qr.service）。
 * multer 不进入单测：FileInterceptor 在 HTTP 层，spec 直接传内存 file 对象（等价 multer 产物）。
 * fs / mysql / audit / config-store 全部 mock，不落真实磁盘与数据库。
 */
const files = vi.hoisted(() => new Map<string, Buffer>());

vi.mock("fs", () => ({
  default: {},
  mkdirSync: vi.fn(),
  existsSync: vi.fn(() => true),
  statSync: (p: unknown) => {
    const base = String(p).split(/[\\/]/).pop()!;
    if (!files.has(base)) {
      throw Object.assign(new Error("ENOENT"), { code: "ENOENT" });
    }
    return { size: files.get(base)!.length };
  },
  writeFileSync: (p: unknown, data: unknown) => {
    files.set(String(p).split(/[\\/]/).pop()!, Buffer.from(data as Buffer));
  },
  unlinkSync: (p: unknown) => {
    const base = String(p).split(/[\\/]/).pop()!;
    if (!files.delete(base)) throw Object.assign(new Error("ENOENT"), { code: "ENOENT" });
  },
}));

const db = vi.hoisted(() => ({
  q: vi.fn(async () => [] as unknown[]),
  q1: vi.fn(async () => null as unknown),
  exec: vi.fn(async () => ({ affectedRows: 1 })),
}));
vi.mock("../common/mysql", () => db);

vi.mock("../common/audit", () => ({
  writeAdminAuditLog: vi.fn(async () => {}),
  genId: () => "qr1111111qrtag0001",
}));

const store = vi.hoisted(() => ({
  values: { manual_qr_alipay: "", manual_qr_wechat: "" } as Record<string, string>,
}));
vi.mock("../common/config-store", () => ({
  getBizConfig: vi.fn(async () => ({ ...store.values })),
  setBizConfig: vi.fn(async (patch: Record<string, string>) => {
    Object.assign(store.values, patch);
  }),
}));

import { QrService } from "./qr.service";

/** 最小合法 PNG：8 字节魔数 + payload */
const PNG = Buffer.concat([
  Buffer.from("89504e470d0a1a0a", "hex"),
  Buffer.alloc(16, 0x00),
]);

const pngFile = (size = PNG.length) => ({
  mimetype: "image/png",
  size,
  buffer: size === PNG.length ? PNG : Buffer.alloc(size, 0x89),
});

const svc = new QrService();

/** statSync size 用 buffer.length，与请求 size 一致化 */
function asFile(buf: Buffer) {
  return { mimetype: "image/png", size: buf.length, buffer: buf };
}

describe("QrService.upload", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    files.clear();
    db.q.mockResolvedValue([]);
    db.q1.mockResolvedValue(null);
    store.values = { manual_qr_alipay: "", manual_qr_wechat: "" };
  });

  it("拒绝不支持的 MIME 类型", async () => {
    await expect(
      svc.upload("alipay", { mimetype: "text/plain", size: 10, buffer: Buffer.from("hi") }, "admin1"),
    ).rejects.toThrow("仅支持 png/jpeg/webp");
  });

  it("拒绝魔数与 MIME 不符（改扩展名伪装）", async () => {
    const fake = Buffer.from("GIF89a-not-a-png-padding");
    await expect(
      svc.upload("alipay", { mimetype: "image/png", size: fake.length, buffer: fake }, "admin1"),
    ).rejects.toThrow("图片内容与类型不符");
  });

  it("拒绝超过 2MB 的文件", async () => {
    await expect(
      svc.upload("alipay", { mimetype: "image/png", size: 3 * 1024 * 1024, buffer: Buffer.alloc(8) }, "a"),
    ).rejects.toThrow("2MB");
  });

  it("合法 PNG：落文件、入库 active=1、旧图置 0、同步 system_config", async () => {
    db.q1.mockResolvedValue({ id: "qr1", channel: "alipay", file_path: "pay_alipay_t.png", active: 1 });
    const row = await svc.upload("alipay", asFile(PNG), "admin1");
    expect(row.id).toBe("qr1");
    // 写入的文件名 pay_alipay_*
    const written = [...files.keys()];
    expect(written).toHaveLength(1);
    expect(written[0]).toMatch(/^pay_alipay_\d+_ag0001\.png$/);
    // 旧 active 置 0
    expect(db.exec).toHaveBeenCalledWith(
      "UPDATE payment_qr_images SET active = 0 WHERE channel = ? AND id <> ?",
      ["alipay", "qr1111111qrtag0001"],
    );
    // system_config 同步为静态 URL（Recharge 页零改动自动跟随）
    expect(store.values.manual_qr_alipay).toBe(`/uploads-qr/${written[0]}`);
  });
});

describe("QrService.activate", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    files.clear();
    db.q.mockResolvedValue([]);
    db.q1.mockResolvedValue(null);
    store.values = { manual_qr_alipay: "", manual_qr_wechat: "" };
  });

  it("不存在的 id 抛 NotFound", async () => {
    await expect(svc.activate("nope", "admin1")).rejects.toThrow("图片不存在");
  });

  it("目标文件缺失时拒绝激活", async () => {
    db.q1.mockResolvedValueOnce({ id: "a2", channel: "alipay", file_path: "gone.png", active: 0 });
    await expect(svc.activate("a2", "admin1")).rejects.toThrow("该图片文件异常");
  });

  it("切换成功：同频道旧 active 置 0、新图置 1、system_config 跟随", async () => {
    files.set("new.png", PNG);
    db.q1.mockResolvedValueOnce({ id: "a2", channel: "alipay", file_path: "new.png", active: 0 });
    await svc.activate("a2", "admin1");
    expect(db.exec).toHaveBeenCalledWith("UPDATE payment_qr_images SET active = 0 WHERE channel = ?", [
      "alipay",
    ]);
    expect(db.exec).toHaveBeenCalledWith("UPDATE payment_qr_images SET active = 1 WHERE id = ?", ["a2"]);
    expect(store.values.manual_qr_alipay).toBe("/uploads-qr/new.png");
  });
});

describe("QrService.remove", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    files.clear();
    db.q.mockResolvedValue([]);
    db.q1.mockResolvedValue(null);
  });

  it("active 图拒绝删除", async () => {
    db.q1.mockResolvedValueOnce({ id: "a1", channel: "alipay", file_path: "cur.png", active: 1 });  // lookup
    await expect(svc.remove("a1", "admin1")).rejects.toThrow("不能删除");
    expect(files.size).toBe(0);
  });

  it("非 active 图：删文件 + 删行", async () => {
    files.set("cur.png", PNG);
    files.set("old.png", PNG);
    db.q1.mockResolvedValueOnce({ id: "a0", channel: "wechat", file_path: "old.png", active: 0 });
    await svc.remove("a0", "admin1");
    expect(files.has("old.png")).toBe(false);
    expect(db.exec).toHaveBeenCalledWith("DELETE FROM payment_qr_images WHERE id = ?", ["a0"]);
  });
});

describe("QrService.healthCheck", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    files.clear();
    db.q.mockResolvedValue([]);
    db.q1.mockResolvedValue(null);
    store.values = { manual_qr_alipay: "", manual_qr_wechat: "" };
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => ({ ok: true, status: 200, headers: { get: () => "image/png" } })),
    );
  });

  it("active 图健康 + URL 可达 + config 一致 → healthy / none", async () => {
    files.set("cur.png", PNG);
    db.q1.mockResolvedValueOnce({ id: "a1", channel: "alipay", file_path: "cur.png", active: 1 });
    store.values.manual_qr_alipay = "/uploads-qr/cur.png";
    const r = await svc.healthCheck("alipay", "http://127.0.0.1:3000");
    expect(r).toMatchObject({ channel: "alipay", healthy: true, action: "none" });
    expect(vi.mocked(globalThis.fetch).mock.calls[0]?.[0]).toContain("/api/qr/current?channel=alipay");
  });

  it("active 文件损坏且有健康历史图 → 自动 failover 到最近一张", async () => {
    files.set("good.png", PNG); // 历史健康图；active 指向缺失的 broken.png
    db.q1
      .mockResolvedValueOnce({ id: "a1", channel: "alipay", file_path: "broken.png", active: 1 })
      .mockResolvedValueOnce({ id: "a2", channel: "alipay", file_path: "good.png", active: 0 })
      .mockResolvedValueOnce({ id: "a2", channel: "alipay", file_path: "good.png", active: 0 });
    db.q.mockResolvedValue([
      { id: "a1", channel: "alipay", file_path: "broken.png", active: 1, created_at: 2 },
      { id: "a2", channel: "alipay", file_path: "good.png", active: 0, created_at: 1 },
    ]);
    const r = await svc.healthCheck("alipay", "http://127.0.0.1:3000");
    expect(r.healthy).toBe(false);
    expect(r.action).toBe("failover:a2");
    expect(db.exec).toHaveBeenCalledWith("UPDATE payment_qr_images SET active = 1 WHERE id = ?", ["a2"]);
    expect(store.values.manual_qr_alipay).toBe("/uploads-qr/good.png");
  });

  it("没有任何图 → 仅告警不动作", async () => {
    const r = await svc.healthCheck("wechat", "");
    expect(r).toMatchObject({ channel: "wechat", healthy: false, action: "alert_only" });
  });

  it("/qr/current 返回非图片 → 不健康", async () => {
    files.set("cur.png", PNG);
    db.q1.mockResolvedValueOnce({ id: "a1", channel: "alipay", file_path: "cur.png", active: 1 });
    store.values.manual_qr_alipay = "/uploads-qr/cur.png";
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => ({ ok: false, status: 404, headers: { get: () => "text/html" } })),
    );
    const r = await svc.healthCheck("alipay", "http://127.0.0.1:3000");
    expect(r.healthy).toBe(false);
    expect(r.detail).toContain("404");
  });
});
