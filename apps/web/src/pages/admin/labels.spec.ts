import { describe, expect, it } from "vitest";
import { auditActionLabel, formatAuditDetail } from "./audit-labels";
import {
  PERMISSION_OPTIONS,
  SINGLE_KEYS,
  hasAdminPerm,
  permissionLabel,
  roleLabel,
} from "./permission-labels";

/**
 * 管理后台中文化映射回归（纯函数，无 IO）：
 * 1) action 码 -> 中文（未知 action 显示原文）
 * 2) detail JSON -> 「字段: 值」中文片段（布尔转 开启/关闭，数组顿号连接，超长截断）
 * 3) RBAC 权限点 / 角色 -> 中文（未知回退原文，前缀通配回退）
 */
describe("audit-labels", () => {
  it("已知 action 码全部映射为中文", () => {
    expect(auditActionLabel("config_update")).toBe("修改系统配置");
    expect(auditActionLabel("admin_room_record")).toBe("设置房间录播");
    expect(auditActionLabel("admin_room_force_stop")).toBe("强制下播");
    expect(auditActionLabel("vod.create")).toBe("新增影视源");
    expect(auditActionLabel("user_banned_true")).toBe("封禁用户");
    expect(auditActionLabel("user_muted_false")).toBe("解除禁言");
    expect(auditActionLabel("withdrawal_approve")).toBe("提现审核通过");
    expect(auditActionLabel("qr_upload")).toBe("更换收款码");
    expect(auditActionLabel("qr_auto_failover")).toContain("自动切换");
    expect(auditActionLabel("report_resolve")).toBe("举报处理通过");
    expect(auditActionLabel("admin_balance_adjust")).toBe("调整用户余额");
    expect(auditActionLabel("cs_qr_upload")).toBe("上传客服二维码");
    // 视频库（后台上传的视频）
    expect(auditActionLabel("vod.upload_complete")).toBe("上传视频完成");
    expect(auditActionLabel("vod.upload_delete_batch")).toBe("批量删除视频库视频");
    expect(auditActionLabel("vod.upload_reprocess")).toBe("重试处理视频库视频");
  });

  it("视频库的服务端 action 都有中文名（写日志的地方在 vod-upload.controller）", () => {
    for (const a of [
      "vod.upload_complete",
      "vod.upload_abort",
      "vod.upload_update",
      "vod.upload_delete",
      "vod.upload_delete_batch",
      "vod.upload_reprocess",
      "vod.local_import",
    ]) {
      expect(auditActionLabel(a)).not.toBe(a);
    }
    expect(formatAuditDetail({ fileName: "a.mp4", size: 1024 })).toEqual(["文件名: a.mp4", "大小(字节): 1024"]);
    // 源目录自动同步（SourceSyncService 写的 action 和计数字段）
    expect(auditActionLabel("tvbox.sub_sync")).toBe("订阅源自动同步");
    expect(auditActionLabel("tvbox_sub_sync")).toBe("订阅源自动同步");
    expect(formatAuditDetail({ name: "央视", added: 2, removalHeld: true, heldCount: 80 })).toEqual([
      "名称: 央视",
      "新增: 2",
      "触发骤减保护: 是",
      "未移除条数: 80",
    ]);
    // 邀请码（AdminService 的 createInviteCode / updateInviteCode 写的）
    expect(auditActionLabel("invite_create")).toBe("新增邀请码");
    expect(auditActionLabel("invite_update")).toBe("修改邀请码");
    expect(formatAuditDetail({ code: "PROMO2026", disabled: true })).toEqual(["邀请码: PROMO2026", "已停用: 是"]);
  });

  it("标签管理的 action 都有中文名（改名成已有的名字 = 合并；空标签自动清理）", () => {
    expect(auditActionLabel("tags.create")).toBe("新增内容标签");
    expect(auditActionLabel("tags.rename")).toBe("重命名内容标签");
    expect(auditActionLabel("tags.merge")).toBe("合并内容标签");
    expect(auditActionLabel("tags.delete")).toBe("删除内容标签");
    expect(auditActionLabel("tags.cleanup")).toBe("清理空标签");
    expect(auditActionLabel("tags.auto_cleanup")).toBe("自动清理空标签");
    expect(auditActionLabel("tags.reclassify")).toBe("按规则重新归类");
    expect(auditActionLabel("room_health_round")).toContain("健康探测");
  });

  it("未知 action 显示原文（不译不猜）", () => {
    expect(auditActionLabel("future_action_xyz")).toBe("future_action_xyz");
    expect(auditActionLabel("")).toBe("");
  });

  it("detail -> 中文片段：字段翻译 + 布尔中文化", () => {
    expect(formatAuditDetail({ roomId: "r1", enable: true })).toEqual(["房间ID: r1", "录播开关: 开启"]);
    expect(formatAuditDetail({ enable: false })).toEqual(["录播开关: 关闭"]);
    expect(formatAuditDetail({ delta: 100, reason: "补偿" })).toEqual(["余额变动: +100", "原因: 补偿"]);
    expect(formatAuditDetail({ delta: -50 })).toEqual(["余额变动: -50"]);
  });

  it("detail -> 数组顿号连接、对象压缩、空/null 兜底", () => {
    expect(formatAuditDetail({ problems: ["a", "b"] })).toEqual(["异常原因: a、b"]);
    expect(formatAuditDetail({ problems: [] })).toEqual(["异常原因: 无"]);
    expect(formatAuditDetail({ nested: { x: 1 } })[0]).toContain("nested: ");
    expect(formatAuditDetail(undefined)).toEqual([]);
    expect(formatAuditDetail(null)).toEqual([]);
    expect(formatAuditDetail("plain")).toEqual(["plain"]);
  });

  it("超长值截断到 120 字符内", () => {
    const long = "x".repeat(300);
    const out = formatAuditDetail({ reason: long });
    expect(out[0].length).toBeLessThanOrEqual(126);
    expect(out[0].endsWith("…")).toBe(true);
  });
});

