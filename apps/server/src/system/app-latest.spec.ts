import fs from "fs";
import os from "os";
import path from "path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { compareVersions, findLatestApk, parseApkVersion } from "./app-latest";

/**
 * 「检查更新」的服务端依据：/downloads/ 目录里实际存在的 dxg_v<版本>.apk，取版本最高的。
 * 用真实的临时目录和真实文件测（文件大小 / 修改时间要和磁盘上的一致），每个用例一个干净的目录。
 */
describe("parseApkVersion：从文件名解析版本号", () => {
  it("dxg_v<版本>.apk → 版本号（两段 / 三段 / 更多段都行）", () => {
    expect(parseApkVersion("dxg_v1.5.0.apk")).toBe("1.5.0");
    expect(parseApkVersion("dxg_v1.10.0.apk")).toBe("1.10.0");
    expect(parseApkVersion("dxg_v1.5.apk")).toBe("1.5");
    expect(parseApkVersion("dxg_v2.apk")).toBe("2");
    expect(parseApkVersion("dxg_v1.5.0.1.apk")).toBe("1.5.0.1");
  });

  it("不是安装包命名的文件：null", () => {
    const names = [
      "expo-go.apk",
      "app-release.apk",
      "dxg_v1.5.0.apk.part",
      "dxg_v1.5.0.apk.tmp",
      "dxg_v1.5.0.apk.bak",
      ".dxg_v9.9.9.apk.swp",
      ".apk-source-hash",
      "dxg_v.apk",
      "dxg_v1..5.0.apk",
      "dxg_v1.5.0-beta.apk",
      "dxg_vv1.5.0.apk",
      // 大小写不认：下载地址按版本号重新拼，Linux 上必须和真实文件名逐字符一致
      "DXG_V1.5.0.APK",
      "dxg_v1.5.0.zip",
      "",
    ];
    for (const name of names) expect(parseApkVersion(name), name).toBeNull();
  });
});

describe("compareVersions：点分数字版本比较", () => {
  it("逐段按数值比较：1.10.0 > 1.9.0（不是字符串比较）", () => {
    expect(compareVersions("1.10.0", "1.9.0")).toBe(1);
    expect(compareVersions("1.9.0", "1.10.0")).toBe(-1);
    expect(compareVersions("2.0", "1.99.99")).toBe(1);
    expect(compareVersions("1.5.1", "1.5.0")).toBe(1);
  });

  it("完全相同返回 0；只是前导零不同也算相同", () => {
    expect(compareVersions("1.5.0", "1.5.0")).toBe(0);
    expect(compareVersions("1.05.0", "1.5.0")).toBe(0);
  });

  it("段数不同：缺的段按 0 算（1.5 等于 1.5.0；1.5.1 大于 1.5）", () => {
    expect(compareVersions("1.5", "1.5.0")).toBe(0);
    expect(compareVersions("1.5.0", "1.5")).toBe(0);
    expect(compareVersions("1.5.0.0", "1.5")).toBe(0);
    expect(compareVersions("1.5.1", "1.5")).toBe(1);
    expect(compareVersions("1.4.9", "1.5")).toBe(-1);
  });

  it("认不出的段 / 负数按 0 处理：对任何输入都不抛错", () => {
    expect(compareVersions("", "0")).toBe(0);
    expect(compareVersions("abc", "0.0.1")).toBe(-1);
    expect(compareVersions("1.x", "1.0.1")).toBe(-1);
    expect(compareVersions("1.5", "1.-2")).toBe(1);
  });

  it("反对称：a 与 b 互换，比较结果符号相反", () => {
    const versions = ["1.2.0", "1.4.0", "1.5", "1.5.0", "1.9.0", "1.10.0", "2.0.0"];
    for (const a of versions) {
      for (const b of versions) {
        // 两个符号相加恒为 0（相等时两边都是 0；不直接比 -Math.sign(...) 是为了避开 -0）
        expect(Math.sign(compareVersions(a, b)) + Math.sign(compareVersions(b, a)), `${a} vs ${b}`).toBe(0);
      }
    }
  });
});

