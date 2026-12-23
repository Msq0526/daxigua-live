import { describe, expect, it } from "vitest";
import {
  VOD_AUDIT_ACTION_LABELS,
  VOD_AUDIT_ACTION_OPTIONS,
  formatVodAuditDetail,
  vodAuditActionLabel,
  vodAuditActorText,
} from "./vod-audit-labels";

describe("视频库审计中文映射", () => {
  it("所有可选动作都有中文名，未知动作回退原文", () => {
    for (const a of VOD_AUDIT_ACTION_OPTIONS) {
      expect(VOD_AUDIT_ACTION_LABELS[a]).toBeTruthy();
      expect(vodAuditActionLabel(a)).not.toBe(a);
    }
    expect(vodAuditActionLabel("future_action")).toBe("future_action");
  });

  it("操作人展示：昵称优先，其次用户名 / ID，没有操作人显示系统", () => {
    expect(
      vodAuditActorText({ actorId: "u1", actorName: "甲", actorUsername: "jia" }),
    ).toBe("甲");
    expect(
      vodAuditActorText({ actorId: "u1", actorName: "", actorUsername: "jia" }),
    ).toBe("jia");
    expect(vodAuditActorText({ actorId: "u1", actorName: "", actorUsername: "" })).toBe("u1");
    expect(vodAuditActorText({ actorId: null, actorName: "", actorUsername: "" })).toBe("系统");
  });

  it("详情格式化：来源中文化、大小/时长转换、changes 展开为 旧 → 新、数组顿号连接", () => {
    expect(
      formatVodAuditDetail({
        sourceType: "local_import",
        size: 5 * 1024 * 1024,
        durationMs: 65_000,
        category: "电影",
        tagIds: ["t1", "t2"],
        deleteSource: true,
      }),
    ).toEqual([
      "上传来源: 服务器本地导入",
      "原文件大小: 5MB（5242880 字节）",
      "时长: 1:05",
      "分类: 电影",
      "标签: t1、t2",
      "导入后删除源文件: 是",
    ]);

    expect(
      formatVodAuditDetail({
        changes: { title: { from: "旧标题", to: "新标题" }, sort: { from: 0, to: 2 } },
      }),
    ).toEqual(["标题: 旧标题 → 新标题", "排序: 0 → 2"]);

    expect(formatVodAuditDetail({ reason: "重复", queued: 0 })).toEqual([
      "原因: 重复",
      "加入队列: 0",
    ]);
    expect(formatVodAuditDetail(null)).toEqual([]);
    expect(formatVodAuditDetail("plain")).toEqual(["plain"]);
  });
});
