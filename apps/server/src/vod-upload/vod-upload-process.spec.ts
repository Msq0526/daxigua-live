import { execFileSync, spawnSync, type ChildProcess } from "child_process";
import { EventEmitter } from "node:events";
import fs from "fs";
import path from "path";
import { createHash, randomBytes } from "node:crypto";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

/** 每条用例都要真跑 ffmpeg（合并、探测、重新封装、截封面）：机器忙的时候单条会超过默认的 5 秒，整组放宽 */
const FF_TIMEOUT = 30_000;

/**
 * 后台处理（vod-upload-process.ts）单测：用真实的 ffmpeg / ffprobe 把整条链路跑一遍——
 *   合并分片 → 探测编码 → 原样保留 / 重新封装 / 只转音频 / 转码 / WebM 原样 → 截封面 → 写入影视库。
 * 磁盘是真实的临时目录，数据库与影视库读写是内存桩。机器上没有 ffmpeg 时整组跳过（应用镜像里一定有）。
 * child_process 只给 spawn 包了一层：默认原样放行；个别用例打开 glitch，让 ffprobe / ffmpeg 的启动报 ENOENT。
 */
const hasFfmpeg = (() => {
  try {
    return (
      spawnSync("ffprobe", ["-version"], { stdio: "ignore" }).status === 0 &&
      spawnSync("ffmpeg", ["-version"], { stdio: "ignore" }).status === 0
    );
  } catch {
    return false;
  }
})();

const tmp = vi.hoisted(() => ({ dir: "", samples: "", ffprobePath: "" }));
vi.mock("../config/config", async (importOriginal) => {
  const fsp = await import("node:fs");
  const osMod = await import("node:os");
  const p = await import("node:path");
  tmp.dir = fsp.mkdtempSync(p.join(osMod.tmpdir(), "vod-upload-proc-"));
  tmp.samples = p.join(tmp.dir, "_samples");
  const actual = await importOriginal<typeof import("../config/config")>();
  return {
    ...actual,
    config: {
      ...actual.config,
      vodDir: p.join(tmp.dir, "root"),
      // 本地路径导入测试：导入根 / 删源根都指向同一个临时目录（对应 Docker 里同一宿主目录的双挂载）
      vodImportDir: p.join(tmp.dir, "import"),
      vodImportDeleteDir: p.join(tmp.dir, "import"),
      ffmpegPath: "ffmpeg",
      // 用 getter：个别用例要把 ffprobe 临时指到别处（见「ffprobe 真的没装」），平时都是空串
      get ffprobePath(): string {
        return tmp.ffprobePath;
      },
    },
  };
});

/**
 * spawn 的「启动失败」开关，用来模拟「可执行文件其实在，只是资源紧张时 spawn 偶发报 ENOENT」。
 *   armed = 0（默认）→ 所有 spawn 原样放行，其它用例跑的都是真 ffmpeg / ffprobe；
 *   armed > 0        → 接下来 armed 次启动 cmd 不去真的起进程，而是返回一个假进程，它在下一个 tick 报 ENOENT
 *                      （和可执行文件不存在时一模一样）；Infinity = 一直失败。
 * nameOf 把命令名归一（去掉目录和 Windows 扩展名），用来判断「这次启动的是不是 cmd」。
 */
const glitch = vi.hoisted(() => {
  const nameOf = (cmd: string): string => cmd.split(/[\\/]/).pop()!.replace(/\.(exe|cmd)$/i, "").toLowerCase();
  return { armed: 0, cmd: "ffprobe", injected: 0, spawned: [] as string[], nameOf };
});

