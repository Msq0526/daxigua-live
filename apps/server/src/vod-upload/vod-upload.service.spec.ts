import { createHash } from "node:crypto";
import fs from "fs";
import os from "os";
import path from "path";
import { Readable } from "stream";
import { ErrorCode } from "@starlive/shared";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/**
 * 后台上传视频的服务层（vod-upload.service.ts）单测：磁盘用真实临时目录，数据库 / 标签 / 影视库 / 后台处理全部 mock。
 * 覆盖：开始上传的校验与续传、分片写盘与完整性、状态、完成、放弃、列表、编辑、删除、重试、
 * 播放地址签发与令牌校验、媒体文件路径限制。
 */
const tmp = vi.hoisted(() => ({ dir: "" }));
vi.mock("../config/config", async (importOriginal) => {
  const fsp = await import("node:fs");
  const osMod = await import("node:os");
  const p = await import("node:path");
  tmp.dir = fsp.mkdtempSync(p.join(osMod.tmpdir(), "vod-upload-ut-"));
  const actual = await importOriginal<typeof import("../config/config")>();
  return { ...actual, config: { ...actual.config, vodDir: tmp.dir } };
});

/** 内存版 vod_uploads / vod_sources：按 SQL 关键片段路由 */
const db = vi.hoisted(() => {
  const rows = new Map<string, Record<string, unknown>>();
  const vods = new Map<string, Record<string, unknown>>();
  let seq = 0;
  const q1 = vi.fn(async (sql: string, params: unknown[] = []): Promise<unknown> => {
    const s = sql.replace(/\s+/g, " ");
    if (s.includes("COUNT(*) AS n FROM vod_uploads WHERE status = 'uploading' AND uploaded_by = ?")) {
      let n = 0;
      for (const r of rows.values()) if (r.status === "uploading" && r.uploaded_by === params[0]) n += 1;
      return { n };
    }
    if (s.includes("COUNT(*) AS n FROM vod_uploads vu")) {
      const status = s.includes("vu.status = ?") ? params[0] : null;
      let n = 0;
      for (const r of rows.values()) if (status === null || r.status === status) n += 1;
      return { n };
    }
    if (s.includes("WHERE status = 'uploading' AND uploaded_by = ? AND sha256 = ?")) {
      for (const r of [...rows.values()].reverse()) {
        if (r.status === "uploading" && r.uploaded_by === params[0] && r.sha256 === params[1]) {
          return { id: r.id, chunk_size: r.chunk_size };
        }
      }
      return null;
    }
    if (s.includes("WHERE status = 'uploading' AND uploaded_by = ? AND file_name = ? AND size = ? AND sha256 IS NULL")) {
      for (const r of [...rows.values()].reverse()) {
        if (
          r.status === "uploading" &&
          r.uploaded_by === params[0] &&
          r.file_name === params[1] &&
          Number(r.size) === Number(params[2]) &&
          r.sha256 == null
        ) {
          return { id: r.id, chunk_size: r.chunk_size };
        }
      }
      return null;
    }
    if (s.includes("WHERE sha256 = ? AND status IN ('uploading', 'merging', 'processing', 'ready')")) {
      for (const r of rows.values()) {
        if (r.sha256 === params[0] && ["uploading", "merging", "processing", "ready"].includes(String(r.status))) {
          return { id: r.id, status: r.status };
        }
      }
      return null;
    }
    if (s.includes("FROM vod_uploads WHERE vod_id = ?")) {
      for (const r of rows.values()) if (r.vod_id === params[0]) return r;
      return null;
    }
    if (s.includes("FROM vod_uploads WHERE id = ?")) return rows.get(String(params[0])) ?? null;
    if (s.includes("FROM vod_uploads vu LEFT JOIN vod_sources")) {
      const status = s.includes("vu.status = ?") ? params[0] : null;
      const only = s.includes("WHERE vu.id = ?") ? String(params[params.length - 1]) : null;
      return [...rows.values()]
        .filter((r) => (status === null || r.status === status) && (!only || r.id === only))
        .map((r) => {
          const v = r.vod_id ? vods.get(String(r.vod_id)) : undefined;
          return { ...r, vod_name: v?.name ?? null, vod_category: v?.category ?? null, vod_sort: v?.sort ?? null, cover: v?.cover ?? null, play_count: v?.play_count ?? null };
        });
    }
    return null;
  });
  const q = vi.fn(async (sql: string, params: unknown[] = []): Promise<unknown[]> => {
    const one = await q1(sql, params);
    return Array.isArray(one) ? one : one ? [one] : [];
  });
  const exec = vi.fn(async (sql: string, params: unknown[] = []): Promise<{ affectedRows: number }> => {
    const s = sql.replace(/\s+/g, " ");
    if (s.includes("INSERT INTO vod_uploads")) {
      // 与服务里的 INSERT 一一对应（sort 是字面量 0、status 是字面量 'uploading'，不在参数里）
      const [id, file_name, title, category, tag_ids, ext, mime, size, chunk_size, sha256, uploaded_by, created_at, updated_at] = params;
      rows.set(String(id), {
        id,
        file_name,
        title,
        category,
        sort: 0,
        tag_ids,
        ext,
        mime,
        size,
        chunk_size,
        sha256,
        status: "uploading",
        error: null,
        file_path: null,
        file_size: null,
        duration_ms: null,
        width: null,
        height: null,
        vcodec: null,
        acodec: null,
        transcoded: 0,
        vod_id: null,
        uploaded_by,
        created_at,
        updated_at,
      });
      return { affectedRows: 1 };
    }
    const update = /^UPDATE vod_uploads SET (.+) WHERE id = \?$/.exec(s);
    if (update) {
      const row = rows.get(String(params[params.length - 1]));
      if (!row) return { affectedRows: 0 };
      const keys = [...update[1]!.matchAll(/(\w+) = \?/g)].map((m) => m[1]!);
      keys.forEach((k, i) => (row[k] = params[i]));
      return { affectedRows: 1 };
    }
    if (s.includes("DELETE FROM vod_uploads WHERE id = ?")) {
      return { affectedRows: rows.delete(String(params[0])) ? 1 : 0 };
    }
    throw new Error(`未预期的 SQL：${s}`);
  });
  return { rows, vods, q, q1, exec, nextId: () => `vu_${Date.now().toString(36)}${String(++seq).padStart(8, "0")}` };
});

