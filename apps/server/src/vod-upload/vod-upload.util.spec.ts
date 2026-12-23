import fs from "fs";
import os from "os";
import path from "path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
/**
 * 后台上传视频的纯函数（vod-upload.util.ts）单测：
 *   - 扩展名 / 文件名 / 分片规划 / 展示用格式化
 *   - ffprobe 输出解析、MP4「索引在前」判断
 *   - 处理决策：什么时候原样保留、只重新封装、只转音频、转码、直接报错
 *   - ffmpeg 参数
 *   - 可执行文件在不在（binaryExists）
 * mock ../config/config（只看 ffmpeg / ffprobe 路径与 VOD_DIR）。
 */
const cfg = vi.hoisted(() => ({ ffmpegPath: "ffmpeg", ffprobePath: "", vodDir: "./videos", jwtSecret: "ut-secret" }));

vi.mock("../config/config", () => ({ config: cfg, isProduction: false }));

import {
  ALLOWED_EXTS,
  CHUNK_SIZE,
  baseNameOf,
  binaryExists,
  chunkCount,
  chunkExpectedSize,
  decideAction,
  extOf,
  ffprobeBin,
  formatDuration,
  formatSize,
  groupDuplicateUploads,
  isAllowedExt,
  isFaststart,
  normalizeTranscodePolicy,
  outExtOf,
  parseOutTimeSeconds,
  parseProbe,
  remuxArgs,
  remuxAudioArgs,
  thumbnailArgs,
  titleOf,
  transcodeArgs,
  type ProbeInfo,
  type UploadDedupCandidate,
} from "./vod-upload.util";

describe("文件名 / 扩展名 / 分片", () => {
  it("扩展名：大小写不敏感，取最后一段；没有扩展名返回空串", () => {
    expect(extOf("Movie.MP4")).toBe("mp4");
    expect(extOf("a.b.mkv")).toBe("mkv");
    expect(extOf("noext")).toBe("");
    expect(extOf("")).toBe("");
  });

  it("允许的格式：常见视频容器，不含图片 / 文本 / 可执行", () => {
    for (const e of ["mp4", "mov", "mkv", "avi", "flv", "webm", "ts"]) expect(isAllowedExt(e)).toBe(true);
    for (const e of ["jpg", "txt", "exe", "html", "m3u8", ""]) expect(isAllowedExt(e)).toBe(false);
    expect([...ALLOWED_EXTS].every((e) => /^[a-z0-9]+$/.test(e))).toBe(true);
  });

  it("文件名只留最后一段（带路径的输入不会把路径带到服务端），默认标题去掉扩展名", () => {
    expect(baseNameOf("C:\\Users\\me\\Desktop\\片名.mp4")).toBe("片名.mp4");
    expect(baseNameOf("/home/me/片名.mp4")).toBe("片名.mp4");
    expect(titleOf("片名.mkv")).toBe("片名");
    expect(titleOf("a.b.mp4")).toBe("a.b");
    expect(titleOf("")).toBe("");
  });

  it("分片：总数向上取整，最后一片可能不满；越界返回 -1", () => {
    expect(CHUNK_SIZE).toBeLessThan(30 * 1024 * 1024); // 反向代理的请求体上限
    expect(chunkCount(1)).toBe(1);
    expect(chunkCount(CHUNK_SIZE)).toBe(1);
    expect(chunkCount(CHUNK_SIZE + 1)).toBe(2);
    expect(chunkCount(0)).toBe(0);
    expect(chunkExpectedSize(CHUNK_SIZE * 2 + 100, 0)).toBe(CHUNK_SIZE);
    expect(chunkExpectedSize(CHUNK_SIZE * 2 + 100, 1)).toBe(CHUNK_SIZE);
    expect(chunkExpectedSize(CHUNK_SIZE * 2 + 100, 2)).toBe(100);
    expect(chunkExpectedSize(CHUNK_SIZE * 2 + 100, 3)).toBe(-1);
    expect(chunkExpectedSize(100, -1)).toBe(-1);
    expect(chunkExpectedSize(100, 1.5)).toBe(-1);
  });

  it("展示用：大小 / 时长", () => {
    expect(formatSize(5 * 1024 * 1024 * 1024)).toBe("5.0GB");
    expect(formatSize(20 * 1024 * 1024)).toBe("20MB");
    expect(formatSize(10)).toBe("1KB");
    expect(formatDuration(0)).toBe("0:00");
    expect(formatDuration(65_400)).toBe("1:05");
    expect(formatDuration(3_661_000)).toBe("1:01:01");
  });

  it("ffprobe 路径：配置了用配置的；没配就取 ffmpeg 同目录下的 ffprobe（裸命令名走 PATH）", () => {
    cfg.ffmpegPath = "ffmpeg";
    cfg.ffprobePath = "";
    expect(ffprobeBin()).toBe("ffprobe");
    cfg.ffmpegPath = "/usr/local/bin/ffmpeg";
    expect(ffprobeBin().replace(/\\/g, "/")).toBe("/usr/local/bin/ffprobe");
    cfg.ffprobePath = "/opt/ffprobe";
    expect(ffprobeBin()).toBe("/opt/ffprobe");
    cfg.ffmpegPath = "ffmpeg";
    cfg.ffprobePath = "";
  });

  it("后台的策略配置：留空 / 写错都按 auto，只有明确的 off 才是不转换", () => {
    expect(normalizeTranscodePolicy("auto")).toBe("auto");
    expect(normalizeTranscodePolicy("")).toBe("auto");
    expect(normalizeTranscodePolicy(undefined)).toBe("auto");
    expect(normalizeTranscodePolicy("OFF")).toBe("off");
  });
});

