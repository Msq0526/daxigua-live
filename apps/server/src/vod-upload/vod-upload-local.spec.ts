import { createHash } from "node:crypto";
import fs from "fs";
import os from "os";
import path from "path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/**
 * 视频库本地路径导入单测：
 *   - 路径安全（绝对路径 / .. / 空字节 / 符号链接 / 越界）
 *   - 目录浏览器（排序、扩展名、allowed、软链跳过、根目录不存在）
 *   - 本地导入核心流程（目录递归、哈希查重 / 同批去重 / 跳过原因、源文件不删、审计事件）
 * 磁盘用真实临时目录；数据库 / 后台处理器 / 标签 / 影视库 mock。
 */
const tmp = vi.hoisted(() => ({
  dir: "",
  importDir: "",
  vodDir: "",
  cfg: null as unknown as Record<string, unknown>,
}));
vi.mock("../config/config", async (importOriginal) => {
  const fsp = await import("node:fs");
  const osMod = await import("node:os");
  const p = await import("node:path");
  tmp.dir = fsp.mkdtempSync(p.join(osMod.tmpdir(), "vod-upload-local-ut-"));
  tmp.importDir = p.join(tmp.dir, "import");
  tmp.vodDir = p.join(tmp.dir, "videos");
  fsp.mkdirSync(tmp.importDir, { recursive: true });
  const actual = await importOriginal<typeof import("../config/config")>();
  tmp.cfg = {
    ...actual.config,
    vodDir: tmp.vodDir,
    vodImportDir: tmp.importDir,
    vodImportDeleteDir: tmp.importDir,
  };
  return { ...actual, config: tmp.cfg };
});

const db = vi.hoisted(() => {
  const uploads = new Map<string, Record<string, unknown>>();
  const events: Array<Record<string, unknown>> = [];
  const users = new Map<string, { id: string; name: string; username: string }>();
  let seq = 0;
  const q1 = vi.fn(async (sql: string, params: unknown[] = []): Promise<unknown> => {
    const s = sql.replace(/\s+/g, " ");
    if (s.includes("SELECT name, username FROM users WHERE id = ?")) {
      const u = users.get(String(params[0]));
      return u ? { name: u.name, username: u.username } : null;
    }
    if (s.includes("WHERE sha256 = ? AND status IN ('uploading', 'merging', 'processing', 'ready')")) {
      const sha = String(params[0]);
      for (const r of [...uploads.values()].reverse()) {
        if (r.sha256 === sha && ["uploading", "merging", "processing", "ready"].includes(String(r.status))) {
          return { id: r.id, status: r.status };
        }
      }
      return null;
    }
    if (s.includes("FROM vod_uploads WHERE id = ?")) return uploads.get(String(params[0])) ?? null;
    return null;
  });
  const q = vi.fn(async (sql: string, _params: unknown[] = []): Promise<unknown[]> => {
    const s = sql.replace(/\s+/g, " ");
    if (s.includes("FROM vod_uploads vu LEFT JOIN users u")) return [];
    return [];
  });
  const exec = vi.fn(async (sql: string, params: unknown[] = []): Promise<{ affectedRows: number }> => {
    const s = sql.replace(/\s+/g, " ");
    if (s.includes("INSERT INTO vod_uploads")) {
      const cols = /INSERT INTO vod_uploads\s*\(([^)]+)\)/i
        .exec(s)?.[1]
        ?.split(",")
        .map((c) => c.trim()) ?? [];
      const row: Record<string, unknown> = {};
      cols.forEach((c, i) => {
        row[c] = params[i];
      });
      uploads.set(String(row.id), row);
      return { affectedRows: 1 };
    }
    if (s.includes("INSERT INTO vod_upload_events")) {
      events.push({
        id: events.length + 1,
        upload_id: params[0],
        vod_id: params[1],
        title: params[2],
        file_name: params[3],
        action: params[4],
        actor_id: params[5],
        actor_name: params[6],
        actor_username: params[7],
        detail: params[8],
        ip: params[9],
        created_at: params[10],
      });
      return { affectedRows: 1 };
    }
    const update = /^UPDATE vod_uploads SET (.+) WHERE id = \?$/.exec(s);
    if (update) {
      const row = uploads.get(String(params[params.length - 1]));
      if (!row) return { affectedRows: 0 };
      const keys = [...update[1]!.matchAll(/(\w+) = \?/g)].map((m) => m[1]!);
      keys.forEach((k, i) => (row[k] = params[i]));
      return { affectedRows: 1 };
    }
    if (s.includes("DELETE FROM vod_uploads WHERE id = ?")) {
      return { affectedRows: uploads.delete(String(params[0])) ? 1 : 0 };
    }
    throw new Error(`未预期的 SQL：${s}`);
  });
  return {
    uploads,
    events,
    users,
    q,
    q1,
    exec,
    nextId: () => `vu_${Date.now().toString(36)}${String(++seq).padStart(8, "0")}`,
  };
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
  listContentTagsBatch: async () => new Map(),
  setContentTags: vi.fn(async () => undefined),
}));
vi.mock("../vod/vod-store", () => ({
  updateVodSource: vi.fn(async (id: string, patch: Record<string, unknown>) => ({ id, ...patch })),
  deleteVodSource: vi.fn(async () => true),
  createVodSource: vi.fn(async () => ({ id: "vod_x" })),
  getVodSource: vi.fn(async () => null),
}));