vi.mock("../common/mysql", () => ({ q: db.q, q1: db.q1, exec: db.exec }));
vi.mock("../common/audit", () => ({ genId: () => db.nextId(), writeAdminAuditLog: vi.fn(async () => undefined) }));
const biz = vi.hoisted(() => ({ cfg: { vod_upload_max_mb: "5120", vod_upload_transcode: "auto" } }));
vi.mock("../common/config-store", () => ({
  getBizConfig: async () => ({ ...biz.cfg }),
  parseBackupDomains: () => [],
}));
vi.mock("../common/runtime-config", () => ({ getAppBaseUrl: async () => "https://live.example.com/" }));
vi.mock("../tags/tag-store", () => ({
  listContentTagsBatch: async (_type: string, ids: string[]) => new Map(ids.map((id) => [id, ["tag_a"]])),
  setContentTags: vi.fn(async () => undefined),
}));
vi.mock("../vod/vod-store", () => ({
  updateVodSource: vi.fn(async (id: string, patch: Record<string, unknown>) => ({ id, ...patch })),
  deleteVodSource: vi.fn(async () => true),
  createVodSource: vi.fn(async () => ({ id: "vod_x" })),
  getVodSource: vi.fn(async () => null),
}));

import * as F from "./vod-upload-files";
import { VodUploadService } from "./vod-upload.service";
import { CHUNK_SIZE } from "./vod-upload.util";

const processor = { enqueue: vi.fn(), cancel: vi.fn(), progressOf: vi.fn(() => null) };
const svc = new VodUploadService(processor as never);
const ADMIN = "admin_ut";
/** 模拟一片的请求体 */
const bodyOf = (bytes: number): Readable => Readable.from([Buffer.alloc(bytes, 7)]);
const KB = 1024;
const H = (label: string): string => createHash("sha256").update(label).digest("hex");
const defaultHash = (fileName: string, size: number): string => H(`${fileName}:${size}`);

