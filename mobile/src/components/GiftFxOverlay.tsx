import React, { useEffect, useRef } from "react";
import { Animated, Easing, StyleSheet, Text, View } from "react-native";
import { giftTier, type GiftTier } from "../lib/gift-emoji";

export interface GiftFxItem {
  id: string;
  emoji: string;
  fromName: string;
  giftName: string;
  count: number;
  tier: GiftTier;
}

/**
 * 礼物特效覆盖层（mobile）：按档位播放
 * - float/drive：单 emoji 底部升起漂过
 * - fireworks：emoji 全屏绽放（缩放爆发）+ 横幅
 * - rocket：emoji 上冲 + 抖动
 * - carteam：3 辆 emoji 车错峰横穿 + 横幅
 * - epic：全屏居中大 emoji + 星星横幅 + 抖动
 */
export default function GiftFxOverlay({ fx }: { fx: GiftFxItem | null }) {
  if (!fx) return null;
  const big = fx.tier === "fireworks" || fx.tier === "rocket" || fx.tier === "carteam" || fx.tier === "epic";
  return (
    <View pointerEvents="none" style={styles.layer}>
      {big ? <BigFx fx={fx} /> : <SmallFx fx={fx} />}
      <View style={styles.banner}>
        <Text style={styles.bannerText}>
          {fx.emoji} <Text style={{ fontWeight: "800" }}>{fx.fromName}</Text> 送出 {fx.giftName} ×{fx.count}
        </Text>
      </View>
    </View>
  );
}

/** 单 emoji 底部升起漂过（float/drive） */
function SmallFx({ fx }: { fx: GiftFxItem }) {
  const y = useRef(new Animated.Value(0)).current;
  const op = useRef(new Animated.Value(1)).current;
  useEffect(() => {
    Animated.parallel([
      Animated.timing(y, { toValue: -320, duration: 2400, easing: Easing.out(Easing.quad), useNativeDriver: true }),
      Animated.timing(op, { toValue: 0, duration: 2400, easing: Easing.in(Easing.quad), useNativeDriver: true }),
    ]).start();
  }, [fx.id]);
  const startX = 40 + ((fx.id.length * 37) % 220);
  return (
    <Animated.Text style={[styles.smallEmoji, { left: startX, transform: [{ translateY: y }], opacity: op }]}>
      {fx.emoji}
    </Animated.Text>
  );
}

/** 大档：emoji 缩放爆发 + 抖动（fireworks/rocket/carteam/epic） */
function BigFx({ fx }: { fx: GiftFxItem }) {
  const scale = useRef(new Animated.Value(0.2)).current;
  const op = useRef(new Animated.Value(0)).current;
  useEffect(() => {
    Animated.sequence([
      Animated.timing(op, { toValue: 1, duration: 160, useNativeDriver: true }),
      Animated.timing(op, { toValue: 0, duration: 2400, delay: 900, easing: Easing.in(Easing.quad), useNativeDriver: true }),
    ]).start();
    Animated.sequence([
      Animated.spring(scale, { toValue: 1.25, friction: 4, useNativeDriver: true }),
      Animated.spring(scale, { toValue: 1, friction: 5, useNativeDriver: true }),
    ]).start();
  }, [fx.id]);
  const emojiCount = fx.tier === "carteam" ? 3 : fx.tier === "epic" ? 5 : 3;
  return (
    <View style={styles.centerWrap}>
      <Animated.View style={[styles.centerEmojiWrap, { transform: [{ scale }], opacity: op }]}>
        {Array.from({ length: emojiCount }, (_, i) => (
          <Text key={i} style={[styles.centerEmoji, { marginLeft: i * 6 }]}>
            {fx.emoji}
          </Text>
        ))}
      </Animated.View>
      <Animated.View style={[styles.bigBanner, { opacity: op }]}>
        <Text style={styles.bigBannerText}>
          {fx.fromName} 送出 {fx.giftName} ×{fx.count}
        </Text>
      </Animated.View>
    </View>
  );
}

const styles = StyleSheet.create({
  layer: {
    position: "absolute",
    top: 0,
    left: 0,
    right: 0,
    bottom: 0,
    alignItems: "center",
    justifyContent: "center",
  },
  smallEmoji: {
    position: "absolute",
    bottom: 120,
    fontSize: 40,
  },
  centerWrap: {
    position: "absolute",
    top: 0,
    left: 0,
    right: 0,
    bottom: 0,
    alignItems: "center",
    justifyContent: "center",
  },
  centerEmojiWrap: {
    flexDirection: "row",
    alignItems: "center",
  },
  centerEmoji: { fontSize: 64 },
  bigBanner: {
    position: "absolute",
    bottom: 140,
    backgroundColor: "rgba(0,0,0,0.72)",
    borderRadius: 20,
    paddingHorizontal: 16,
    paddingVertical: 8,
  },
  bigBannerText: { color: "#ffd60a", fontSize: 14, fontWeight: "800" },
  banner: {
    position: "absolute",
    top: 130,
    left: 16,
    right: 16,
    backgroundColor: "rgba(0,0,0,0.6)",
    borderRadius: 14,
    paddingHorizontal: 12,
    paddingVertical: 7,
  },
  bannerText: { color: "#fff", fontSize: 12 },
});
