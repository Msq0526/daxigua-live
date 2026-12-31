/**
 * 操作日志中英映射：action 码 -> 中文描述。
 * 全量来源：apps/server/src 里所有 writeAdminAuditLog 调用（含动态模板），
 * 前端做完整映射，未收录的新 action 直接显示原文。
 */
export const AUDIT_ACTION_LABELS: Record<string, string> = {
  // 系统与站点配置
  config_update: "修改系统配置",
  features_update: "更新功能开关",
  announcement_update: "发布公告",
  broadcast_reload: "强制刷新在线页面",
  payment_config_update: "修改支付网关配置",

  // 直播间管理
  admin_room_update: "编辑直播间",
  admin_room_delete: "删除直播间",
  admin_room_ban_true: "封禁直播间",
  admin_room_ban_false: "解封直播间",
  admin_room_record: "设置房间录播",
  admin_room_force_stop: "强制下播",
  admin_recording_delete: "删除录播",

  // 内容源管理
  tvbox_sub_ingest: "TVBox 订阅源摄入",
  tvbox_sub_delete: "TVBox 订阅源删除",
  tvbox_sub_delete_batch: "TVBox 订阅源批量删除",
  "tvbox.sub_ingest": "TVBox 订阅源摄入",
  "tvbox.sub_delete": "TVBox 订阅源删除",
  "tvbox.sub_delete_batch": "TVBox 订阅源批量删除",
  "tvbox.sub_import_json": "导入 TVBox JSON",
  "tvbox.sub_import_txt": "导入 TVBox TXT",
  "content.import": "导入内容源",
  "external.txt_import": "批量导入 TXT 直播源",
  // 源目录自动同步（定时 / 后台「立即同步」都记这一条，detail 的 ok 区分成败）
  tvbox_sub_sync: "订阅源自动同步",
  "tvbox.sub_sync": "订阅源自动同步",
  "external.source_delete": "删除免费直播源",
  "external.source_delete_batch": "批量删除免费直播源",
  room_health_round: "死链健康探测（自动）",
  "tags.create": "新增内容标签",
  "tags.rename": "重命名内容标签",
  "tags.merge": "合并内容标签",
  "tags.delete": "删除内容标签",
  "tags.cleanup": "清理空标签",
  "tags.auto_cleanup": "自动清理空标签",
  "tags.reclassify": "按规则重新归类",

  // 用户管理
  admin_user_update: "编辑用户资料",
  admin_user_password_reset: "重置用户密码",
  admin_balance_adjust: "调整用户余额",
  user_admin_perms_set: "设置账号级权限",
  user_admin_perms_clear: "清除账号级权限",
  user_roles_set: "设置用户角色",
  role_create: "新增角色",
  role_update: "修改角色",
  role_delete: "删除角色",
  user_banned_true: "封禁用户",
  user_banned_false: "解封用户",
  user_muted_true: "禁言用户",
  user_muted_false: "解除禁言",
  invite_create: "新增邀请码",
  invite_update: "修改邀请码",

  // 订单与提现
  admin_order_complete: "充值订单入账",
  admin_order_reject: "充值订单驳回",
  withdrawal_approve: "提现审核通过",
  withdrawal_reject: "提现审核驳回",

  // 内容治理
  sensitive_word_add: "添加敏感词",
  sensitive_word_remove: "移除敏感词",
  report_resolve: "举报处理通过",
  report_dismiss: "举报驳回",
  moments_post_review: "瓜友圈动态审核",
  moments_comment_review: "瓜友圈评论审核",
  moments_post_delete: "删除瓜友圈动态",
  moments_comment_delete: "删除瓜友圈评论",
  moments_report_process: "处理瓜友圈举报",

  // 收款码
  qr_upload: "更换收款码",
  qr_activate: "手动切换收款码",
  qr_auto_activate: "自动切换收款码",
  qr_auto_failover: "收款码自动切换（故障转移）",
  qr_delete: "删除收款码",
  qr_health_alert: "收款码健康告警",
  cs_qr_upload: "上传客服二维码",

  // 影视源
  "vod.create": "新增影视源",
  "vod.update": "编辑影视源",
  "vod.delete": "删除影视源",
  // 视频库（后台上传的视频）
  "vod.upload_complete": "上传视频完成",
  "vod.upload_abort": "放弃上传视频",
  "vod.upload_update": "编辑视频库视频",
  "vod.upload_delete": "删除视频库视频",
  "vod.upload_delete_batch": "批量删除视频库视频",
  "vod.upload_reprocess": "重试处理视频库视频",
  "vod.upload_dedup_cleanup": "清理重复视频",
  "vod.local_import": "从服务器导入视频",
};

