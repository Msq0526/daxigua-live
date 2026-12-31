/**
 * 管理后台 RBAC 中英映射：权限点 / 角色 id -> 中文描述。
 *
 * 权限点由服务端逐路由强制校验（各管理控制器的 @AdminPerm），超级管理员恒放行。
 * 通配键（users.* / rooms.* …）覆盖同前缀的全部细项；
 * 细项可以单独授予（例如只给「提现审核」里的「查看」）。
 * 没有列在这里的键在服务端默认只有超管能调。
 */

/** 角色可配置的权限点：先是各前缀的通配键，再是各模块细项 */
export const PERMISSION_OPTIONS = [
  "system.*",
  "system.config",
  "system.features",
  "system.announce",
  "system.reload",
  "system.qr",
  "users.*",
  "users.read",
  "users.update",
  "users.ban",
  "users.mute",
  "users.password",
  "users.balance",
  "users.transactions",
  "users.perms",
  "users.invite",
  "users.roles",
  "stats.read",
  "rooms.*",
  "rooms.read",
  "rooms.write",
  "rooms.tags",
  "rooms.health",
  "moderation.*",
  "moderation.report",
  "moderation.sensitive",
  "moderation.danmaku",
  "moderation.moments",
  "moderation.private_call",
  "moderation.room",
  "recordings.*",
  "recordings.read",
  "recordings.write",
  "withdrawals.*",
  "withdrawals.read",
  "withdrawals.process",
  "orders.*",
  "orders.read",
  "orders.review",
  "content.*",
  "content.read",
  "content.write",
  "content.import",
  "content.upload",
  "content.audit",
  "audit.read",
] as const;

/** 本身就是单项、没有通配键的权限（stats.read / audit.read） */
export const SINGLE_KEYS: ReadonlySet<string> = new Set(["stats.read", "audit.read"]);

/** 权限分组元信息：权限分配页按「大类 → 小类」层层展开用 */
export interface PermissionGroup {
  /** 分组标识（system/users/rooms/...，other 为单项权限） */
  key: string;
  /** 大类名称 */
  label: string;
  /** 大类说明（鼠标悬停/分组副标题） */
  desc: string;
  /** 本组通配键；单项权限分组没有 */
  wildcard?: string;
  /** 本组全部权限点（通配键在前，细项随后） */
  perms: string[];
}

/** 大类排列顺序（也是权限分配页下拉分类的顺序） */
const GROUP_ORDER = [
  "users",
  "rooms",
  "moderation",
  "content",
  "orders",
  "withdrawals",
  "recordings",
  "system",
  "other",
] as const;

const GROUP_META: Record<string, { label: string; desc: string }> = {
  users: { label: "用户管理", desc: "账号、封禁、禁言、余额、邀请码、分配角色、开播审批" },
  rooms: { label: "直播间管理", desc: "房间查看、改删封禁、标签、频道巡检" },
  moderation: { label: "内容治理", desc: "举报、敏感词、弹幕、瓜圈、私密通话监看、房管" },
  content: { label: "内容管理", desc: "影视库、直播源/订阅导入、视频库上传与审计" },
  orders: { label: "订单管理", desc: "充值订单查看、核账补单" },
  withdrawals: { label: "提现审核", desc: "提现申请查看与审核" },
  recordings: { label: "录播管理", desc: "录播查看与删除" },
  system: { label: "系统配置", desc: "系统配置、功能开关、公告、刷新、二维码" },
  other: { label: "统计与审计", desc: "单项权限（没有通配键）" },
};

/** 按前缀把权限点归类，生成「大类 → 小类」结构（与 PERMISSION_OPTIONS 一一对应，不漏项） */
export const PERMISSION_GROUPS: PermissionGroup[] = (() => {
  const groups: PermissionGroup[] = [];
  for (const key of GROUP_ORDER) {
    const meta = GROUP_META[key];
    const perms = PERMISSION_OPTIONS.filter((p) => {
      const [prefix] = p.split(".");
      return key === "other" ? SINGLE_KEYS.has(p) : prefix === key;
    });
    if (perms.length === 0) continue;
    groups.push({
      key,
      label: meta.label,
      desc: meta.desc,
      wildcard: key === "other" ? undefined : `${key}.*`,
      perms,
    });
  }
  return groups;
})();