async function startUpload(size: number, fileName = "测试影片.mp4", sha256 = defaultHash(fileName, size)): Promise<string> {
  return (await svc.init({ fileName, size, sha256 }, ADMIN)).id;
}

beforeEach(() => {
  vi.clearAllMocks();
  db.rows.clear();
  db.vods.clear();
  biz.cfg = { vod_upload_max_mb: "5120", vod_upload_transcode: "auto" };
  fs.rmSync(path.join(tmp.dir, "tmp"), { recursive: true, force: true });
  fs.rmSync(path.join(tmp.dir, "files"), { recursive: true, force: true });
});

afterEach(() => {
  fs.rmSync(tmp.dir, { recursive: true, force: true });
  // 下一条用例换一个新的空目录（mock 里的 vodDir 指向 tmp.dir，直接复用并清空）
  fs.mkdirSync(tmp.dir, { recursive: true });
});

describe("开始上传", () => {
  it("合法输入：建会话，返回 vu_ 开头的 id、8MB 分片大小、空的已收到的分片；分片目录已建好", async () => {
    const sha = H("m1");
    const r = await svc.init({ fileName: "我的影片.MKV", size: 3 * KB, sha256: sha }, ADMIN);
    expect(r.id).toMatch(F.UPLOAD_ID_RE);
    expect(r.chunkSize).toBe(CHUNK_SIZE);
    expect(r.received).toEqual([]);
    expect(r.resumed).toBe(false);
    expect(fs.existsSync(path.join(tmp.dir, "tmp", r.id))).toBe(true);
    const row = db.rows.get(r.id)!;
    expect(row).toMatchObject({
      file_name: "我的影片.MKV",
      title: "我的影片",
      category: "电影",
      ext: "mkv",
      size: 3 * KB,
      sha256: sha,
      status: "uploading",
      uploaded_by: ADMIN,
    });
  });

  it("标题 / 分类 / 标签：可指定；标题默认取文件名；非法的标签 id 被丢掉", async () => {
    const r = await svc.init(
      { fileName: "a.mp4", size: KB, sha256: H("a"), title: " 自定义标题 ", category: "综艺", tagIds: ["tag_1", "tag_1", "bad id!", "", "tag_2"] },
      ADMIN,
    );
    expect(db.rows.get(r.id)).toMatchObject({ title: "自定义标题", category: "综艺", tag_ids: "tag_1,tag_2" });
    const r2 = await svc.init({ fileName: "b.mp4", size: KB, sha256: H("b") }, ADMIN);
    expect(db.rows.get(r2.id)).toMatchObject({ title: "b", category: "电影", tag_ids: "" });
  });

  it("拒绝：不支持的扩展名、大小为 0 / 非整数、超过后台上限", async () => {
    const sha = H("reject");
    await expect(svc.init({ fileName: "x.exe", size: KB, sha256: sha }, ADMIN)).rejects.toMatchObject({ message: expect.stringContaining("不支持的格式") });
    await expect(svc.init({ fileName: "noext", size: KB, sha256: sha }, ADMIN)).rejects.toMatchObject({ message: expect.stringContaining("不支持的格式") });
    await expect(svc.init({ fileName: "a.mp4", size: 0, sha256: sha }, ADMIN)).rejects.toMatchObject({ message: "文件大小无效" });
    await expect(svc.init({ fileName: "a.mp4", size: 1.5, sha256: sha }, ADMIN)).rejects.toMatchObject({ message: "文件大小无效" });
    biz.cfg.vod_upload_max_mb = "1";
    await expect(svc.init({ fileName: "a.mp4", size: 2 * KB * KB, sha256: sha }, ADMIN)).rejects.toMatchObject({
      message: expect.stringContaining("单个视频不能超过"),
    });
    expect(db.rows.size).toBe(0);
  });

  it("缺少或非法的 sha256：拒绝（旧页面的 JS 必须刷新才能上传）", async () => {
    await expect(svc.init({ fileName: "a.mp4", size: KB }, ADMIN)).rejects.toMatchObject({
      code: ErrorCode.INVALID_AMOUNT,
      message: expect.stringContaining("校验值"),
    });
    await expect(svc.init({ fileName: "a.mp4", size: KB, sha256: "abc" }, ADMIN)).rejects.toMatchObject({
      message: expect.stringContaining("校验值"),
    });
    expect(db.rows.size).toBe(0);
  });

  it("按 sha256 查重：同内容已经在传 / 处理 / 已入库 → 拒绝并提示已经上传过；允许大小写混写的哈希", async () => {
    const sha = H("dup-content");
    const first = await svc.init({ fileName: "x.mp4", size: KB, sha256: sha.toUpperCase() }, ADMIN);
    expect(db.rows.get(first.id)).toMatchObject({ sha256: sha }); // 统一存小写

    // 同一个管理员同一个内容：续传已有会话（不算重复上传）
    const resume = await svc.init({ fileName: "改了个名字.mp4", size: KB, sha256: sha }, ADMIN);
    expect(resume).toMatchObject({ id: first.id, resumed: true });

    // 别的管理员传同一内容：拒绝
    await expect(svc.init({ fileName: "x.mp4", size: KB, sha256: sha }, "admin_other")).rejects.toMatchObject({
      code: ErrorCode.CONFLICT,
      status: 409,
      message: expect.stringContaining("已经上传过"),
    });
    // 同名同大小但内容不同（不同哈希）：允许
    const otherContent = await svc.init({ fileName: "x.mp4", size: KB, sha256: H("other-content") }, ADMIN);
    expect(otherContent.id).not.toBe(first.id);
    expect(otherContent.resumed).toBe(false);

    // 处理中 / 已入库后再传同样内容：同样拒绝，文案说明已上传过
    Object.assign(db.rows.get(first.id)!, { status: "processing" });
    await expect(svc.init({ fileName: "y.mp4", size: KB, sha256: sha }, ADMIN)).rejects.toMatchObject({
      code: ErrorCode.CONFLICT,
      message: expect.stringContaining("已经上传过"),
    });
    Object.assign(db.rows.get(first.id)!, { status: "ready" });
    await expect(svc.init({ fileName: "y.mp4", size: KB, sha256: sha }, ADMIN)).rejects.toMatchObject({
      code: ErrorCode.CONFLICT,
      message: "该视频已经上传过，无需重复上传",
    });
  });

  it("失败记录不挡重传：同一个文件（同哈希）可以重新上传", async () => {
    const sha = H("retry-content");
    const first = await svc.init({ fileName: "x.mp4", size: KB, sha256: sha }, ADMIN);
    Object.assign(db.rows.get(first.id)!, { status: "failed" });
    const again = await svc.init({ fileName: "x.mp4", size: KB, sha256: sha }, ADMIN);
    expect(again.id).not.toBe(first.id);
    expect(again.resumed).toBe(false);
  });

  it("升级前建的会话（sha256 为空）还停在上传中：同名同大小可以续传并补上哈希", async () => {
    const sha = H("legacy-content");
    const first = await svc.init({ fileName: "legacy.mp4", size: KB, sha256: H("legacy-old") }, ADMIN);
    Object.assign(db.rows.get(first.id)!, { sha256: null });
    const again = await svc.init({ fileName: "legacy.mp4", size: KB, sha256: sha }, ADMIN);
    expect(again).toMatchObject({ id: first.id, resumed: true });
    expect(db.rows.get(first.id)).toMatchObject({ sha256: sha });
  });

  it("后台把上限改了立即生效；上限填了非法值按 5GB 算", async () => {
    biz.cfg.vod_upload_max_mb = "abc";
    const s = await svc.settings();
    expect(s.maxBytes).toBe(5120 * 1024 * KB);
    expect(s.chunkSize).toBe(CHUNK_SIZE);
    expect(s.allowExts).toContain("mp4");
    expect(s.policy).toBe("auto");
  });

  it("续传：同一个管理员、同一个文件（同 sha256）、还在上传中的会话直接复用，并报告已收到的分片", async () => {
    const size = CHUNK_SIZE + 100;
    const sha = H("same-content");
    const first = await svc.init({ fileName: "same.mp4", size, sha256: sha }, ADMIN);
    await svc.chunk(first.id, 0, bodyOf(CHUNK_SIZE));
    const again = await svc.init({ fileName: "same.mp4", size, sha256: sha }, ADMIN);
    expect(again.id).toBe(first.id);
    expect(again.resumed).toBe(true);
    expect(again.received).toEqual([0]);
    // 别的管理员传同内容被查重拒绝；同管理员换内容（不同哈希）各算各的
    await expect(svc.init({ fileName: "same.mp4", size, sha256: sha }, "admin_other")).rejects.toMatchObject({ code: ErrorCode.CONFLICT });
    const different = await svc.init({ fileName: "same.mp4", size, sha256: H("different-content") }, ADMIN);
    expect(different.id).not.toBe(first.id);
    expect(different.resumed).toBe(false);
    const smaller = await svc.init({ fileName: "same.mp4", size: size - 1, sha256: H("smaller-content") }, ADMIN);
    expect(smaller.id).not.toBe(first.id);
  });

  it("同一个管理员同时最多 5 个未完成的上传", async () => {
    for (let i = 0; i < 5; i++) await svc.init({ fileName: `f${i}.mp4`, size: KB, sha256: H(`f${i}`) }, ADMIN);
    await expect(svc.init({ fileName: "f6.mp4", size: KB, sha256: H("f6") }, ADMIN)).rejects.toMatchObject({ message: expect.stringContaining("未完成的上传太多") });
    // 别的管理员不受影响
    await expect(svc.init({ fileName: "f6.mp4", size: KB, sha256: H("f6") }, "admin_other")).resolves.toMatchObject({ resumed: false });
  });
});

