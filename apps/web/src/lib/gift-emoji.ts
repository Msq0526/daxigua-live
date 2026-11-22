/** 默认礼物 emoji（后端未配置 icon 时按 id 匹配）；与 mobile/src/lib/gift-emoji.ts 保持同步 */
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