/** 启动失败的假进程：只实现处理器用到的事件（参考 rooms/on-demand-pull.spec.ts 的 fakeProc） */
function fakeSpawnENOENT(cmd: string): ChildProcess {
  const p = new EventEmitter() as EventEmitter & {
    pid: number;
    stdout: EventEmitter;
    stderr: EventEmitter;
    killed: boolean;
    kill: () => boolean;
  };
  p.pid = Math.floor(Math.random() * 100000);
  p.stdout = new EventEmitter();
  p.stderr = new EventEmitter();
  p.killed = false;
  p.kill = () => {
    p.killed = true;
    return true;
  };
  // 下一个 tick 才报错：处理器是在 spawn 返回之后才挂 error 监听的
  process.nextTick(() => {
    p.emit("error", Object.assign(new Error(`spawn ${cmd} ENOENT`), { code: "ENOENT" }));
    p.emit("close", -2, null);
  });
  return p as unknown as ChildProcess;
}

vi.mock("child_process", async (importOriginal) => {
  const actual = await importOriginal<typeof import("child_process")>();
  return {
    ...actual,
    spawn: (...args: Parameters<typeof actual.spawn>) => {
      const cmd = String(args[0]);
      glitch.spawned.push(cmd);
      // 没打开开关、或启动的不是 cmd：原样放行
      if (glitch.armed <= 0 || glitch.nameOf(cmd) !== glitch.cmd) return actual.spawn(...args);
      if (glitch.armed !== Infinity) glitch.armed -= 1;
      glitch.injected += 1;
      return fakeSpawnENOENT(cmd);
    },
  };
});

/** 内存版 vod_uploads：只需要「按 id 读」和「按列更新」两种 */
const db = vi.hoisted(() => {
  const rows = new Map<string, Record<string, unknown>>();
  const q1 = vi.fn(async (sql: string, params: unknown[] = []): Promise<unknown> => {
    const s = sql.replace(/\s+/g, " ");
    if (s.includes("FROM vod_sources WHERE url = ?")) return null; // 没有重复入库的条目
    if (s.includes("FROM vod_uploads WHERE sha256 = ? AND id <> ?")) {
      const sha = String(params[0]);
      const self = String(params[1]);
      for (const r of rows.values()) {
        if (r.sha256 === sha && String(r.id) !== self && ["uploading", "merging", "processing", "ready"].includes(String(r.status))) {
          return { id: r.id };
        }
      }
      return null;
    }
    if (s.includes("FROM vod_uploads WHERE id = ?")) return rows.get(String(params[0])) ?? null;
    return null;
  });
  const q = vi.fn(async (_sql: string, _params: unknown[] = []): Promise<unknown[]> => []);
  const exec = vi.fn(async (sql: string, params: unknown[] = []): Promise<{ affectedRows: number }> => {
    const s = sql.replace(/\s+/g, " ");
    const m = /^UPDATE vod_uploads SET (.+) WHERE id = \?$/.exec(s);
    if (!m) throw new Error(`未预期的 SQL：${s}`);
    const row = rows.get(String(params[params.length - 1]));
    if (!row) return { affectedRows: 0 };
    const keys = [...m[1]!.matchAll(/(\w+) = \?/g)].map((x) => x[1]!);
    keys.forEach((k, i) => (row[k] = params[i]));
    return { affectedRows: 1 };
  });
  return { rows, q, q1, exec };
});

const biz = vi.hoisted(() => ({ cfg: { vod_upload_transcode: "auto" } }));
vi.mock("../common/config-store", () => ({
  getBizConfig: async () => ({ ...biz.cfg }),
  parseBackupDomains: () => [],
}));
vi.mock("../common/mysql", () => db);
vi.mock("../vod/vod-store", () => ({
  createVodSource: vi.fn(async (input: { name: string; url: string; cover: string | null; category: string; sort: number; tagIds?: string[] }) => ({
    id: `vod_${input.url.slice("local://".length)}`,
    name: input.name,
  })),
  updateVodSource: vi.fn(async (id: string, patch: Record<string, unknown>) => ({ id, ...patch })),
}));

import * as F from "./vod-upload-files";
import { VodUploadProcessor } from "./vod-upload-process";
import * as U from "./vod-upload.util";
import { createVodSource, updateVodSource } from "../vod/vod-store";

