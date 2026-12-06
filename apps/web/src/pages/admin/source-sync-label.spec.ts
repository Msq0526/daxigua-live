import { describe, expect, it } from "vitest";
import {
  describeSourceDir,
  formatRemovalHeldNote,
  formatSyncCounts,
  formatSyncLine,
  sourceFormatLabel,
  type SubSyncFields,
  type SubSyncSummary,
} from "./source-sync-label";

/** 源目录 / 订阅定时同步的后台文案（纯函数）：一句话说清目录状态和每个源的同步结果 */

const summary = (patch: Partial<SubSyncSummary> = {}): SubSyncSummary => ({
  format: "txt",
  parsed: 10,
  truncated: 0,
  added: 2,
  updated: 1,
  kept: 5,
  dead: 0,
  duplicated: 3,
  removed: 0,
  vodAdded: 0,
  vodRemoved: 0,
  removalHeld: false,
  heldCount: 0,
  linkFailed: 0,
  fileSig: "120:1700000000",
  ...patch,
});

const sub = (patch: Partial<SubSyncFields> = {}): SubSyncFields => ({
  autoSync: true,
  syncSourceFile: "央视.txt",
  nextSyncAt: null,
  lastSyncAt: Date.UTC(2026, 11, 6, 4, 30),
  lastSyncOk: true,
  lastSyncError: null,
  lastSyncSummary: summary(),
  ...patch,
});

describe("source-sync-label", () => {
  it("同步结果一句话：必有的四项都在，为 0 的可选项不占位置", () => {
    expect(formatSyncCounts(summary())).toBe("新增 2 · 更新 1 · 移除 0 · 重复 3");
    expect(
      formatSyncCounts(
        summary({ dead: 4, truncated: 7, linkFailed: 1, vodAdded: 2, vodRemoved: 1, added: 0, updated: 0, duplicated: 0 }),
      ),
    ).toBe("新增 0 · 更新 0 · 移除 0 · 重复 0 · 影视 +2/−1 · 探活不过 4 · 超上限截掉 7 · 订阅链接拉取失败 1");
  });

  it("骤减保护被触发时，提醒里写明没移除多少条、该怎么办", () => {
    expect(formatRemovalHeldNote(summary())).toBe("");
    expect(formatRemovalHeldNote(null)).toBe("");
    const note = formatRemovalHeldNote(summary({ removalHeld: true, heldCount: 80 }));
    expect(note).toContain("80 条");
    expect(note).toContain("确认移除");
  });

  it("不是来自源目录的订阅：不显示同步这一行", () => {
    const manual = sub({ autoSync: false, syncSourceFile: null, lastSyncAt: null, lastSyncOk: null, lastSyncSummary: null });
    expect(formatSyncLine(manual).text).toBe("");
  });

  it("正常同步过：时间 + 成功 + 计数；失败：原因原样带出来", () => {
    const ok = formatSyncLine(sub());
    expect(ok.tone).toBe("ok");
    expect(ok.text).toMatch(/^上次同步 .* 成功：新增 2 · 更新 1 · 移除 0 · 重复 3$/);

    const bad = formatSyncLine(sub({ lastSyncOk: false, lastSyncError: "识别不出任何频道" }));
    expect(bad.tone).toBe("bad");
    expect(bad.text).toMatch(/^上次同步 .* 失败：识别不出任何频道$/);

    const waiting = formatSyncLine(sub({ lastSyncAt: null, lastSyncOk: null, lastSyncSummary: null }));
    expect(waiting.tone).toBe("muted");
    expect(waiting.text).toContain("等第一次同步");
  });

  it("暂停（文件名前加 _）和源文件被删掉，是两种不同的说明", () => {
    const paused = formatSyncLine(sub({ autoSync: false }));
    expect(paused.text).toContain("已暂停");
    expect(paused.text).not.toContain("源目录里");

    const gone = formatSyncLine(sub({ autoSync: false, syncSourceFile: null }));
    expect(gone.text).toContain("已停止自动同步");
    expect(gone.text).toContain("源目录里");
  });

  it("源目录说明：关闭 / 不存在 / 空的 / 有文件 / 有暂停的", () => {
    const base = {
      enabled: true,
      dir: "/app/sources",
      exists: true,
      fileCount: 3,
      pausedCount: 0,
      intervalMinutes: 30,
      lastScanAt: null,
      error: null,
    };
    expect(describeSourceDir({ ...base, enabled: false })).toContain("已关闭");
    expect(describeSourceDir({ ...base, exists: false })).toContain("还不存在");
    expect(describeSourceDir({ ...base, fileCount: 0 })).toContain("目前是空的");
    expect(describeSourceDir(base)).toBe("源目录 /app/sources：3 个源文件，每 30 分钟同步一轮");
    expect(describeSourceDir({ ...base, pausedCount: 1 })).toBe(
      "源目录 /app/sources：3 个源文件（另有 1 个暂停），每 30 分钟同步一轮",
    );
  });

  it("格式名转中文，不认识的显示原文", () => {
    expect(sourceFormatLabel("txt")).toBe("TVBox txt");
    expect(sourceFormatLabel("m3u")).toBe("M3U");
    expect(sourceFormatLabel("config_json")).toBe("config.json");
    expect(sourceFormatLabel("livecheck_json")).toBe("测活 JSON");
    expect(sourceFormatLabel("whatever")).toBe("whatever");
  });
});
