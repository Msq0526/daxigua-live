import { createHash } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/**
 * 后台上传视频的浏览器端逻辑：
 *   - 分片规划、缺哪些片、扩展名 / 大小校验、哪些失败值得重试
 *   - 上传编排（用假的 XMLHttpRequest 代替网络）：续传只补缺的片、暂停、失败重试、不可重试的错误直接停
 */
const api = vi.hoisted(() => ({ get: vi.fn(), post: vi.fn() }));

vi.mock("./api", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./api")>()),
  get: api.get,
  post: api.post,
  API_BASE: "",
}));

import { ApiError } from "./api";
import {
  UploadPaused,
  VodUploader,
  extOf,
  formatSize,
  isAllowedVideo,
  missingIndexes,
  planChunks,
  shouldRetry,
  validatePick,
  type VodUploadSettings,
} from "./vod-uploader";

const SETTINGS: VodUploadSettings = {
  maxBytes: 5120 * 1024 * 1024,
  chunkSize: 8,
  allowExts: ["mp4", "mkv", "mov"],
  policy: "auto",
  freeBytes: null,
};

describe("分片规划", () => {
  it("按分片大小依次排，最后一片可能不满", () => {
    expect(planChunks(20, 8)).toEqual([
      { index: 0, start: 0, end: 8 },
      { index: 1, start: 8, end: 16 },
      { index: 2, start: 16, end: 20 },
    ]);
    expect(planChunks(8, 8)).toEqual([{ index: 0, start: 0, end: 8 }]);
    expect(planChunks(0, 8)).toEqual([]);
    // 分片大小异常（0 / 负数）按 1 字节算，不会死循环；小数向下取整
    expect(planChunks(3, 0).at(-1)?.end).toBe(3);
    expect(planChunks(3, 2.7)).toEqual([
      { index: 0, start: 0, end: 2 },
      { index: 1, start: 2, end: 3 },
    ]);
  });

  it("缺哪些片：已收到的跳过，越界的序号忽略", () => {
    expect(missingIndexes([0, 2], 4)).toEqual([1, 3]);
    expect(missingIndexes([], 2)).toEqual([0, 1]);
    expect(missingIndexes([5, 9], 2)).toEqual([0, 1]);
    expect(missingIndexes([1, 0], 2)).toEqual([]);
  });
});

describe("选文件时的校验", () => {
  it("扩展名：大小写不敏感，取文件名最后一段，没有扩展名 / 以点开头的算没有", () => {
    expect(extOf("Movie.MKV")).toBe("mkv");
    expect(extOf("a.b.mp4")).toBe("mp4");
    expect(extOf("C:\\videos\\clip.mov")).toBe("mov");
    expect(extOf("/tmp/x/clip.webm")).toBe("webm");
    expect(extOf("noext")).toBe("");
    expect(extOf(".hidden")).toBe("");
    expect(extOf("trailing.")).toBe("");
    expect(isAllowedVideo("A.mkv", SETTINGS.allowExts)).toBe(true);
    expect(isAllowedVideo("A.MP4", SETTINGS.allowExts)).toBe(true);
    expect(isAllowedVideo("A.exe", SETTINGS.allowExts)).toBe(false);
    expect(isAllowedVideo("A", SETTINGS.allowExts)).toBe(false);
  });

  it("格式不对 / 空文件 / 超限 都给出原因，能传的返回空串", () => {
    expect(validatePick({ name: "a.txt", size: 10 }, SETTINGS)).toContain("不支持的格式 .txt");
    expect(validatePick({ name: "a.mp4", size: 0 }, SETTINGS)).toBe("文件是空的");
    expect(validatePick({ name: "a.mp4", size: SETTINGS.maxBytes + 1 }, SETTINGS)).toContain("超过单个上限");
    expect(validatePick({ name: "a.mp4", size: SETTINGS.maxBytes }, SETTINGS)).toBe("");
    expect(validatePick({ name: "a.mkv", size: 10 }, SETTINGS)).toBe("");
  });

  it("大小展示", () => {
    expect(formatSize(0)).toBe("0B");
    expect(formatSize(512)).toBe("512B");
    expect(formatSize(20 * 1024 * 1024)).toBe("20MB");
    expect(formatSize(5 * 1024 ** 3)).toBe("5.0GB");
  });
});