import { BizException } from "../common/errors";
import * as Local from "./vod-upload-local";
import { VodUploadService } from "./vod-upload.service";

const processor = { enqueue: vi.fn(), cancel: vi.fn(), progressOf: vi.fn(() => null) };
const svc = new VodUploadService(processor as never);
const ADMIN = "admin_local";
const shaOf = (buf: Buffer): string => createHash("sha256").update(buf).digest("hex");

function resetImportDir(): void {
  fs.rmSync(tmp.importDir, { recursive: true, force: true });
  fs.mkdirSync(tmp.importDir, { recursive: true });
}

beforeEach(() => {
  vi.clearAllMocks();
  db.uploads.clear();
  db.events.length = 0;
  db.users.clear();
  biz.cfg = { vod_upload_max_mb: "5120", vod_upload_transcode: "auto" };
  tmp.cfg.vodImportDir = tmp.importDir;
  tmp.cfg.vodImportDeleteDir = tmp.importDir;
  resetImportDir();
  fs.rmSync(tmp.vodDir, { recursive: true, force: true });
});

afterEach(() => {
  tmp.cfg.vodImportDir = tmp.importDir;
  tmp.cfg.vodImportDeleteDir = tmp.importDir;
});

describe("导入路径安全", () => {
  it("规范化相对路径；容错去掉 /app/import/ 与 import/ 前缀", () => {
    expect(Local.normalizeImportRel("sub/影片.mp4")).toBe("sub/影片.mp4");
    expect(Local.normalizeImportRel("sub\\影片.mp4")).toBe("sub/影片.mp4");
    expect(Local.normalizeImportRel("/app/import/sub/影片.mp4")).toBe("sub/影片.mp4");
    expect(Local.normalizeImportRel("import/sub/影片.mp4")).toBe("sub/影片.mp4");
    expect(Local.normalizeImportRel("./a.mp4")).toBe("a.mp4");
    expect(Local.normalizeImportRel("")).toBe("");
    expect(Local.normalizeImportRel(".")).toBe("");
  });

  it("拒绝绝对路径、..、空字节、盘符路径；绝不跳出导入根", () => {
    expect(() => Local.normalizeImportRel("/etc/passwd")).toThrow(BizException);
    expect(() => Local.normalizeImportRel("/etc/passwd")).toThrow(/绝对路径/);
    expect(() => Local.normalizeImportRel("/app/import/../etc/passwd")).toThrow(/\.\./);
    expect(() => Local.normalizeImportRel("../secret.mp4")).toThrow(/\.\./);
    expect(() => Local.normalizeImportRel("a/../../b.mp4")).toThrow(/\.\./);
    expect(() => Local.normalizeImportRel("a\0b.mp4")).toThrow(/空字节/);
    expect(() => Local.normalizeImportRel("C:\\Windows\\a.mp4")).toThrow(/绝对路径/);
  });

  it("解析时拒绝不存在、越界与符号链接（软链能创建时校验）", async () => {
    fs.writeFileSync(path.join(tmp.importDir, "ok.mp4"), Buffer.from("ok"));
    await expect(Local.resolveImportPath("ok.mp4", "read", "file")).resolves.toMatchObject({ rel: "ok.mp4" });
    await expect(Local.resolveImportPath("missing.mp4", "read", "file")).rejects.toMatchObject({ status: 404 });
    await expect(Local.resolveImportPath("../ok.mp4", "read", "file")).rejects.toMatchObject({ status: 400 });
    await expect(Local.resolveImportPath("", "read", "file")).rejects.toMatchObject({ status: 400 });

    const outside = path.join(tmp.dir, "outside.mp4");
    fs.writeFileSync(outside, Buffer.from("outside"));
    const link = path.join(tmp.importDir, "link.mp4");
    let linked = false;
    try {
      fs.symlinkSync(outside, link, "file");
      linked = true;
    } catch {
      /* Windows 无权限创建软链时跳过软链断言，其余安全校验仍覆盖 */
    }
    if (linked) {
      await expect(Local.resolveImportPath("link.mp4", "read", "file")).rejects.toMatchObject({
        status: 400,
        message: expect.stringContaining("符号链接"),
      });
      const listed = await Local.listImportDir("");
      expect(listed.entries.map((e) => e.name)).not.toContain("link.mp4");
    }
  });
});

