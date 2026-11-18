import type { DanmakuMessage, EntryEffectTier } from "@starlive/shared";

/**
 * 进场弹幕（room.entry 合入弹幕流时附带扩展字段）。
 * 服务端契约：join 时注入 {level, levelBadge, effectTier}；
 * 消息缺 effectTier 字段时按 tier0（普通灰字）降级渲染。
 */
export interface EntryDanmaku extends DanmakuMessage {
  entry: true;
  effectTier?: EntryEffectTier;
  level?: number;
  levelBadge?: string;
}

/** 从弹幕流中识别进场消息（普通弹幕/礼物系统消息返回 null） */
export function entryOf(m: DanmakuMessage): EntryDanmaku | null {
  return (m as EntryDanmaku).entry === true ? (m as EntryDanmaku) : null;
}

/** 档位角标 emoji（与 mobile 端 TIER_BADGE 保持一致） */
const TIER_BADGE: Record<Exclude<EntryEffectTier, 0>, string> = {
  1: "🥈",
  2: "✨",
  3: "👑",
};

/**
 * 进场字幕条（弹幕区内渲染）：
 *   tier1 = 银色渐变字幕条（VIP3~5）
 *   tier2 = 金色渐变字幕条 + shine 闪光（VIP6~8）
 *   tier3 = 金条常驻（VIP9~10 / admin；全屏横幅由 Room 层单独渲染）
 * tier0 不走本组件，由调用方回退普通灰字渲染。
 */
export default function EntryMessage({ msg }: { msg: EntryDanmaku }) {
  const tier = msg.effectTier ?? 0;
  if (tier <= 0) return null;
  const badge = TIER_BADGE[tier as Exclude<EntryEffectTier, 0>];
  const parts = [badge, msg.levelBadge?.trim(), msg.name].filter(Boolean).join(" ");
  const text = tier >= 3 ? `${parts} 驾到` : `${parts} 进入直播间`;
  return (
    <div className={`entry-bar ${tier >= 2 ? "entry-gold" : "entry-silver"}`}>
      <span className="entry-bar-text">{text}</span>
    </div>
  );
}