describe("分片", () => {
  it("写盘：一片写完才算数；状态里能看到进度", async () => {
    const size = CHUNK_SIZE + 500;
    const id = await startUpload(size);
    const r = await svc.chunk(id, 0, bodyOf(CHUNK_SIZE));
    expect(r).toMatchObject({ id, index: 0, bytes: CHUNK_SIZE });
    expect(fs.existsSync(F.partPath(id, 0))).toBe(true);
    expect(fs.readdirSync(F.partDir(id))).toEqual(["0.part"]); // 没有残留的 .tmp
    const st = await svc.status(id);
    expect(st).toMatchObject({ status: "uploading", received: [0], bytesReceived: CHUNK_SIZE, total: size, progress: Math.floor((CHUNK_SIZE / size) * 100) });
    // 最后一片可以不满
    const last = await svc.chunk(id, 1, bodyOf(500));
    expect(last.bytes).toBe(500);
    expect((await svc.status(id)).received).toEqual([0, 1]);
  });

  it("同一片重复发：直接算成功，不重复写", async () => {
    const id = await startUpload(300);
    await svc.chunk(id, 0, bodyOf(300));
    const before = fs.statSync(F.partPath(id, 0)).mtimeMs;
    const again = await svc.chunk(id, 0, bodyOf(300));
    expect(again.bytes).toBe(300);
    expect(fs.statSync(F.partPath(id, 0)).mtimeMs).toBe(before);
  });

  it("拒绝：序号越界、内容比应有的大、内容没传满（这一片不算数）", async () => {
    const id = await startUpload(300);
    await expect(svc.chunk(id, 1, bodyOf(10))).rejects.toMatchObject({ message: "分片序号越界" });
    await expect(svc.chunk(id, -1, bodyOf(10))).rejects.toMatchObject({ message: "分片序号越界" });
    await expect(svc.chunk(id, 0, bodyOf(301))).rejects.toMatchObject({ message: expect.stringContaining("刷新页面重试") });
    expect(fs.existsSync(F.partPath(id, 0))).toBe(false);
    await expect(svc.chunk(id, 0, bodyOf(299))).rejects.toMatchObject({ message: expect.stringContaining("没有传完") });
    expect(fs.existsSync(F.partPath(id, 0))).toBe(false);
    expect(fs.readdirSync(F.partDir(id))).toEqual([]); // .tmp 也清掉了
  });

  it("任务不存在 / 已不在上传中：不能再传", async () => {
    await expect(svc.chunk("vu_00000000000000000000", 0, bodyOf(10))).rejects.toMatchObject({ status: 404 });
    await expect(svc.chunk("../../etc", 0, bodyOf(10))).rejects.toMatchObject({ status: 404 });
    const id = await startUpload(300);
    await svc.chunk(id, 0, bodyOf(300));
    await svc.complete(id);
    await expect(svc.chunk(id, 0, bodyOf(300))).rejects.toMatchObject({ status: 404 });
  });
});