describe("导入目录浏览", () => {
  it("目录在前、文件在后按名称排序；返回扩展名 / allowed / 大小 / mtime", async () => {
    fs.mkdirSync(path.join(tmp.importDir, "sub"), { recursive: true });
    fs.writeFileSync(path.join(tmp.importDir, "b.mp4"), Buffer.alloc(20, 1));
    fs.writeFileSync(path.join(tmp.importDir, "a.mkv"), Buffer.alloc(10, 2));
    fs.writeFileSync(path.join(tmp.importDir, "note.txt"), "hi");
    fs.writeFileSync(path.join(tmp.importDir, "sub", "inside.mov"), Buffer.alloc(5, 3));

    const root = await Local.listImportDir("");
    expect(root.root).toBe(tmp.importDir);
    expect(root.path).toBe("");
    expect(root.entries.map((e) => e.name)).toEqual(["sub", "a.mkv", "b.mp4", "note.txt"]);
    const byName = new Map(root.entries.map((e) => [e.name, e]));
    expect(byName.get("sub")).toMatchObject({ path: "sub", isDir: true, size: null, ext: "", allowed: false });
    expect(byName.get("a.mkv")).toMatchObject({
      path: "a.mkv",
      isDir: false,
      size: 10,
      ext: "mkv",
      allowed: true,
    });
    expect(byName.get("note.txt")).toMatchObject({ ext: "txt", allowed: false });
    expect(typeof byName.get("a.mkv")!.mtimeMs).toBe("number");

    const sub = await Local.listImportDir("sub");
    expect(sub.path).toBe("sub");
    expect(sub.entries.map((e) => e.path)).toEqual(["sub/inside.mov"]);
    expect(sub.entries[0]).toMatchObject({ ext: "mov", allowed: true });
  });

  it("根目录不存在给出明确错误；越界路径报错", async () => {
    tmp.cfg.vodImportDir = path.join(tmp.dir, "no-such-import-dir");
    await expect(Local.listImportDir("")).rejects.toMatchObject({
      status: 404,
      message: expect.stringContaining("导入目录不存在"),
    });
    tmp.cfg.vodImportDir = tmp.importDir;
    await expect(Local.listImportDir("../")).rejects.toMatchObject({ status: 400 });
  });
});