describe("可执行文件在不在（binaryExists）：spawn 报 ENOENT 之后靠它分清「没装」和「没启动起来」", () => {
  // 真实的临时目录当 PATH 里的目录；只要求文件存在，不要求可执行
  let dir: string;
  let emptyDir: string;
  beforeAll(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "vod-upload-bin-"));
    fs.writeFileSync(path.join(dir, "ffprobe"), "");
    emptyDir = fs.mkdtempSync(path.join(os.tmpdir(), "vod-upload-bin-empty-"));
  });
  afterAll(() => {
    fs.rmSync(dir, { recursive: true, force: true });
    fs.rmSync(emptyDir, { recursive: true, force: true });
  });

  it("带路径的：只看这个路径本身——在 → true，不在 → false（不会去 PATH 里找同名的）", async () => {
    expect(await binaryExists(path.join(dir, "ffprobe"), dir)).toBe(true);
    expect(await binaryExists(path.join(emptyDir, "ffprobe"), dir)).toBe(false);
    expect(await binaryExists(path.join(dir, "no-such-dir", "ffprobe"))).toBe(false);
    // 相对路径同理：按当前目录算
    expect(await binaryExists(path.relative(process.cwd(), path.join(dir, "ffprobe")))).toBe(true);
  });

  it("裸命令名：到 PATH 的各个目录里找——找得到 → true，找不到 → false", async () => {
    expect(await binaryExists("ffprobe", dir)).toBe(true);
    expect(await binaryExists("ffprobe", emptyDir)).toBe(false);
    expect(await binaryExists("ffprobe", [emptyDir, dir].join(path.delimiter))).toBe(true);
    expect(await binaryExists("ffmpeg", dir)).toBe(false);
  });

  it("PATH 里有空目录项：跳过，不影响其它目录；只有空目录项 → false", async () => {
    expect(await binaryExists("ffprobe", ["", dir, ""].join(path.delimiter))).toBe(true);
    expect(await binaryExists("ffprobe", [emptyDir, "", ""].join(path.delimiter))).toBe(false);
    expect(await binaryExists("ffprobe", path.delimiter)).toBe(false);
    expect(await binaryExists("ffprobe", "")).toBe(false);
  });

  it("名字是空的 → false", async () => {
    expect(await binaryExists("", dir)).toBe(false);
    expect(await binaryExists("   ", dir)).toBe(false);
  });

  it("Windows 上 spawn 会补扩展名：目录里只有 ffmpeg.exe 也算在（其它平台不补，不算）", async () => {
    const exeDir = fs.mkdtempSync(path.join(os.tmpdir(), "vod-upload-bin-exe-"));
    try {
      fs.writeFileSync(path.join(exeDir, "ffmpeg.exe"), "");
      expect(await binaryExists("ffmpeg", exeDir)).toBe(process.platform === "win32");
      // 已经带了扩展名的照常判断
      expect(await binaryExists(path.join(exeDir, "ffmpeg.exe"))).toBe(true);
    } finally {
      fs.rmSync(exeDir, { recursive: true, force: true });
    }
  });
});

