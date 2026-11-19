import { getBizConfig } from "../common/config-store";

/** 连麦默认参数（与 mic.service 原 DEFAULTS 对齐） */
export const MIC_DEFAULTS = {
  price: 100,
} as const;

export interface MicSettings {
  /** 单次连麦价格（币/次） */
  price: number;
}

/** 读连麦设置（system_config 覆盖，缺省回退默认值；供抽奖扣费复用） */
export async function getMicSettings(): Promise<MicSettings> {
  const cfg = await getBizConfig();
  const price = Number(cfg.mic_price_coins ?? MIC_DEFAULTS.price);
  return {
    price: Number.isFinite(price) && price >= 0 ? Math.floor(price) : MIC_DEFAULTS.price,
  };
}