describe("哪些失败值得重试", () => {
  it("网络中断 / 限流 / 服务端临时故障可以；参数不对、任务没了、冲突不行", () => {
    for (const code of [0, 408, 429, 4001, 500, 502, 503, 5000]) {
      expect(shouldRetry(new ApiError(code, "x"))).toBe(true);
    }
    for (const code of [401, 403, 404, 409, 2002, 1001, 2001]) {
      expect(shouldRetry(new ApiError(code, "x"))).toBe(false);
    }
    expect(shouldRetry(new Error("x"))).toBe(false);
    expect(shouldRetry(null)).toBe(false);
  });
});

/* ---------------- 上传编排（假 XHR） ---------------- */

interface Sent {
  uploadId: string;
  index: number;
  bytes: number;
}

class FakeXHR {
  static sent: Sent[] = [];
  /** 每一片发出后怎么应答；可以改它来模拟失败、暂停 */
  static respond: (xhr: FakeXHR, chunk: Sent) => void = (xhr) => xhr.reply(200, { code: 0, data: {} });
  upload: { onprogress: ((ev: { lengthComputable: boolean; loaded: number }) => void) | null } = { onprogress: null };
  onload: (() => void) | null = null;
  onerror: (() => void) | null = null;
  onabort: (() => void) | null = null;
  ontimeout: (() => void) | null = null;
  status = 0;
  responseText = "";
  withCredentials = false;
  timeout = 0;
  private chunk: Sent | null = null;

  open(_method: string, url: string) {
    const u = new URL(url, "http://site");
    this.chunk = { uploadId: u.searchParams.get("uploadId") ?? "", index: Number(u.searchParams.get("index")), bytes: 0 };
  }
  setRequestHeader() {}
  send(blob: Blob) {
    const chunk = { ...this.chunk!, bytes: blob.size };
    FakeXHR.sent.push(chunk);
    queueMicrotask(() => FakeXHR.respond(this, chunk));
  }
  abort() {
    this.onabort?.();
  }
  reply(status: number, body: unknown) {
    this.status = status;
    this.responseText = JSON.stringify(body);
    this.onload?.();
  }
}

const sha256Of = (data: Uint8Array | number): string =>
  createHash("sha256").update(typeof data === "number" ? Buffer.alloc(data) : data).digest("hex");

const fakeFile = (size: number, name = "clip.mp4", bytes?: Uint8Array): File => {
  const data = bytes ?? new Uint8Array(size);
  return {
    name,
    size,
    type: "video/mp4",
    slice: (s: number, e: number) => {
      const part = data.slice(s, e);
      return { size: part.length, arrayBuffer: async () => part.buffer };
    },
  } as unknown as File;
};

function sentIndexes() {
  return FakeXHR.sent.map((c) => c.index);
}

