/**
 * 管理后台 RBAC 中英映射：权限点 / 角色 id -> 中文描述。
 * 权限点清单与 apps/server/src/common/permissions.ts 的 DEFAULT_ADMIN_PERMISSIONS 对齐。
 */
export const PERMISSION_OPTIONS = [
  "system.*",
  "users.*",
  "stats.read",
  "rooms.*",
  "moderation.*",
  "recordings.*",
  "withdrawals.*",
  "orders.read",
  "audit.read",
] as const;

/** 权限点 -> 中文（通配符前缀单独列全，动态 code 走前缀回退） */
export const PERMISSION_LABELS: Record<string, string> = {
  "system.*": "系统配置",
  "users.*": "用户管理",
  "stats.read": "查看统计",
  "rooms.*": "直播间管理",
  "moderation.*": "内容治理（封禁/禁言）",
  "recordings.*": "录播管理",
  "withdrawals.*": "提现审核",
  "orders.read": "订单查看",
  "audit.read": "审计日志",
};

/** 角色 id -> 中文 */
export const ROLE_LABELS: Record<string, string> = {
  super_admin: "超级管理员",
  admin: "管理员",
  moderator: "内容治理员",
};

/** 未知 code 显示原文；通配符按前缀回退（rooms.ban -> 直播间管理） */
export function permissionLabel(code: string): string {
  if (PERMISSION_LABELS[code]) return PERMISSION_LABELS[code];
  const [prefix] = code.split(".");
  return PERMISSION_LABELS[`${prefix}.*`] ?? code;
}

/** 未知角色 id 显示原文 */
export function roleLabel(roleId: string): string {
  return ROLE_LABELS[roleId] ?? roleId;
}