describe("完成 / 放弃", () => {
  it("分片传齐：状态变「合并中」并交给后台处理；重复调用是幂等的", async () => {
    const id = await startUpload(300);
    await svc.chunk(id, 0, bodyOf(300));
    expect(await svc.complete(id)).toEqual({ id, status: "merging" });
    expect(processor.enqueue).toHaveBeenCalledTimes(1);
    expect(processor.enqueue).toHaveBeenCalledWith(id);
    expect(db.rows.get(id)).toMatchObject({ status: "merging" });
    expect(await svc.complete(id)).toEqual({ id, status: "merging" });
    expect(processor.enqueue).toHaveBeenCalledTimes(1);
  });

  it("分片不齐：拒绝完成", async () => {
    const id = await startUpload(CHUNK_SIZE * 2);
    await svc.chunk(id, 0, bodyOf(CHUNK_SIZE));
    await expect(svc.complete(id)).rejects.toMatchObject({ message: expect.stringContaining("分片不齐全（1/2）") });
    expect(processor.enqueue).not.toHaveBeenCalled();
  });

  it("放弃：删掉分片和记录；已经在处理 / 完成的不能放弃（要用删除）", async () => {
    const id = await startUpload(300);
    await svc.chunk(id, 0, bodyOf(300));
    expect(await svc.abort(id)).toEqual({ ok: true });
    expect(fs.existsSync(F.partDir(id))).toBe(false);
    expect(db.rows.has(id)).toBe(false);
    await expect(svc.abort(id)).rejects.toMatchObject({ status: 404 });

    const id2 = await startUpload(300);
    await svc.chunk(id2, 0, bodyOf(300));
    await svc.complete(id2);
    await expect(svc.abort(id2)).rejects.toMatchObject({ code: 409 });
  });
});

