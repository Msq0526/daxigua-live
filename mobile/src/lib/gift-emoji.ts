/** 默认礼物 emoji（后端未配置 icon 时按 id 匹配）；与 apps/web/src/lib/gift-emoji.ts 保持同步 */
export const GIFT_EMOJI: Record<string, string> = {
  g_heart: "💗",
  g_bomb: "💣",
  g_kiss: "😘",
  g_beer: "🍺",
  g_rose: "🌹",
  g_car: "🏎️",
  g_fireworks: "🎆",
  g_loveyou: "💝",
  g_plane: "✈️",
  g_carteam: "🏎️",
  g_carnival: "🎪",
  g_arrow: "🏹",
  // 旧 id（历史打赏记录渲染兼容）
  heart: "💗",
  rose: "🌹",
  car: "🏎️",
  rocket: "🚀",
  crown: "👑",
};

/**
 * 礼物图标是不是图片地址：http(s) 绝对地址、站内相对路径（/upload/…、./x.png）或 data:image。
 * 都不是就当 emoji 字符用——后台配的 icon 两种都有可能：网页端一律当文字显示，
 * App 里图片得用 Image 才画得出来，所以先在这里分一下。
 */
export function isGiftIconUrl(icon?: string): boolean {
  const v = (icon ?? "").trim();
  return /^(https?:\/\/|data:image\/|\/|\.\/)/i.test(v);
}

/**
 * 礼物图标当文字用（emoji）。图片地址 / 空串 / 没配时按礼物 id 查默认 emoji，再不行给 🎁。
 * 以前是 `icon ?? 默认`：服务端把 icon 给成空串时走不到默认值，飘出来的就是一片空白。
 */
export function giftEmoji(id: string, icon?: string): string {
  const v = (icon ?? "").trim();
  if (v && !isGiftIconUrl(v)) return v;
  return GIFT_EMOJI[id] ?? "🎁";
}

/**
 * 特效档位：按单次总价值分级。档位名和阈值（10 / 88 / 188 / 388 / 888）跟 Web GiftEffectLayer.giftTier 一致，
 * 两边算出来的档位永远对得上；每一档在 App 上播什么动画见 components/GiftFxOverlay。
 */
export type GiftTier = "float" | "drive" | "fireworks" | "rocket" | "carteam" | "epic";

export function giftTier(totalValue: number): GiftTier {
  if (totalValue >= 888) return "epic";
  if (totalValue >= 388) return "carteam";
  if (totalValue >= 188) return "rocket";
  if (totalValue >= 88) return "fireworks";
  if (totalValue >= 10) return "drive";
  return "float";
}