/** 造一个 MP4 顶层盒子（4 字节长度 + 4 字节类型 + 内容） */
function box(type: string, payload = 0): Buffer {
  const b = Buffer.alloc(8 + payload);
  b.writeUInt32BE(8 + payload, 0);
  b.write(type, 4, "latin1");
  return b;
}

describe("ffprobe 输出解析", () => {
  const probeJson = {
    streams: [
      { codec_type: "video", codec_name: "h264", width: 1920, height: 1080, pix_fmt: "yuv420p" },
      { codec_type: "audio", codec_name: "aac" },
    ],
    format: { format_name: "mov,mp4,m4a,3gp,3g2,mj2", duration: "5423.125" },
  };

  it("取视频 / 音频编码、像素格式、分辨率、时长、容器类型", () => {
    expect(parseProbe(probeJson)).toEqual({
      vcodec: "h264",
      acodec: "aac",
      width: 1920,
      height: 1080,
      durationMs: 5_423_125,
      pixFmt: "yuv420p",
      mp4Like: true,
      webm: false,
    });
    expect(parseProbe({ streams: [], format: { format_name: "matroska,webm" } })).toMatchObject({ mp4Like: false, webm: true });
    expect(parseProbe({ streams: [], format: { format_name: "matroska" } })).toMatchObject({ mp4Like: false, webm: false });
  });

  it("MKV 里内嵌的封面图会被当成视频流：跳过 attached_pic，取真正的视频流", () => {
    const info = parseProbe({
      streams: [
        { codec_type: "video", codec_name: "mjpeg", width: 500, height: 750, disposition: { attached_pic: 1 } },
        { codec_type: "video", codec_name: "h264", width: 1280, height: 720 },
        { codec_type: "audio", codec_name: "ac3" },
      ],
      format: { format_name: "matroska" },
    });
    expect(info).toMatchObject({ vcodec: "h264", width: 1280, height: 720, acodec: "ac3" });
  });

  it("没有视频流 / 没有音频流 / 没有时长：对应字段是空串或 0；输入不是对象返回 null", () => {
    expect(parseProbe({ streams: [{ codec_type: "audio", codec_name: "aac" }], format: {} })).toMatchObject({ vcodec: "", acodec: "aac", durationMs: 0 });
    expect(parseProbe({ streams: [{ codec_type: "video", codec_name: "h264" }], format: { duration: "N/A" } })).toMatchObject({ acodec: "", durationMs: 0 });
    expect(parseProbe(null)).toBeNull();
    expect(parseProbe({})).toBeNull();
  });
});

describe("MP4 索引是否在前（moov 在 mdat 之前）", () => {
  it("moov 在前 → 是；mdat 在前 / moov 在很后面 → 不是", () => {
    expect(isFaststart(Buffer.concat([box("ftyp", 8), box("moov", 4), box("mdat", 4)]))).toBe(true);
    expect(isFaststart(Buffer.concat([box("ftyp", 8), box("free", 16), box("moov", 4)]))).toBe(true);
    expect(isFaststart(Buffer.concat([box("ftyp", 8), box("mdat", 4), box("moov", 4)]))).toBe(false);
    expect(isFaststart(Buffer.concat([box("ftyp", 8), box("mdat", 200 * 1024)]))).toBe(false);
  });

  it("空文件 / 残缺内容不算", () => {
    expect(isFaststart(Buffer.alloc(0))).toBe(false);
    expect(isFaststart(Buffer.from("not an mp4 file at all"))).toBe(false);
  });
});

