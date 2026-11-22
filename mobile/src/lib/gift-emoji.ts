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

export function giftEmoji(id: string, icon?: string): string {
  return icon ?? GIFT_EMOJI[id] ?? "🎁";
}

/** 特效档位：按单次总价值分级（与 Web GiftEffectLayer.giftTier 同口径） */
export type GiftTier = "float" | "drive" | "fireworks" | "rocket" | "carteam" | "epic";

export function giftTier(totalValue: number): GiftTier {
  if (totalValue >= 888) return "epic";
  if (totalValue >= 388) return "carteam";
  if (totalValue >= 188) return "rocket";
  if (totalValue >= 88) return "fireworks";
  if (totalValue >= 10) return "drive";
  return "float";
}