describe("本地路径导入", () => {
  it("目录递归扫描 + 批量导入：创建 local_import 记录、写事件并入队；不支持的格式跳过", async () => {
    fs.mkdirSync(path.join(tmp.importDir, "sub"), { recursive: true });
    const aBuf = Buffer.alloc(128, 1);
    const bBuf = Buffer.alloc(256, 2);
    fs.writeFileSync(path.join(tmp.importDir, "a.mp4"), aBuf);
    fs.writeFileSync(path.join(tmp.importDir, "sub", "b.mkv"), bBuf);
    fs.writeFileSync(path.join(tmp.importDir, "sub", "note.txt"), "ignore");
    db.users.set(ADMIN, { id: ADMIN, name: "管理员甲", username: "admin_a" });

    const r = await svc.importLocal(
      {
        paths: ["a.mp4", "sub", "sub/note.txt"],
        category: "电视剧",
        tagIds: ["tag_1", "bad id!", "tag_2"],
        deleteSource: true,
      },
      { actorId: ADMIN, ip: "10.0.0.8" },
    );

    expect(r.queued).toHaveLength(2);
    expect(r.queued.map((q) => q.path)).toEqual(["a.mp4", "sub/b.mkv"]);
    expect(r.queued.map((q) => q.fileName)).toEqual(["a.mp4", "b.mkv"]);
    expect(r.skipped).toEqual([
      { path: "sub/note.txt", reason: expect.stringContaining("不支持的格式") },
    ]);
    expect(processor.enqueue).toHaveBeenCalledTimes(2);
    for (const q of r.queued) expect(processor.enqueue).toHaveBeenCalledWith(q.id);

    const rowA = db.uploads.get(r.queued[0]!.id)!;
    expect(rowA).toMatchObject({
      file_name: "a.mp4",
      title: "a",
      category: "电视剧",
      tag_ids: "tag_1,tag_2",
      ext: "mp4",
      size: aBuf.length,
      sha256: shaOf(aBuf),
      status: "merging",
      uploaded_by: ADMIN,
      source_type: "local_import",
      source_path: "a.mp4",
      delete_source: 1,
    });
    const rowB = db.uploads.get(r.queued[1]!.id)!;
    expect(rowB).toMatchObject({
      file_name: "b.mkv",
      title: "b",
      ext: "mkv",
      source_path: "sub/b.mkv",
      sha256: shaOf(bBuf),
    });

    const events = db.events.filter((e) => e.action === "local_import");
    expect(events).toHaveLength(2);
    expect(events[0]).toMatchObject({
      upload_id: r.queued[0]!.id,
      title: "a",
      file_name: "a.mp4",
      actor_id: ADMIN,
      actor_name: "管理员甲",
      actor_username: "admin_a",
      ip: "10.0.0.8",
    });
    expect(JSON.parse(String(events[0]!.detail))).toEqual({
      sourcePath: "a.mp4",
      size: aBuf.length,
      sha256: shaOf(aBuf),
      deleteSource: true,
      category: "电视剧",
      tagIds: ["tag_1", "tag_2"],
    });
  });

  it("哈希查重 / 同批重复 / 不存在 / 越界 / 不支持格式都进 skipped，且不删除源文件", async () => {
    const dupBuf = Buffer.alloc(64, 3);
    const existingBuf = Buffer.alloc(80, 4);
    const freshBuf = Buffer.alloc(96, 5);
    fs.writeFileSync(path.join(tmp.importDir, "dupA.mp4"), dupBuf);
    fs.writeFileSync(path.join(tmp.importDir, "dupB.mp4"), dupBuf);
    fs.writeFileSync(path.join(tmp.importDir, "existing.mp4"), existingBuf);
    fs.writeFileSync(path.join(tmp.importDir, "fresh.mp4"), freshBuf);
    fs.writeFileSync(path.join(tmp.importDir, "readme.txt"), "x");
    fs.mkdirSync(path.join(tmp.dir, "outside"), { recursive: true });
    fs.writeFileSync(path.join(tmp.dir, "outside", "escape.mp4"), Buffer.alloc(10, 6));
    db.uploads.set("vu_existing0000000001", {
      id: "vu_existing0000000001",
      status: "ready",
      sha256: shaOf(existingBuf),
    });

    const r = await svc.importLocal(
      {
        paths: [
          "dupA.mp4",
          "dupB.mp4",
          "existing.mp4",
          "fresh.mp4",
          "readme.txt",
          "missing.mp4",
          "../outside/escape.mp4",
          "/etc/passwd",
        ],
        deleteSource: true,
      },
      { actorId: ADMIN, ip: null },
    );

    expect(r.queued.map((q) => q.path)).toEqual(["dupA.mp4", "fresh.mp4"]);
    const reasons = new Map(r.skipped.map((s) => [s.path, s.reason]));
    expect(reasons.get("dupB.mp4")).toContain("同一批中重复");
    expect(reasons.get("existing.mp4")).toContain("已经上传过");
    expect(reasons.get("readme.txt")).toContain("不支持的格式");
    expect(reasons.get("missing.mp4")).toContain("不存在");
    expect(reasons.get("../outside/escape.mp4")).toContain("..");
    expect(reasons.get("/etc/passwd")).toContain("绝对路径");

    // dupA / fresh 建了记录；源文件都还在（导入阶段不管 deleteSource，处理成功后才删）
    expect(db.uploads.size).toBe(3); // 预置 existing + dupA + fresh
    for (const name of ["dupA.mp4", "dupB.mp4", "existing.mp4", "fresh.mp4", "readme.txt"]) {
      expect(fs.existsSync(path.join(tmp.importDir, name))).toBe(true);
    }
    expect(processor.enqueue).toHaveBeenCalledTimes(2);
  });

  it("空 paths 报错；超过 200 个视频报错", async () => {
    await expect(svc.importLocal({ paths: [] }, { actorId: ADMIN })).rejects.toMatchObject({
      message: expect.stringContaining("请选择要导入"),
    });
    await expect(svc.importLocal({ paths: ["", "  "] }, { actorId: ADMIN })).rejects.toMatchObject({
      message: expect.stringContaining("请选择要导入"),
    });
    for (let i = 0; i < 201; i++) {
      fs.writeFileSync(path.join(tmp.importDir, `v${String(i).padStart(3, "0")}.mp4`), Buffer.from([i % 255, 1]));
    }
    await expect(svc.importLocal({ paths: ["."] }, { actorId: ADMIN })).rejects.toMatchObject({
      message: expect.stringContaining("一次最多导入 200 个视频"),
    });
  });
});