describe("处理决策", () => {
  const h264 = (over: Partial<ProbeInfo> = {}): ProbeInfo => ({
    vcodec: "h264",
    acodec: "aac",
    width: 1920,
    height: 1080,
    durationMs: 1000,
    pixFmt: "yuv420p",
    mp4Like: true,
    webm: false,
    ...over,
  });

  it("MP4（H.264 + AAC）且索引在前 → 原样保留", () => {
    expect(decideAction(h264(), "auto", true)).toEqual({ action: "keep" });
    expect(decideAction(h264({ acodec: "" }), "auto", true)).toEqual({ action: "keep" });
    expect(decideAction(h264({ acodec: "mp3" }), "auto", true)).toEqual({ action: "keep" });
    // 探测结果里没带像素格式的（老版本 ffprobe）：按能播处理
    expect(decideAction(h264({ pixFmt: "" }), "auto", true)).toEqual({ action: "keep" });
  });

  it("H.264 但浏览器解不了的像素格式（10 位 / 4:2:2）→ 转码", () => {
    expect(decideAction(h264({ pixFmt: "yuv420p10le" }), "auto", true)).toEqual({ action: "transcode" });
    expect(decideAction(h264({ pixFmt: "yuv422p" }), "auto", true)).toEqual({ action: "transcode" });
    expect(decideAction(h264({ pixFmt: "yuvj420p" }), "auto", true)).toEqual({ action: "keep" });
  });

  it("H.264 + AAC，但在 MKV / FLV / AVI 里，或 MP4 的索引在文件尾 → 只重新封装（不重新编码）", () => {
    expect(decideAction(h264({ mp4Like: false }), "auto", false)).toEqual({ action: "remux" });
    expect(decideAction(h264(), "auto", false)).toEqual({ action: "remux" });
    // 关闭自动转换时照样允许：重新封装不是重新编码
    expect(decideAction(h264({ mp4Like: false }), "off", false)).toEqual({ action: "remux" });
  });

  it("H.264 + 不兼容的音频（AC3 / DTS）→ 视频不动，只转音频；关闭自动转换时报错", () => {
    expect(decideAction(h264({ acodec: "ac3", mp4Like: false }), "auto", false)).toEqual({ action: "remux-audio" });
    const off = decideAction(h264({ acodec: "ac3", mp4Like: false }), "off", false);
    expect("error" in off).toBe(true);
  });

  it("WebM（VP8 / VP9 / AV1）→ 原样保留", () => {
    for (const v of ["vp8", "vp9", "av1"]) {
      expect(decideAction(h264({ vcodec: v, acodec: "opus", mp4Like: false, webm: true }), "auto", false)).toEqual({
        action: "keep-webm",
      });
    }
    expect(outExtOf("keep-webm")).toBe(".webm");
    expect(outExtOf("keep")).toBe(".mp4");
  });

  it("MKV 里装的 H.264：ffprobe 对 MKV 和 WebM 报的容器名相同（webm = true），照样只重新封装，不能当成 WebM 去转码", () => {
    // 真实的 ffprobe 输出：MKV 的 format_name 是 "matroska,webm"
    expect(decideAction(h264({ mp4Like: false, webm: true }), "auto", false)).toEqual({ action: "remux" });
    expect(decideAction(h264({ mp4Like: false, webm: true }), "off", false)).toEqual({ action: "remux" });
    expect(decideAction(h264({ acodec: "ac3", mp4Like: false, webm: true }), "auto", false)).toEqual({ action: "remux-audio" });
    // 反过来：VP9 装在 MP4 里（不是 WebM 容器）→ 按不支持的格式转码
    expect(decideAction(h264({ vcodec: "vp9", acodec: "opus", mp4Like: true, webm: false }), "auto", true)).toEqual({
      action: "transcode",
    });
  });

  it("其它编码（HEVC / MPEG-4 / VP9 装在 MP4 里…）→ 转码；关闭自动转换时报错并说明原因", () => {
    expect(decideAction(h264({ vcodec: "hevc" }), "auto", true)).toEqual({ action: "transcode" });
    expect(decideAction(h264({ vcodec: "mpeg4" }), "auto", false)).toEqual({ action: "transcode" });
    const off = decideAction(h264({ vcodec: "hevc" }), "off", true);
    expect("error" in off).toBe(true);
    if ("error" in off) expect(off.error).toContain("hevc");
  });

  it("没有 ffprobe（探测不了）→ 原样保留，不转换", () => {
    expect(decideAction(null, "auto", false)).toEqual({ action: "keep" });
    expect(decideAction(null, "off", false)).toEqual({ action: "keep" });
  });
});