/** 动态模板动作兜底（user_* / withdrawal_* / report_*） */
const ACTION_PATTERNS: [RegExp, string][] = [
  [/^user_banned_(true|false)$/, "封禁/解封用户"],
  [/^user_muted_(true|false)$/, "禁言/解除禁言"],
  [/^withdrawal_(approve|reject)$/, "提现审核"],
  [/^report_(resolve|dismiss)$/, "举报处理"],
  [/^admin_room_ban_(true|false)$/, "封禁/解封直播间"],
];

/** 未知 action 显示原文 */
export function auditActionLabel(action: string): string {
  if (AUDIT_ACTION_LABELS[action]) return AUDIT_ACTION_LABELS[action];
  for (const [re, label] of ACTION_PATTERNS) {
    if (re.test(action)) return label;
  }
  return action;
}

/** detail 字段名 -> 中文 */
const FIELD_LABELS: Record<string, string> = {
  userId: "用户ID",
  roleId: "角色ID",
  roleIds: "角色列表",
  roomId: "房间ID",
  recordingId: "录播ID",
  orderId: "订单ID",
  id: "ID",
  channel: "渠道",
  file: "文件",
  from: "原收款码",
  to: "新收款码",
  problems: "异常原因",
  provider: "网关",
  changed: "变更字段",
  word: "敏感词",
  reportId: "举报ID",
  enable: "录播开关",
  delta: "余额变动",
  reason: "原因",
  coins: "入账币数",
  name: "名称",
  title: "标题",
  action: "动作",
  status: "状态",
  ids: "ID 列表",
  count: "数量",
  removed: "删除条数",
  removedRooms: "连带删房数",
  sourceUrl: "源地址",
  trigger: "触发方式",
  total: "总房数",
  probed: "已探测",
  alive: "可达",
  dead: "不可达",
  markedDead: "新标记死链",
  recovered: "恢复可达",
  durationMs: "耗时(ms)",
  fileName: "文件名",
  size: "大小(字节)",
  // 订阅源自动同步的结果
  ok: "成功",
  forced: "确认移除",
  error: "错误信息",
  format: "识别格式",
  parsed: "解析条数",
  added: "新增",
  updated: "更新地址",
  kept: "未变化",
  duplicated: "重复跳过",
  truncated: "超上限截掉",
  vodAdded: "影视新增",
  vodRemoved: "影视移除",
  removalHeld: "触发骤减保护",
  heldCount: "未移除条数",
  linkFailed: "订阅链接失败数",
  // 邀请码
  code: "邀请码",
  remark: "备注",
  disabled: "已停用",
};

/** 布尔/枚举值中文化 */
function formatValue(key: string, value: unknown): string {
  if (typeof value === "boolean") {
    if (key === "enable") return value ? "开启" : "关闭";
    return value ? "是" : "否";
  }
  if (typeof value === "number") {
    if (key === "delta") return `${value > 0 ? "+" : ""}${value}`;
    return String(value);
  }
  if (value === null) return "空";
  return String(value);
}

/** 详情 JSON -> 「中文片段」数组（扁平一层；数组/对象 JSON 压缩展示；超长文本截断） */
export function formatAuditDetail(detail: unknown): string[] {
  if (detail === undefined || detail === null) return [];
  if (typeof detail !== "object" || Array.isArray(detail)) {
    return [formatValue("", detail)];
  }
  return Object.entries(detail as Record<string, unknown>).map(([k, v]) => {
    const label = FIELD_LABELS[k] ?? k;
    let text: string;
    if (Array.isArray(v)) {
      text = v.length === 0 ? "无" : v.map((x) => formatValue(k, x)).join("、");
    } else if (v !== null && typeof v === "object") {
      try {
        text = JSON.stringify(v);
      } catch {
        text = String(v);
      }
    } else {
      text = formatValue(k, v);
    }
    if (text.length > 120) text = `${text.slice(0, 117)}…`;
    return `${label}: ${text}`;
  });
}