describe("permission-labels", () => {
  it("清单覆盖后端 DEFAULT_ADMIN_PERMISSIONS 全部 9 项，且各细项都归在某个通配键下", () => {
    for (const key of [
      "system.*",
      "users.*",
      "stats.read",
      "rooms.*",
      "moderation.*",
      "recordings.*",
      "withdrawals.*",
      "orders.read",
      "audit.read",
    ]) {
      expect(PERMISSION_OPTIONS).toContain(key);
    }
    // 每个细项都有中文说明，且它的通配前缀也在清单里（界面上成组显示）；
    // stats.read / audit.read 是单项权限，没有对应的通配键
    for (const key of PERMISSION_OPTIONS) {
      expect(permissionLabel(key)).not.toBe(key);
      if (!key.endsWith(".*") && !SINGLE_KEYS.has(key)) {
        const [prefix] = key.split(".");
        expect(PERMISSION_OPTIONS).toContain(`${prefix}.*`);
      }
    }
    expect(new Set(PERMISSION_OPTIONS).size).toBe(PERMISSION_OPTIONS.length);
  });

  it("权限点与角色中文化；未知回退原文；前缀通配回退", () => {
    expect(permissionLabel("system.*")).toBe("系统配置");
    expect(permissionLabel("users.*")).toBe("用户管理");
    expect(permissionLabel("moderation.*")).toBe("内容治理（封禁/禁言）");
    expect(permissionLabel("rooms.ban")).toBe("直播间管理");
    expect(permissionLabel("content.upload")).toBe("内容管理 › 上传视频 / 视频库");
    expect(permissionLabel("content.audit")).toBe("内容管理 › 查看视频库上传历史 / 审计");
    expect(permissionLabel("users.invite")).toBe("用户管理 › 邀请码（新建 / 改备注 / 停用）");
    // 「禁言用户」从「封禁用户」里分出来了；「房管」是只在直播间里有效的权限点
    expect(permissionLabel("users.ban")).toBe("用户管理 › 封禁用户（同时可以禁言）");
    expect(permissionLabel("users.mute")).toBe("用户管理 › 全站禁言用户");
    expect(permissionLabel("moderation.room")).toContain("房管");
    expect(permissionLabel("moderation.room")).toContain("进不了管理后台");
    expect(hasAdminPerm(["users.*"], "users.mute")).toBe(true);
    expect(hasAdminPerm(["moderation.*"], "moderation.room")).toBe(true);
    expect(hasAdminPerm(["users.*"], "users.invite")).toBe(true);
    expect(hasAdminPerm(["content.*"], "content.upload")).toBe(true);
    expect(hasAdminPerm(["content.import"], "content.upload")).toBe(false);
    expect(permissionLabel("unknown.perm")).toBe("unknown.perm");
    expect(roleLabel("super_admin")).toBe("超级管理员");
    expect(roleLabel("custom_role")).toBe("custom_role");
  });

  it("hasAdminPerm 与后端 matchPermission 同语义：全权 / 精确 / 同前缀通配", () => {
    expect(hasAdminPerm(["*"], "anything.here")).toBe(true);
    expect(hasAdminPerm(["users.*"], "users.ban")).toBe(true);
    expect(hasAdminPerm(["users.read"], "users.ban")).toBe(false);
    expect(hasAdminPerm(["rooms.*"], "users.read")).toBe(false);
    expect(hasAdminPerm(undefined, "users.read")).toBe(false);
    expect(hasAdminPerm([], "users.read")).toBe(false);
  });
});
