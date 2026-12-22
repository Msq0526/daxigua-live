import { exec, q1 } from "./mysql";

/**
 * 业务配置（MySQL system_config 里 k='config' 的 JSON）
 * 独立成模块，避免 SystemService ↔ 支付 provider 之间的循环依赖。
 */
const DEFAULT_CONFIG: Record<string, string> = {
  withdrawal_fee: "20", // 提现手续费 %
  min_withdrawal: "10", // 最低提现
  gift_coin_ratio: "100", // 1 元 = N 星币
  currency_name: "星币",
  currency_symbol: "SC",
  currency_icon: "/assets/coin.svg",
  currency_app_visible: "false",
  // 服务端连麦混流：主播流 + 连麦流 ffmpeg 合成单流，观众普通播放器即可看全景
  mix_enabled: "true",
  manual_qr_alipay: "",
  manual_qr_wechat: "",
  manual_pay_tip: "转账时请在备注里填写订单备注码，到账后由管理员确认。",
  vip_enabled: "true",
  vip_price_coins: "500",
  vip_duration_hours: "24",
  // VIP 档位（JSON 数组）：days=0 表示永久会员；价格为后台可改的开通价
  vip_packages:
    '[{"days":1,"coins":50},{"days":3,"coins":120},{"days":7,"coins":250},{"days":30,"coins":800},{"days":0,"coins":3000}]',
  free_trial_seconds: "180",
  // 免费试看的计算范围：site = 全站累计（所有直播间共用一段额度，换房间不重新计时）；room = 每个直播间各算各的
  trial_scope: "site",
  // App 的备用域名（逗号 / 空格分隔的完整地址）：主域名被封时客户端按顺序自动切换
  backup_domains: "",
  // 域名导航页的收藏域名：只在导航页展示，不推给 App
  favorite_domains: "",
  // 域名导航页：无操作多少秒后自动进首用域名；0 = 不自动跳转
  nav_redirect_seconds: "60",
  // 邀请码推广短链（跳跳猫 /api/v1/urls）：留空时从 .env 的 INVITE_SHORT_API_* 读取；没配置或调用失败自动回落长链
  invite_short_api_base: "",
  invite_short_api_key: "",
  invite_short_entry_domain: "",
  // 后台上传的视频：单个文件大小上限（MB）
  vod_upload_max_mb: "5120",
  // 上传的视频不是通用格式时怎么办：auto = 后台自动转成 MP4（H.264）；off = 不转换，直接判为失败并提示换格式
  vod_upload_transcode: "auto",
  paid_room_enabled: "true",
  // 1v1 私密视频通话：开关 + 时长档位（JSON 数组 [{minutes,coins}]，后台可改）
  pv_enabled: "false",
  pv_packages:
    '[{"minutes":30,"coins":500},{"minutes":60,"coins":900},{"minutes":90,"coins":1500}]',
  customer_service_hours: "9:00-24:00",
};

/** 预定义直播间分区（写进 system_config k='config' 的 categories 键；广场四标签见 /room/plaza） */
export const DEFAULT_CATEGORIES = ["娱乐直播", "热门直播", "精彩直播"];

export function defaultConfig(): Record<string, string> {
  return { ...DEFAULT_CONFIG };
}

/**
 * 解析后台「App 备用域名」配置：逗号（中英文）/ 空格 / 换行分隔，可省略协议（默认 https），
 * 只保留 http(s) 源地址（协议 + 主机 + 端口），去重。格式不对的条目直接丢掉，不让它进客户端地址表。
 */
export function parseBackupDomains(raw: string | undefined | null): string[] {
  const out: string[] = [];
  for (const piece of String(raw ?? "").split(/[,，\s]+/)) {
    const s = piece.trim();
    if (!s) continue;
    const withScheme = /^https?:\/\//i.test(s) ? s : `https://${s}`;
    try {
      const u = new URL(withScheme);
      if (u.protocol !== "http:" && u.protocol !== "https:") continue;
      // 主机名至少要有一个点（域名 / IPv4）：拒绝 "not a domain" 这类被空格切碎的碎片
      if (!u.hostname.includes(".")) continue;
      const origin = `${u.protocol}//${u.host}`;
      if (!out.includes(origin)) out.push(origin);
    } catch {
      /* 非法条目跳过 */
    }
  }
  return out;
}

export async function getBizConfig(): Promise<Record<string, string>> {
  const row = await q1<{ v: unknown }>("SELECT v FROM system_config WHERE k = 'config' LIMIT 1");
  let stored: Record<string, string> = {};
  if (row?.v) {
    try {
      const parsed = typeof row.v === "string" ? JSON.parse(row.v) : row.v;
      if (parsed && typeof parsed === "object") stored = parsed as Record<string, string>;
    } catch {
      /* 数据损坏用默认值 */
    }
  }
  return { ...DEFAULT_CONFIG, ...stored };
}

export async function setBizConfig(partial: Record<string, string>): Promise<void> {
  const patch = Object.fromEntries(
    Object.entries(partial).filter(([, v]) => v !== undefined && v !== null),
  );
  if (Object.keys(patch).length === 0) return;
  const merged = { ...(await getBizConfig()), ...patch };
  await exec(
    `INSERT INTO system_config (k, v, updated_at) VALUES ('config', CAST(? AS JSON), ?)
     ON DUPLICATE KEY UPDATE v = VALUES(v), updated_at = VALUES(updated_at)`,
    [JSON.stringify(merged), Date.now()],
  );
}