const mockedCreate = vi.mocked(createVodSource);
const mockedUpdate = vi.mocked(updateVodSource);

/** 2 秒的小样例：160×90，转码也只要一瞬间 */
const S = (name: string) => path.join(tmp.samples, name);
function ff(args: string[]): void {
  execFileSync("ffmpeg", ["-hide_banner", "-loglevel", "error", "-y", ...args], { stdio: ["ignore", "pipe", "pipe"] });
}
function ensureSamples(): void {
  fs.mkdirSync(tmp.samples, { recursive: true });
  if (fs.existsSync(S("done"))) return;
  const src = ["-f", "lavfi", "-i", "testsrc2=size=160x90:rate=15", "-f", "lavfi", "-i", "sine=frequency=440:sample_rate=48000"];
  const h264 = ["-c:v", "libx264", "-preset", "ultrafast", "-pix_fmt", "yuv420p"];
  const aac = ["-c:a", "aac"];
  ff([...src, "-t", "2", ...h264, ...aac, "-movflags", "+faststart", S("fast.mp4")]); // 可直接播
  ff([...src, "-t", "2", ...h264, ...aac, S("old.mp4")]); // 索引在文件尾
  ff([...src, "-t", "2", ...h264, ...aac, S("clip.mkv")]); // MKV 里的 H.264
  ff([...src, "-t", "2", ...h264, "-c:a", "ac3", S("ac3.mkv")]); // H.264 + AC3
  ff([...src, "-t", "2", "-c:v", "mpeg4", "-c:a", "libmp3lame", S("clip.avi")]); // 要转码
  ff([...src, "-t", "2", "-c:v", "libvpx", "-c:a", "libopus", S("clip.webm")]); // WebM
  fs.writeFileSync(S("bad.mp4"), randomBytes(64 * 1024));
  fs.writeFileSync(S("done"), "ok");
}

let seq = 0;
/** 摆一个「分片已传齐、等待合并」的任务（分片直接写进临时目录） */
function stage(name: string, extra: Record<string, unknown> = {}): { id: string; buf: Buffer } {
  const buf = fs.readFileSync(S(name));
  const id = `vu_${Date.now().toString(36)}${String(++seq).padStart(8, "0")}`;
  fs.mkdirSync(F.partDir(id), { recursive: true });
  fs.writeFileSync(F.partPath(id, 0), buf);
  db.rows.set(id, {
    id,
    vod_id: null,
    file_name: name,
    title: `标题 ${name}`,
    category: "电影",
    sort: 0,
    tag_ids: "tag_a,tag_b",
    ext: U.extOf(name),
    mime: null,
    size: buf.length,
    chunk_size: U.CHUNK_SIZE,
    status: "merging",
    error: null,
    file_path: null,
    file_size: null,
    duration_ms: null,
    width: null,
    height: null,
    vcodec: null,
    acodec: null,
    transcoded: 0,
    uploaded_by: "admin_ut",
    created_at: Date.now(),
    updated_at: Date.now(),
    ...extra,
  });
  return { id, buf };
}

type Row = Record<string, unknown> & { status: string };
const rowOf = (id: string): Row => db.rows.get(id) as Row;

/** 交给处理器，等到变成 ready / failed */
async function run(p: VodUploadProcessor, id: string, timeoutMs = 90000): Promise<Row> {
  p.enqueue(id);
  const t0 = Date.now();
  for (;;) {
    const row = rowOf(id);
    if (row.status === "ready" || row.status === "failed") return row;
    if (Date.now() - t0 > timeoutMs) throw new Error(`处理超时：${JSON.stringify(row)}`);
    await new Promise((r) => setTimeout(r, 50));
  }
}
const outPath = (_id: string, row: Row) => path.join(F.vodRoot(), String(row.file_path));

/** 这一轮处理里起过几次 cmd（真进程和假进程都算） */
const spawnsOf = (cmd: string): number => glitch.spawned.filter((c) => glitch.nameOf(c) === cmd).length;

