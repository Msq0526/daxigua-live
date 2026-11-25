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