describe("ffmpeg 参数", () => {
  it("重新封装：不重新编码，只取第一路视频和音频，索引放到前面", () => {
    const a = remuxArgs("/in.mkv", "/out.tmp");
    expect(a).toContain("-c");
    expect(a[a.indexOf("-c") + 1]).toBe("copy");
    expect(a.slice(a.indexOf("-map"), a.indexOf("-map") + 4)).toEqual(["-map", "0:v:0", "-map", "0:a:0?"]);
    expect(a.slice(a.indexOf("-movflags"), a.indexOf("-movflags") + 2)).toEqual(["-movflags", "+faststart"]);
    expect(a[a.length - 1]).toBe("/out.tmp");
    expect(a).toContain("-nostdin");
    expect(a).toContain("-y");
  });

  it("只转音频：视频 copy、音频 aac", () => {
    const a = remuxAudioArgs("/in.mkv", "/out.tmp");
    expect(a[a.indexOf("-c:v") + 1]).toBe("copy");
    expect(a[a.indexOf("-c:a") + 1]).toBe("aac");
  });

  it("转码：H.264、最高 1080p、yuv420p、AAC、索引在前、输出进度", () => {
    const a = transcodeArgs("/in.avi", "/out.tmp");
    expect(a[a.indexOf("-c:v") + 1]).toBe("libx264");
    expect(a[a.indexOf("-pix_fmt") + 1]).toBe("yuv420p");
    expect(a[a.indexOf("-c:a") + 1]).toBe("aac");
    expect(a[a.indexOf("-progress") + 1]).toBe("pipe:1");
    // 滤镜里的逗号必须转义，否则会被当成滤镜之间的分隔符
    expect(a[a.indexOf("-vf") + 1]).toBe("scale=-2:min(1080\\,ih)");
    expect(a[a.length - 1]).toBe("/out.tmp");
  });

  it("封面：从第 1 秒截一帧、640 宽", () => {
    const a = thumbnailArgs("/v.mp4", "/c.jpg", 1);
    expect(a[a.indexOf("-ss") + 1]).toBe("1");
    expect(a[a.indexOf("-frames:v") + 1]).toBe("1");
    expect(a[a.indexOf("-vf") + 1]).toBe("scale=640:-2");
    expect(a[a.length - 1]).toBe("/c.jpg");
  });

  it("从 -progress 输出里取已处理时长（取最后一次）", () => {
    const text = "frame=10\nout_time=00:00:03.500000\nframe=20\nout_time=00:01:02.250000\nprogress=continue\n";
    expect(parseOutTimeSeconds(text)).toBe(62.25);
    expect(parseOutTimeSeconds("frame=1\n")).toBeNull();
    expect(parseOutTimeSeconds("")).toBeNull();
  });
});

describe("视频查重分组", () => {
  const item = (id: string, sha: string, over: Partial<UploadDedupCandidate> = {}): UploadDedupCandidate => ({
    id,
    title: `视频 ${id}`,
    fileName: `${id}.mp4`,
    category: "电影",
    size: 100,
    fileSize: 100,
    durationMs: 1000,
    status: "ready",
    vodId: `vod_${id}`,
    cover: null,
    playCount: 0,
    createdAt: 1000,
    sha256: sha,
    ...over,
  });

  it("只返回有 2 条以上同哈希的组；忽略空/非法哈希；保留项优先 ready、最早创建", () => {
    const h = "a".repeat(64);
    const h2 = "b".repeat(64);
    const groups = groupDuplicateUploads([
      item("p", h, { status: "processing", vodId: null, createdAt: 100 }),
      item("r1", h, { createdAt: 500 }),
      item("r2", h, { createdAt: 300 }),
      item("solo", h2),
      item("bad", "not-a-hash"),
      item("bad2", "not-a-hash"),
    ]);
    expect(groups).toHaveLength(1);
    expect(groups[0]!.sha256).toBe(h);
    expect(groups[0]!.items.map((x) => x.id)).toEqual(["r2", "r1", "p"]);
    expect(groups[0]!.keepId).toBe("r2");
  });

  it("没有重复时返回空数组", () => {
    expect(groupDuplicateUploads([item("a", "c".repeat(64)), item("b", "d".repeat(64))])).toEqual([]);
  });
});