describe("视频库：列表 / 编辑 / 删除 / 重试", () => {
  async function makeReady(): Promise<string> {
    const id = await startUpload(300);
    await svc.chunk(id, 0, bodyOf(300));
    await svc.complete(id);
    const out = F.outputPath(id, ".mp4");
    fs.mkdirSync(F.fileDir(id), { recursive: true });
    fs.writeFileSync(out, Buffer.alloc(300, 1));
    Object.assign(db.rows.get(id)!, { status: "ready", vod_id: "vod_1", file_path: path.relative(tmp.dir, out), file_size: 300, duration_ms: 61_000 });
    db.vods.set("vod_1", { name: "已入库的标题", category: "电影", sort: 3, cover: "/api/vod-cover/x", play_count: 7 });
    return id;
  }

  it("列表：带上进度、标签、入库后的标题与封面；支持按状态筛选", async () => {
    const uploading = await startUpload(CHUNK_SIZE + 100, "uploading.mp4");
    await svc.chunk(uploading, 0, bodyOf(CHUNK_SIZE));
    const ready = await makeReady();
    const r = await svc.list({});
    expect(r.total).toBe(2);
    const byId = new Map(r.items.map((i) => [i.id, i]));
    expect(byId.get(uploading)).toMatchObject({ status: "uploading", progress: 99, title: "uploading", tagIds: [], vodId: null, cover: null });
    expect(byId.get(ready)).toMatchObject({ status: "ready", title: "已入库的标题", category: "电影", sort: 3, tagIds: ["tag_a"], cover: "/api/vod-cover/x", playCount: 7, durationMs: 61_000, fileSize: 300 });
    expect((await svc.list({ status: "ready" })).items.map((i) => i.id)).not.toContain(uploading);
    await expect(svc.list({ status: "nope" })).rejects.toMatchObject({ code: 2002 });
  });

  it("编辑：没入库的改上传记录；已入库的以影视条目为准（标题 / 分类 / 排序 / 标签一起改）", async () => {
    const pending = await startUpload(300);
    const a = await svc.update(pending, { title: " 新标题 ", category: "综艺", sort: 2.9, tagIds: ["tag_9"] });
    expect(a).toMatchObject({ title: "新标题", category: "综艺", sort: 2, tagIds: ["tag_9"] });
    expect(db.rows.get(pending)).toMatchObject({ title: "新标题", category: "综艺", sort: 2, tag_ids: "tag_9" });

    const ready = await makeReady();
    await svc.update(ready, { title: "改入库后的", sort: 8, tagIds: ["tag_b"] });
    const { updateVodSource } = (await import("../vod/vod-store")) as unknown as { updateVodSource: ReturnType<typeof vi.fn> };
    expect(updateVodSource).toHaveBeenCalledWith("vod_1", { name: "改入库后的", sort: 8, tagIds: ["tag_b"] });
    expect(db.rows.get(ready)).toMatchObject({ title: "改入库后的", sort: 8, tag_ids: "tag_b" });

    await expect(svc.update(ready, { title: "   " })).rejects.toMatchObject({ message: "标题不能为空" });
  });

  it("删除：连分片 / 成品 / 封面一起删，影视条目和标签映射一并删除；正在处理的先取消", async () => {
    const ready = await makeReady();
    fs.mkdirSync(path.join(tmp.dir, "covers"), { recursive: true });
    fs.writeFileSync(F.coverPath(ready), "jpg");
    const pending = await startUpload(300, "pending.mp4");
    await svc.chunk(pending, 0, bodyOf(300));
    expect(await svc.remove([ready, pending, "vu_00000000000000000000", "bad id"])).toEqual({ removed: 2 });
    expect(processor.cancel).toHaveBeenCalledWith(ready);
    expect(fs.existsSync(F.fileDir(ready))).toBe(false);
    expect(fs.existsSync(F.coverPath(ready))).toBe(false);
    expect(fs.existsSync(F.partDir(pending))).toBe(false);
    expect(db.rows.size).toBe(0);
    const { deleteVodSource } = (await import("../vod/vod-store")) as unknown as { deleteVodSource: ReturnType<typeof vi.fn> };
    expect(deleteVodSource).toHaveBeenCalledWith("vod_1");
    await expect(svc.remove([])).rejects.toMatchObject({ message: "没有要删除的视频" });
  });

  it("重试：只有处理失败的可以；原片或成品还在才行", async () => {
    const id = await startUpload(300);
    await expect(svc.reprocess(id)).rejects.toMatchObject({ code: 409 });
    Object.assign(db.rows.get(id)!, { status: "failed", error: "x" });
    await expect(svc.reprocess(id)).rejects.toMatchObject({ message: expect.stringContaining("原文件已经不在了") });
    fs.mkdirSync(F.fileDir(id), { recursive: true });
    fs.writeFileSync(F.sourcePath(id, "mp4"), Buffer.alloc(10));
    expect(await svc.reprocess(id)).toEqual({ id, status: "processing" });
    expect(processor.enqueue).toHaveBeenCalledWith(id);
    expect(db.rows.get(id)).toMatchObject({ status: "processing", error: null });
  });
});