describe("findLatestApk：找版本最高的安装包", () => {
  const NONE = { version: null, url: null, sizeBytes: null, updatedAt: null };
  let dir = "";

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "dxg-apk-"));
  });

  afterEach(() => {
    fs.rmSync(dir, { recursive: true, force: true });
  });

  /** 写一个指定大小的假安装包，返回它的完整路径 */
  const writeApk = (name: string, size: number): string => {
    const p = path.join(dir, name);
    fs.writeFileSync(p, Buffer.alloc(size, 1));
    return p;
  };

  it("多个安装包取版本最高的（1.10.0 > 1.9.0），不看文件大小 / 修改时间", async () => {
    writeApk("dxg_v1.2.0.apk", 10);
    writeApk("dxg_v1.10.0.apk", 30);
    writeApk("dxg_v1.9.0.apk", 20);
    // 体积最大、修改时间最晚的是旧版本：不能按大小 / 新旧挑
    const old = writeApk("dxg_v1.4.0.apk", 99);
    const later = new Date("2026-01-02T03:04:05.000Z");
    fs.utimesSync(old, later, later);

    const r = await findLatestApk(dir);
    expect(r.version).toBe("1.10.0");
    expect(r.url).toBe("/downloads/dxg_v1.10.0.apk");
    expect(r.sizeBytes).toBe(30);
  });

  it("1.5 与 1.5.0 数值相同：取段多的 1.5.0（结果确定）", async () => {
    writeApk("dxg_v1.5.0.apk", 7);
    writeApk("dxg_v1.5.apk", 8);

    const r = await findLatestApk(dir);
    expect(r.version).toBe("1.5.0");
    expect(r.url).toBe("/downloads/dxg_v1.5.0.apk");
    expect(r.sizeBytes).toBe(7);
  });

  it("忽略：构建缓存标记 / 隐藏文件 / 临时文件 / 其它名字 / 同名的目录 / 子目录里的", async () => {
    fs.writeFileSync(path.join(dir, ".apk-source-hash"), "deadbeef");
    fs.writeFileSync(path.join(dir, ".dxg_v9.9.9.apk.swp"), "x");
    writeApk("dxg_v9.9.9.apk.part", 1000);
    writeApk("dxg_v8.8.8.apk.tmp", 1000);
    writeApk("dxg_v7.7.7.apk.bak", 1000);
    writeApk("expo-go.apk", 1000);
    writeApk("app-release.apk", 1000);
    fs.writeFileSync(path.join(dir, "readme.txt"), "hi");
    fs.mkdirSync(path.join(dir, "dxg_v6.6.6.apk"));
    fs.mkdirSync(path.join(dir, "nested"));
    writeApk(path.join("nested", "dxg_v5.5.5.apk"), 1000);
    writeApk("dxg_v1.5.0.apk", 7);

    const r = await findLatestApk(dir);
    expect(r.version).toBe("1.5.0");
    expect(r.url).toBe("/downloads/dxg_v1.5.0.apk");
    expect(r.sizeBytes).toBe(7);
  });

  it("返回相对下载地址、文件大小和修改时间（毫秒时间戳）", async () => {
    const p = writeApk("dxg_v1.5.0.apk", 1234);
    const mtime = new Date("2026-01-02T03:04:05.000Z");
    fs.utimesSync(p, mtime, mtime);

    const r = await findLatestApk(dir);
    expect(r).toEqual({
      version: "1.5.0",
      url: "/downloads/dxg_v1.5.0.apk",
      sizeBytes: 1234,
      updatedAt: Math.round(fs.statSync(p).mtimeMs),
    });
    // 不同文件系统的时间精度不同，允许 1 秒内的误差
    expect(Math.abs((r.updatedAt as number) - mtime.getTime())).toBeLessThan(1000);
  });

  it("目录不存在 / 路径是个文件 / 空目录 / 只有无关文件：四项都是 null，不抛错", async () => {
    expect(await findLatestApk(path.join(dir, "no-such-dir"))).toEqual(NONE);

    const asFile = writeApk("not-a-dir", 1);
    expect(await findLatestApk(asFile)).toEqual(NONE);

    expect(await findLatestApk(dir)).toEqual(NONE);

    fs.writeFileSync(path.join(dir, ".apk-source-hash"), "deadbeef");
    fs.writeFileSync(path.join(dir, "dxg_v1.5.0.apk.part"), "x");
    expect(await findLatestApk(dir)).toEqual(NONE);
  });
});