/** 小类名称：把标签里的「大类 › 」前缀去掉（没有前缀的返回原名） */
export function permissionShortLabel(code: string): string {
  const full = permissionLabel(code);
  const i = full.indexOf("›");
  return (i >= 0 ? full.slice(i + 1) : full).trim();
}

/** 权限点 -> 中文 */
export const PERMISSION_LABELS: Record<string, string> = {
  "system.*": "系统配置",
  "system.config": "系统配置 › 修改系统配置（含充值比例）",
  "system.features": "系统配置 › 功能开关（含维护模式）",
  "system.announce": "系统配置 › 发布全站公告",
  "system.reload": "系统配置 › 强制刷新全部在线页面",
  "system.qr": "系统配置 › 收款码 / 客服二维码",
  "users.*": "用户管理",
  "users.read": "用户管理 › 查看用户列表",
  "users.update": "用户管理 › 编辑用户资料",
  "users.ban": "用户管理 › 封禁用户（同时可以禁言）",
  "users.mute": "用户管理 › 全站禁言用户",
  "users.password": "用户管理 › 重置用户密码",
  "users.balance": "用户管理 › 调整用户余额（不能调自己的）",
  "users.transactions": "用户管理 › 查看用户资金流水",
  "users.perms": "用户管理 › 审批开播 / 源管理权限",
  "users.invite": "用户管理 › 邀请码（新建 / 改备注 / 停用）",
  "users.roles": "用户管理 › 分配角色（给账号分配 / 移除角色）",
  "stats.read": "查看统计",
  "rooms.*": "直播间管理",
  "rooms.read": "直播间管理 › 查看直播间",
  "rooms.write": "直播间管理 › 改 / 删 / 封禁 / 强推下播 / 录播开关",
  "rooms.tags": "直播间管理 › 标签管理",
  "rooms.health": "直播间管理 › 频道探活 / 巡检",
  "moderation.*": "内容治理（封禁/禁言）",
  "moderation.report": "内容治理 › 处理举报",
  "moderation.sensitive": "内容治理 › 敏感词管理",
  "moderation.danmaku": "内容治理 › 查看房间弹幕",
  "moderation.moments": "内容治理 › 瓜友圈内容审核 / 举报处理",
  "moderation.private_call": "内容治理 › 监看私密通话（高度敏感）",
  "moderation.room": "房管（在直播间里禁言 / 踢出 / 拉黑观众；进不了管理后台）",
  "recordings.*": "录播管理",
  "recordings.read": "录播管理 › 查看录播",
  "recordings.write": "录播管理 › 删除录播",
  "withdrawals.*": "提现审核",
  "withdrawals.read": "提现审核 › 查看提现申请",
  "withdrawals.process": "提现审核 › 审核提现（不能审自己的）",
  "orders.*": "订单管理",
  "orders.read": "订单查看",
  "orders.review": "订单核账 / 补单（不能审自己的）",
  "content.*": "内容管理",
  "content.read": "内容管理 › 查看影视 / 订阅",
  "content.write": "内容管理 › 编辑影视库",
  "content.import": "内容管理 › 导入直播源 / 订阅",
  "content.upload": "内容管理 › 上传视频 / 视频库",
  "content.audit": "内容管理 › 查看视频库上传历史 / 审计",
  "audit.read": "审计日志",
};

/** 角色 id -> 中文 */
export const ROLE_LABELS: Record<string, string> = {
  super_admin: "超级管理员",
  admin: "管理员",
  member: "会员",
  broadcaster: "主播",
  user: "普通用户",
  moderator: "内容治理员",
};

/**
 * 是否拥有某个权限点（与后端 matchPermission 同语义）：
 * `*` 全权；精确匹配；或持有同前缀的通配键（rooms.* 覆盖 rooms.ban）。
 */
export function hasAdminPerm(granted: string[] | undefined, perm: string): boolean {
  if (!granted?.length) return false;
  if (granted.includes("*") || granted.includes(perm)) return true;
  const [prefix] = perm.split(".");
  return granted.includes(`${prefix}.*`);
}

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