beforeEach(() => {
  FakeXHR.sent = [];
  FakeXHR.respond = (xhr) => xhr.reply(200, { code: 0, data: {} });
  vi.stubGlobal("XMLHttpRequest", FakeXHR);
  api.post.mockReset();
  api.get.mockReset();
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

describe("VodUploader", () => {
  it("正常流程：init → 逐片 PUT → complete，进度从 0 到 100%", async () => {
    api.post.mockResolvedValueOnce({ id: "vu_abc", chunkSize: 8, received: [], resumed: false });
    api.post.mockResolvedValue({ id: "vu_abc", status: "merging" });
    const stages: string[] = [];
    const progress: Array<[number, number]> = [];
    const inits: unknown[] = [];
    const up = new VodUploader(
      fakeFile(20),
      { title: "标题", category: "电影", tagIds: ["t1"] },
      {
        onStage: (s) => stages.push(s),
        onProgress: (a, b) => progress.push([a, b]),
        onInit: (i) => inits.push(i),
      },
      { concurrency: 1 },
    );
    const r = await up.start(SETTINGS);
    expect(r).toEqual({ uploadId: "vu_abc" });
    expect(up.id).toBe("vu_abc");
    expect(sentIndexes()).toEqual([0, 1, 2]);
    expect(FakeXHR.sent.every((c) => c.uploadId === "vu_abc")).toBe(true);
    expect(FakeXHR.sent.map((c) => c.bytes)).toEqual([8, 8, 4]);
    // init 带上了文件信息、文件哈希和本批次的分类 / 标签
    expect(api.post.mock.calls[0]).toEqual([
      "/admin/vod-upload/init",
      {
        fileName: "clip.mp4",
        size: 20,
        sha256: sha256Of(20),
        mime: "video/mp4",
        title: "标题",
        category: "电影",
        tagIds: ["t1"],
      },
    ]);
    expect(api.post.mock.calls[1]).toEqual(["/admin/vod-upload/complete", { id: "vu_abc" }]);
    expect(inits).toEqual([{ uploadId: "vu_abc", resumed: false }]);
    expect(stages).toEqual(["preparing", "uploading", "completing", "done"]);
    // 每确认一片报一次进度
    expect(progress).toEqual([
      [8, 20],
      [16, 20],
      [20, 20],
    ]);
  });

  it("刷新后按 uploadId 续传：只查 status 补缺片，不重新算哈希也不调 init", async () => {
    api.get.mockResolvedValueOnce({ id: "vu_abc", status: "uploading", received: [0], chunkSize: 8, total: 20 });
    api.post.mockResolvedValue({ id: "vu_abc", status: "merging" });
    const hashProgress = vi.fn();
    const stages: string[] = [];
    const up = new VodUploader(
      fakeFile(20),
      { title: "标题", category: "电影", tagIds: [] },
      { onHashProgress: hashProgress, onStage: (s) => stages.push(s) },
      { concurrency: 1 },
    );
    const r = await up.resume("vu_abc", SETTINGS);
    expect(r).toEqual({ uploadId: "vu_abc" });
    expect(api.get).toHaveBeenCalledWith("/admin/vod-upload/status?uploadId=vu_abc");
    expect(sentIndexes()).toEqual([1, 2]);
    expect(api.post.mock.calls).toEqual([["/admin/vod-upload/complete", { id: "vu_abc" }]]);
    expect(hashProgress).not.toHaveBeenCalled();
    expect(stages).toEqual(["preparing", "uploading", "completing", "done"]);
  });

  it("续传：服务端说第 0、2 片已收到，就只补第 1 片，进度从已收到的算起", async () => {
    api.post.mockResolvedValueOnce({ id: "vu_abc", chunkSize: 8, received: [0, 2], resumed: true });
    api.post.mockResolvedValue({ id: "vu_abc", status: "merging" });
    const progress: number[] = [];
    const inits: boolean[] = [];
    const up = new VodUploader(
      fakeFile(20),
      { title: "标题", category: "电影", tagIds: [] },
      {
        onProgress: (a) => progress.push(a),
        onInit: (i) => inits.push(i.resumed),
      },
      { concurrency: 1 },
    );
    await up.start(SETTINGS);
    expect(sentIndexes()).toEqual([1]);
    expect(inits).toEqual([true]);
    // 进度里没有第 0、2 片的位置：从 16 字节起算，补完第 1 片直接到 20（只回报了这一次）
    expect(progress).toEqual([20]);
  });

  it("暂停：在传的片被掐掉，不上报 complete，状态是 paused（不是 failed）", async () => {
    let uploader: VodUploader | null = null;
    FakeXHR.respond = (_xhr, chunk) => {
      // 第一片还在路上时用户点了暂停
      if (chunk.index === 0) uploader!.pause();
    };
    api.post.mockResolvedValueOnce({ id: "vu_abc", chunkSize: 8, received: [], resumed: false });
    const stages: string[] = [];
    uploader = new VodUploader(
      fakeFile(20),
      { title: "标题", category: "电影", tagIds: [] },
      { onStage: (s) => stages.push(s) },
      { concurrency: 1 },
    );
    await expect(uploader.start(SETTINGS)).rejects.toBeInstanceOf(UploadPaused);
    expect(stages.at(-1)).toBe("paused");
    expect(api.post).toHaveBeenCalledTimes(1);
  });

  it("网络错误会重试，重试成功就继续", async () => {
    vi.useFakeTimers();
    let tries = 0;
    FakeXHR.respond = (xhr, chunk) => {
      if (chunk.index === 0 && tries++ === 0) {
        xhr.onerror?.();
        return;
      }
      xhr.reply(200, { code: 0, data: {} });
    };
    api.post.mockResolvedValueOnce({ id: "vu_abc", chunkSize: 8, received: [], resumed: false });
    api.post.mockResolvedValue({ id: "vu_abc", status: "merging" });
    const up = new VodUploader(fakeFile(16), { title: "t", category: "电影", tagIds: [] }, {}, { concurrency: 1 });
    const p = up.start(SETTINGS);
    await vi.advanceTimersByTimeAsync(10_000);
    await expect(p).resolves.toEqual({ uploadId: "vu_abc" });
    expect(sentIndexes()).toEqual([0, 0, 1]);
  });

  it("不可重试的错误（任务已不存在）直接停，后面的片不再发", async () => {
    FakeXHR.respond = (xhr, chunk) => {
      if (chunk.index === 1) xhr.reply(404, { code: 404, message: "上传任务不存在或已结束" });
      else xhr.reply(200, { code: 0, data: {} });
    };
    api.post.mockResolvedValueOnce({ id: "vu_abc", chunkSize: 8, received: [], resumed: false });
    const stages: string[] = [];
    const up = new VodUploader(
      fakeFile(24),
      { title: "t", category: "电影", tagIds: [] },
      { onStage: (s) => stages.push(s) },
      { concurrency: 1 },
    );
    await expect(up.start(SETTINGS)).rejects.toMatchObject({ code: 404, message: "上传任务不存在或已结束" });
    expect(sentIndexes()).toEqual([0, 1]);
    expect(stages.at(-1)).toBe("failed");
    // 没有调 complete
    expect(api.post).toHaveBeenCalledTimes(1);
  });

  it("init 被拒（格式 / 超限）：不发任何分片", async () => {
    api.post.mockRejectedValueOnce(new ApiError(2002, "单个视频不能超过 5.0GB"));
    const up = new VodUploader(fakeFile(20), { title: "t", category: "电影", tagIds: [] }, {}, { concurrency: 1 });
    await expect(up.start(SETTINGS)).rejects.toMatchObject({ code: 2002 });
    expect(FakeXHR.sent).toEqual([]);
  });

  it("上传前先算哈希：init 带文件内容的 sha256，哈希进度单独回调", async () => {
    const data = Uint8Array.from({ length: 20 }, (_, i) => i + 1);
    api.post.mockResolvedValueOnce({ id: "vu_abc", chunkSize: 8, received: [], resumed: false });
    api.post.mockResolvedValue({ id: "vu_abc", status: "merging" });
    const hashProgress: Array<[number, number]> = [];
    const up = new VodUploader(
      fakeFile(20, "clip.mp4", data),
      { title: "t", category: "电影", tagIds: [] },
      { onHashProgress: (a, b) => hashProgress.push([a, b]) },
      { concurrency: 1 },
    );
    await up.start(SETTINGS);
    expect(api.post.mock.calls[0]![1]).toMatchObject({ sha256: sha256Of(data) });
    expect(hashProgress).toEqual([[20, 20]]);
  });

  it("重复视频（init 返回 409）：直接失败并带出提示，一个分片都不发", async () => {
    api.post.mockRejectedValueOnce(new ApiError(409, "该视频已经上传过，无需重复上传"));
    const stages: string[] = [];
    const up = new VodUploader(
      fakeFile(20),
      { title: "t", category: "电影", tagIds: [] },
      { onStage: (s) => stages.push(s) },
      { concurrency: 1 },
    );
    await expect(up.start(SETTINGS)).rejects.toMatchObject({ code: 409, message: "该视频已经上传过，无需重复上传" });
    expect(FakeXHR.sent).toEqual([]);
    expect(stages.at(-1)).toBe("failed");
  });
});