/** 把 spawn 的「启动失败」开关关上、计数清零：用例前后都调一次，假进程不会漏给别的用例 */
function disarmGlitch(): void {
  glitch.armed = 0;
  glitch.cmd = "ffprobe";
  glitch.injected = 0;
  glitch.spawned.length = 0;
}

beforeAll(() => {
  if (hasFfmpeg) ensureSamples();
}, FF_TIMEOUT);

beforeEach(() => {
  vi.clearAllMocks();
  db.rows.clear();
  biz.cfg = { vod_upload_transcode: "auto" };
  disarmGlitch();
  fs.rmSync(F.vodRoot(), { recursive: true, force: true });
}, FF_TIMEOUT);

afterEach(() => {
  disarmGlitch();
  fs.rmSync(F.vodRoot(), { recursive: true, force: true });
}, FF_TIMEOUT);

describe.skipIf(!hasFfmpeg)("后台处理：真实 ffmpeg 跑完整链路", { timeout: FF_TIMEOUT }, () => {
  it("能直接播的 MP4（H.264 + AAC、索引在前）：原样保留，截封面，写入影视库并绑定标签", async () => {
    const { id, buf } = stage("fast.mp4");
    const row = await run(new VodUploadProcessor(), id);
    expect(row.status).toBe("ready");
    expect(row.error).toBeNull();
    // 合并分片时算出的原片 SHA-256 记到了上传记录上
    expect(row.sha256).toBe(createHash("sha256").update(buf).digest("hex"));
    // 成品就是原文件本身：一个字节都没变
    expect(row.file_path).toBe(path.join("files", id, "video.mp4"));
    const out = outPath(id, row);
    expect(fs.readFileSync(out).equals(buf)).toBe(true);
    expect(row.file_size).toBe(buf.length);
    expect(row.transcoded).toBe(0);
    expect(row.vcodec).toBe("h264");
    expect(row.acodec).toBe("aac");
    expect([row.width, row.height]).toEqual([160, 90]);
    expect(Number(row.duration_ms)).toBeGreaterThan(1500);
    expect(Number(row.duration_ms)).toBeLessThan(2600);
    // 封面是真正的 JPEG；分片目录已清掉，原片目录里只剩成品
    const cover = fs.readFileSync(F.coverPath(id));
    expect([cover[0], cover[1]]).toEqual([0xff, 0xd8]);
    expect(fs.existsSync(F.partDir(id))).toBe(false);
    expect(fs.readdirSync(F.fileDir(id))).toEqual(["video.mp4"]);
    // 影视条目：地址是 local:// 占位、封面是站内地址、标签原样带过去
    expect(mockedCreate).toHaveBeenCalledTimes(1);
    expect(mockedCreate.mock.calls[0]![0]).toEqual({
      name: "标题 fast.mp4",
      url: `local://${id}`,
      cover: `/api/vod-cover/${id}`,
      category: "电影",
      sort: 0,
      tagIds: ["tag_a", "tag_b"],
    });
    expect(row.vod_id).toBe(`vod_${id}`);
    expect(mockedUpdate).not.toHaveBeenCalled();
  });

  it("MP4 索引在文件尾：重新封装成索引在前的 MP4（画面不重新编码），原片删掉", async () => {
    const { id, buf } = stage("old.mp4");
    expect(U.isFaststart(buf.subarray(0, 64 * 1024))).toBe(false);
    const row = await run(new VodUploadProcessor(), id);
    expect(row.status).toBe("ready");
    const out = fs.readFileSync(outPath(id, row));
    expect(out.subarray(4, 8).toString("latin1")).toBe("ftyp");
    expect(U.isFaststart(out.subarray(0, 64 * 1024))).toBe(true);
    expect(row.transcoded).toBe(0);
    expect(fs.existsSync(F.sourcePath(id, "mp4"))).toBe(false);
  });

  it("MKV 里的 H.264 + AAC：只重新封装成 MP4", async () => {
    const { id } = stage("clip.mkv");
    const row = await run(new VodUploadProcessor(), id);
    expect(row.status).toBe("ready");
    expect(String(row.file_path).endsWith("video.mp4")).toBe(true);
    expect(fs.readFileSync(outPath(id, row)).subarray(4, 8).toString("latin1")).toBe("ftyp");
    expect(row.transcoded).toBe(0);
  });

  it("H.264 + AC3：视频不动，音频转成 AAC", async () => {
    const { id } = stage("ac3.mkv");
    const row = await run(new VodUploadProcessor(), id);
    expect(row.status).toBe("ready");
    expect(row.acodec).toBe("aac");
    expect(row.vcodec).toBe("h264");
    expect(row.transcoded).toBe(0);
  });

  it("WebM（VP8 + Opus）：原样保留", async () => {
    const { id, buf } = stage("clip.webm");
    const row = await run(new VodUploadProcessor(), id);
    expect(row.status).toBe("ready");
    expect(String(row.file_path).endsWith("video.webm")).toBe(true);
    expect(fs.readFileSync(outPath(id, row)).equals(buf)).toBe(true);
  });

  it("MPEG-4 + MP3 的 AVI：转码成 H.264 + AAC 的 MP4，处理中有进度", async () => {
    const { id } = stage("clip.avi");
    const p = new VodUploadProcessor();
    const row = await run(p, id);
    expect(row.status).toBe("ready");
    expect(row.transcoded).toBe(1);
    expect(row.vcodec).toBe("h264");
    expect(row.acodec).toBe("aac");
    expect(fs.readFileSync(outPath(id, row)).subarray(4, 8).toString("latin1")).toBe("ftyp");
    // 任务结束后进度要清掉（不然列表里一直显示上一条的进度）
    expect(p.progressOf(id)).toBeNull();
    // 半成品 .tmp 不留
    expect(fs.readdirSync(F.fileDir(id)).filter((n) => n.endsWith(".tmp"))).toEqual([]);
  });

  it("不是视频的文件：失败并写明原因，不入库", async () => {
    const { id } = stage("bad.mp4");
    const row = await run(new VodUploadProcessor(), id);
    expect(row.status).toBe("failed");
    expect(String(row.error)).toContain("读不出视频信息");
    expect(mockedCreate).not.toHaveBeenCalled();
    expect(row.vod_id).toBeNull();
  });

  // ── spawn 报 ENOENT ≠ 没装：资源紧张时 spawn 也可能报 ENOENT，处理器以可执行文件在不在为准 ──

  it("ffprobe 启动时偶发 ENOENT（可执行文件其实在）：不能当成「没装」直接入库", async () => {
    const { id } = stage("bad.mp4");
    glitch.armed = 1; // 只有第一次启动 ffprobe 失败，重试那次是真的跑
    try {
      const row = await run(new VodUploadProcessor(), id);
      expect(glitch.injected).toBe(1);
      expect(row.status).toBe("failed");
      expect(String(row.error)).toContain("读不出视频信息");
      expect(mockedCreate).not.toHaveBeenCalled();
      expect(row.vod_id).toBeNull();
      // 是重试的 ffprobe 判定「不是视频」；没有当成「判断不了」去走「原样保留 → 截封面 → 入库」
      expect(String(row.error)).toContain("不是视频文件");
      expect(spawnsOf("ffprobe")).toBe(2);
      expect(spawnsOf("ffmpeg")).toBe(0);
      // 坏文件没有被改名成成品：原片还在（管理员重试要用），成品不存在
      expect(fs.existsSync(F.sourcePath(id, "mp4"))).toBe(true);
      expect(fs.existsSync(F.outputPath(id, ".mp4"))).toBe(false);
    } finally {
      disarmGlitch();
    }
  });

  it("ffprobe 一直启动不了（每次都报 ENOENT，可执行文件其实在）：任务失败并提示稍后重试，不入库", async () => {
    const { id } = stage("bad.mp4");
    glitch.armed = Infinity;
    try {
      const row = await run(new VodUploadProcessor(), id);
      // 修复前：探测、入库前的复查都拿到 null → 跳过格式检查，这个坏文件被标成 ready
      expect(row.status).toBe("failed");
      expect(String(row.error)).toContain("读不出视频信息");
      expect(String(row.error)).toContain("启动失败");
      expect(String(row.error)).toContain("请稍后重试");
      expect(mockedCreate).not.toHaveBeenCalled();
      expect(row.vod_id).toBeNull();
      // 只重试一次，不会一直重试
      expect(glitch.injected).toBe(2);
      expect(spawnsOf("ffprobe")).toBe(2);
      expect(spawnsOf("ffmpeg")).toBe(0);
      expect(fs.existsSync(F.sourcePath(id, "mp4"))).toBe(true);
      expect(fs.existsSync(F.outputPath(id, ".mp4"))).toBe(false);
    } finally {
      disarmGlitch();
    }
  });

  it("ffprobe 偶发 ENOENT：重试成功后照常判断格式（该重新封装的照样重新封装）", async () => {
    const { id } = stage("clip.mkv");
    glitch.armed = 1;
    try {
      const row = await run(new VodUploadProcessor(), id);
      expect(glitch.injected).toBe(1);
      expect(row.status).toBe("ready");
      // 没有因为「判断不了」就把 MKV 原样改名叫 video.mp4 入库：成品是真的 MP4，原片已删
      const out = fs.readFileSync(outPath(id, row));
      expect(out.subarray(4, 8).toString("latin1")).toBe("ftyp");
      expect(U.isFaststart(out.subarray(0, 64 * 1024))).toBe(true);
      expect(row.vcodec).toBe("h264");
      expect(row.acodec).toBe("aac");
      expect(fs.existsSync(F.sourcePath(id, "mkv"))).toBe(false);
      expect(mockedCreate).toHaveBeenCalledTimes(1);
    } finally {
      disarmGlitch();
    }
  });

  it("ffmpeg 偶发 ENOENT（可执行文件其实在）：任务失败并提示稍后重试，不说成「服务器上没有 ffmpeg」", async () => {
    const { id } = stage("clip.mkv"); // 要重新封装 → 会启动 ffmpeg
    glitch.cmd = "ffmpeg";
    glitch.armed = 1;
    try {
      const row = await run(new VodUploadProcessor(), id);
      expect(glitch.injected).toBe(1);
      expect(row.status).toBe("failed");
      expect(String(row.error)).toContain("ffmpeg 启动失败");
      expect(String(row.error)).toContain("请稍后重试");
      expect(String(row.error)).not.toContain("服务器上没有 ffmpeg");
      expect(mockedCreate).not.toHaveBeenCalled();
      expect(row.vod_id).toBeNull();
      // 没有半成品；原片留着给重试用
      expect(fs.readdirSync(F.fileDir(id))).toEqual(["source.mkv"]);
    } finally {
      disarmGlitch();
    }
  });

  it("ffprobe 真的没装（配置指向不存在的路径）：判断不了，按原文件入库", async () => {
    const { id, buf } = stage("fast.mp4");
    // 绝对路径、文件不存在：spawn 真的报 ENOENT，binaryExists 也确认不在 → 才当成「没装」
    tmp.ffprobePath = path.join(tmp.dir, "no-such-dir", "ffprobe");
    const row = await run(new VodUploadProcessor(), id).finally(() => {
      tmp.ffprobePath = "";
    });
    expect(row.status).toBe("ready");
    // 成品就是原文件本身，一个字节都没变；编码 / 时长无从得知，留空
    expect(fs.readFileSync(outPath(id, row)).equals(buf)).toBe(true);
    expect(row.vcodec).toBeNull();
    expect(row.acodec).toBeNull();
    expect([row.duration_ms, row.width, row.height]).toEqual([null, null, null]);
    expect(row.transcoded).toBe(0);
    expect(mockedCreate).toHaveBeenCalledTimes(1);
    expect(row.vod_id).toBe(`vod_${id}`);
  });

  it("分片不齐：失败并提示重新上传", async () => {
    const { id } = stage("fast.mp4", { size: U.CHUNK_SIZE + 10 }); // 声明 2 片，实际只有 1 片且大小对不上
    const row = await run(new VodUploadProcessor(), id);
    expect(row.status).toBe("failed");
    expect(String(row.error)).toContain("分片不齐全");
  });

  it("合并出来的原片哈希与上传时声明的不一致：失败提示校验失败，不入库", async () => {
    const { id } = stage("fast.mp4", { sha256: "0".repeat(64) });
    const row = await run(new VodUploadProcessor(), id);
    expect(row.status).toBe("failed");
    expect(String(row.error)).toContain("校验失败");
    expect(mockedCreate).not.toHaveBeenCalled();
    // 校验失败的这次上传文件已被清掉（不留占磁盘的残片）
    expect(fs.existsSync(F.partDir(id))).toBe(false);
    expect(fs.existsSync(F.fileDir(id))).toBe(false);
  });

  it("兜底查重：处理时发现另一个活跃 / 已入库的视频同哈希 → 失败提示已经上传过", async () => {
    const buf = fs.readFileSync(S("fast.mp4"));
    const sha = createHash("sha256").update(buf).digest("hex");
    db.rows.set("vu_existing0000000001", { id: "vu_existing0000000001", sha256: sha, status: "ready" });
    const { id } = stage("fast.mp4", { sha256: sha });
    const row = await run(new VodUploadProcessor(), id);
    expect(row.status).toBe("failed");
    expect(String(row.error)).toContain("已经上传过");
    expect(mockedCreate).not.toHaveBeenCalled();
    // 只删除这次重复上传的文件；已有的那条视频记录和文件不受影响
    expect(fs.existsSync(F.partDir(id))).toBe(false);
    expect(fs.existsSync(F.fileDir(id))).toBe(false);
    expect(db.rows.get("vu_existing0000000001")?.status).toBe("ready");
  });

  // 这一条要跑三轮处理（拒绝转码 → 重新封装 → 真转码），真实 ffmpeg 要起五六次：机器忙的时候 5 秒不够，单独放宽
  it("后台关闭自动转换：需要转码的文件失败并说明怎么办；改回自动后重试成功", async () => {
    biz.cfg = { vod_upload_transcode: "off" };
    const { id } = stage("clip.avi");
    const row = await run(new VodUploadProcessor(), id);
    expect(row.status).toBe("failed");
    expect(String(row.error)).toContain("关闭自动转换");
    // 关闭自动转换不影响「只重新封装」
    const mkv = stage("clip.mkv");
    expect((await run(new VodUploadProcessor(), mkv.id)).status).toBe("ready");
    // 重试：原片还在 → 改回自动 → 处理成功
    biz.cfg = { vod_upload_transcode: "auto" };
    Object.assign(rowOf(id), { status: "processing", error: null });
    const again = await run(new VodUploadProcessor(), id);
    expect(again.status).toBe("ready");
    expect(again.transcoded).toBe(1);
  }, 30_000);

  it("重启续跑 ①：原片已合并、还没出成品 → 接着探测并产出成品", async () => {
    const { id, buf } = stage("fast.mp4");
    // 模拟「合并刚做完就被打断」：分片没了、原片在、状态停在处理中
    fs.rmSync(F.partDir(id), { recursive: true, force: true });
    fs.mkdirSync(F.fileDir(id), { recursive: true });
    fs.writeFileSync(F.sourcePath(id, "mp4"), buf);
    Object.assign(rowOf(id), { status: "processing" });
    const row = await run(new VodUploadProcessor(), id);
    expect(row.status).toBe("ready");
    expect(fs.readFileSync(outPath(id, row)).equals(buf)).toBe(true);
    expect(mockedCreate).toHaveBeenCalledTimes(1);
  });

  it("重启续跑 ②：成品已做出来、还没入库 → 直接入库，不重做", async () => {
    const { id, buf } = stage("fast.mp4");
    fs.rmSync(F.partDir(id), { recursive: true, force: true });
    fs.mkdirSync(F.fileDir(id), { recursive: true });
    fs.writeFileSync(F.outputPath(id, ".mp4"), buf);
    const before = fs.statSync(F.outputPath(id, ".mp4")).mtimeMs;
    Object.assign(rowOf(id), { status: "processing" });
    const row = await run(new VodUploadProcessor(), id);
    expect(row.status).toBe("ready");
    expect(fs.statSync(outPath(id, row)).mtimeMs).toBe(before);
    expect(mockedCreate).toHaveBeenCalledTimes(1);
  });

  it("入库后、回写之前被打断：复用已经建好的影视条目（不会出现两条）", async () => {
    const { id, buf } = stage("fast.mp4");
    fs.rmSync(F.partDir(id), { recursive: true, force: true });
    fs.mkdirSync(F.fileDir(id), { recursive: true });
    fs.writeFileSync(F.outputPath(id, ".mp4"), buf);
    Object.assign(rowOf(id), { status: "processing", vod_id: `vod_${id}` });
    const row = await run(new VodUploadProcessor(), id);
    expect(row.status).toBe("ready");
    expect(mockedCreate).not.toHaveBeenCalled();
    expect(mockedUpdate).toHaveBeenCalledTimes(1);
    expect(mockedUpdate.mock.calls[0]![0]).toBe(`vod_${id}`);
  });

  it("处理前被取消（管理员删了）：不写库、不改状态", async () => {
    const { id } = stage("fast.mp4");
    const p = new VodUploadProcessor();
    p.enqueue(id);
    p.cancel(id); // 紧跟着取消：任务还没走到写库那一步
    await new Promise((r) => setTimeout(r, 300));
    expect(rowOf(id).status).toBe("merging");
    expect(mockedCreate).not.toHaveBeenCalled();
    // 分片原样留着（由删除流程去清）
    expect(fs.existsSync(F.partPath(id, 0))).toBe(true);
  });

  it("不是 merging / processing 的任务不会被动（比如已经入库的）", async () => {
    const { id } = stage("fast.mp4");
    Object.assign(rowOf(id), { status: "ready", vod_id: "vod_x" });
    new VodUploadProcessor().enqueue(id);
    await new Promise((r) => setTimeout(r, 200));
    expect(mockedCreate).not.toHaveBeenCalled();
    expect(fs.existsSync(F.partPath(id, 0))).toBe(true);
  });

  it("本地导入（local_import）：从只读导入目录复制源片处理入库；仅成功后按 delete_source 删除源文件", async () => {
    const buf = fs.readFileSync(S("fast.mp4"));
    const sha = createHash("sha256").update(buf).digest("hex");
    const { id } = stage("fast.mp4", {
      sha256: sha,
      source_type: "local_import",
      source_path: "sub/local-fast.mp4",
      delete_source: 1,
    });
    // 本地导入没有分片目录：只把源文件放进导入根
    fs.rmSync(F.partDir(id), { recursive: true, force: true });
    const importFile = path.join(tmp.dir, "import", "sub", "local-fast.mp4");
    fs.mkdirSync(path.dirname(importFile), { recursive: true });
    fs.writeFileSync(importFile, buf);

    const row = await run(new VodUploadProcessor(), id);
    expect(row.status).toBe("ready");
    expect(row.sha256).toBe(sha);
    const out = outPath(id, row);
    expect(fs.readFileSync(out).equals(buf)).toBe(true);
    expect(mockedCreate).toHaveBeenCalledTimes(1);
    // 处理成功 ready 且 delete_source=1：复制到视频库后删除导入源文件
    expect(fs.existsSync(importFile)).toBe(false);
    // 成品已改名成 video.mp4，files/<id> 里不留临时副本
    expect(fs.readdirSync(F.fileDir(id))).toEqual(["video.mp4"]);
  });
});