describe("播放地址", () => {
  async function makeReady(): Promise<{ id: string; out: string }> {
    const id = await startUpload(300);
    await svc.chunk(id, 0, bodyOf(300));
    await svc.complete(id);
    const out = F.outputPath(id, ".mp4");
    fs.mkdirSync(F.fileDir(id), { recursive: true });
    fs.writeFileSync(out, Buffer.alloc(300, 1));
    Object.assign(db.rows.get(id)!, { status: "ready", vod_id: "vod_1", file_path: path.relative(tmp.dir, out) });
    db.vods.set("vod_1", { name: "n" });
    return { id, out };
  }

  it("会员拿到带签名令牌的本站地址；令牌只对这一条视频、且校验得出签发人", async () => {
    const { id } = await makeReady();
    const url = await svc.signPlayUrl("vod_1", "u_member");
    expect(url).toMatch(/^https:\/\/live\.example\.com\/api\/vod-media\/vod_1\/[\w-]+\.[\w-]+\.[\w-]+\/video\.mp4$/);
    const token = url.split("/")[6]!;
    expect(await svc.verifyMediaToken(token, "vod_1")).toBe(true);
    expect(await svc.verifyMediaToken(token, "vod_other")).toBe(false);
    expect(await svc.verifyMediaToken(`${token}x`, "vod_1")).toBe(false);
    expect(await svc.verifyMediaToken("", "vod_1")).toBe(false);
    // 别的用途签出来的令牌（比如登录态）不能拿来播
    const { signJwt } = await import("../common/jwt");
    expect(await svc.verifyMediaToken(await signJwt({ sub: "u", scope: "session" }), "vod_1")).toBe(false);
  });

  it("同一时间窗口内不同用户拿到的播放地址完全一致（CDN 可跨用户缓存）", async () => {
    await makeReady();
    const a = await svc.signPlayUrl("vod_1", "u_a");
    const b = await svc.signPlayUrl("vod_1", "u_b");
    expect(a).toBe(b);
    expect(a).toMatch(/\/video\.mp4$/);
  });

  it("调用方给了站点地址（用户这次访问的主机）：地址按它拼，令牌照常有效", async () => {
    await makeReady();
    const url = await svc.signPlayUrl("vod_1", "u_member", "https://backup.example.com:8443/");
    expect(url).toMatch(/^https:\/\/backup\.example\.com:8443\/api\/vod-media\/vod_1\/[\w-]+\.[\w-]+\.[\w-]+\/video\.mp4$/);
    expect(await svc.verifyMediaToken(url.split("/")[6]!, "vod_1")).toBe(true);
  });

  it("还在处理中 / 处理失败 / 不存在：不给地址，提示原因", async () => {
    const id = await startUpload(300);
    Object.assign(db.rows.get(id)!, { status: "processing", vod_id: "vod_p" });
    await expect(svc.signPlayUrl("vod_p", "u")).rejects.toMatchObject({ code: 409, message: expect.stringContaining("处理中") });
    Object.assign(db.rows.get(id)!, { status: "failed" });
    await expect(svc.signPlayUrl("vod_p", "u")).rejects.toMatchObject({ message: expect.stringContaining("处理失败") });
    await expect(svc.signPlayUrl("vod_none", "u")).rejects.toMatchObject({ status: 404 });
  });

  it("媒体文件：只在 VOD_DIR 之内才认；路径拼接 / 越界 / 文件不存在一律 null", async () => {
    const { out } = await makeReady();
    expect(await svc.resolveMediaFile("vod_1")).toBe(path.resolve(out));
    const row = db.rows.values().next().value!;
    Object.assign(row, { file_path: "../../etc/passwd" });
    expect(await svc.resolveMediaFile("vod_1")).toBeNull();
    Object.assign(row, { file_path: "files/nope/video.mp4" });
    expect(await svc.resolveMediaFile("vod_1")).toBeNull();
    Object.assign(row, { status: "failed", file_path: path.relative(tmp.dir, out) });
    expect(await svc.resolveMediaFile("vod_1")).toBeNull();
    expect(await svc.resolveMediaFile("vod_none")).toBeNull();
  });

  it("封面：id 不合规（想拼路径）直接 404", async () => {
    await expect(svc.resolveCoverFile("../x")).rejects.toMatchObject({ status: 404 });
    fs.mkdirSync(path.join(tmp.dir, "covers"), { recursive: true });
    const id = await startUpload(300);
    fs.writeFileSync(F.coverPath(id), "jpg");
    expect(await svc.resolveCoverFile(id)).toBe(F.coverPath(id));
    expect(await svc.resolveCoverFile("vu_00000000000000000001")).toBeNull();
  });
});