describe("导入源文件安全复制 / 删源", () => {
  it("复制到视频库目录：返回 SHA-256 / 大小、汇报进度、不留 .tmp；可取消；源不存在报错", async () => {
    const buf = Buffer.alloc(4096, 9);
    fs.writeFileSync(path.join(tmp.importDir, "src.mp4"), buf);
    const dest = path.join(tmp.vodDir, "files", "vu_x", "source.mp4");
    const progress: number[] = [];
    const r = await Local.copyImportSourceTo("src.mp4", dest, {
      onProgress: (p) => progress.push(p),
    });
    expect(r).toEqual({ sha256: shaOf(buf), size: buf.length });
    expect(fs.readFileSync(dest).equals(buf)).toBe(true);
    expect(fs.existsSync(`${dest}.tmp`)).toBe(false);
    expect(progress.length).toBeGreaterThan(0);

    const dest2 = path.join(tmp.vodDir, "files", "vu_y", "source.mp4");
    await expect(
      Local.copyImportSourceTo("src.mp4", dest2, { shouldAbort: () => true }),
    ).rejects.toThrow(/已取消/);
    expect(fs.existsSync(dest2)).toBe(false);
    expect(fs.existsSync(`${dest2}.tmp`)).toBe(false);
    await expect(Local.copyImportSourceTo("missing.mp4", dest2)).rejects.toMatchObject({ status: 404 });
  });

  it("删源只删导入根内普通文件；越界 / 软链拒绝，不碰外面文件", async () => {
    const inside = path.join(tmp.importDir, "to-delete.mp4");
    fs.writeFileSync(inside, "x");
    await Local.deleteImportSource("to-delete.mp4");
    expect(fs.existsSync(inside)).toBe(false);

    const outside = path.join(tmp.dir, "outside-keep.mp4");
    fs.writeFileSync(outside, "keep");
    await expect(Local.deleteImportSource("../outside-keep.mp4")).rejects.toMatchObject({ status: 400 });
    expect(fs.existsSync(outside)).toBe(true);

    const link = path.join(tmp.importDir, "del-link.mp4");
    let linked = false;
    try {
      fs.symlinkSync(outside, link, "file");
      linked = true;
    } catch {
      /* Windows 无权限创建软链时跳过软链断言 */
    }
    if (linked) {
      await expect(Local.deleteImportSource("del-link.mp4")).rejects.toMatchObject({ status: 400 });
      expect(fs.existsSync(outside)).toBe(true);
    }
  });
});
