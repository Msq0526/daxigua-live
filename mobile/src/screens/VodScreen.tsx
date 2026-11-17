import React, { useCallback, useEffect, useMemo, useState } from "react";
import {
  ActivityIndicator,
  FlatList,
  Image,
  Modal,
  Pressable,
  StyleSheet,
  Text,
  View,
} from "react-native";
import { vodApi, type VodCard } from "../api/client";
import VideoPlayer from "../components/VideoPlayer";

const ALL = "全部";

interface Props {
  /** 非会员点卡片 → 跳「我的」页开会员（MeScreen 内含 VIP 购买卡） */
  onGoMe: () => void;
}

/**
 * 影视点播（TVBox-lite 直连版，会员专享）：
 * - 列表只有封面/名称/分类（后端契约：列表永不返回地址）
 * - 点卡片调 /vod/:id/play：会员拿 playUrl 播放；非会员 403 → 引导开会员
 */
export default function VodScreen({ onGoMe }: Props) {
  const [cards, setCards] = useState<VodCard[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");
  const [cat, setCat] = useState(ALL);
  const [playing, setPlaying] = useState<VodCard | null>(null);
  const [playUrl, setPlayUrl] = useState<string | null>(null);
  const [playLoading, setPlayLoading] = useState(false);
  const [playError, setPlayError] = useState("");
  const [showVipGuide, setShowVipGuide] = useState(false);

  const load = useCallback(async () => {
    setLoading(true);
    setError("");
    try {
      setCards(await vodApi.list());
    } catch (e) {
      setError((e as Error).message || "加载失败");
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  const categories = useMemo(() => {
    const set = new Set(cards.map((c) => c.category));
    return [ALL, ...Array.from(set)];
  }, [cards]);

  const filtered = useMemo(
    () => (cat === ALL ? cards : cards.filter((c) => c.category === cat)),
    [cards, cat],
  );

  const open = useCallback(
    async (c: VodCard) => {
      setPlayError("");
      setPlayLoading(true);
      setPlaying(c);
      try {
        const r = await vodApi.play(c.id);
        setPlayUrl(r.playUrl);
      } catch (e) {
        const msg = (e as Error).message || "";
        setPlaying(null);
        if (msg.includes("会员")) {
          setShowVipGuide(true);
        } else {
          setPlayError(msg || "获取播放地址失败");
        }
      } finally {
        setPlayLoading(false);
      }
    },
    [],
  );

  const close = useCallback(() => {
    setPlaying(null);
    setPlayUrl(null);
    setPlayError("");
  }, []);

  if (playing) {
    return (
      <View style={styles.root}>
        <View style={styles.playBar}>
          <Pressable style={styles.backBtn} onPress={close}>
            <Text style={styles.backText}>← 返回</Text>
          </Pressable>
          <Text style={styles.playTitle} numberOfLines={1}>
            {playing.name}
          </Text>
        </View>
        <View style={styles.playerBox}>
          {playUrl ? (
            <VideoPlayer src={playUrl} live={false} />
          ) : (
            <View style={[styles.playerBox, styles.center]}>
              {playLoading ? (
                <ActivityIndicator color="#60a5fa" />
              ) : (
                <Text style={styles.tip}>{playError || "正在获取播放地址…"}</Text>
              )}
            </View>
          )}
        </View>
        <View style={styles.playMeta}>
          <Text style={styles.playMetaText}>{playing.category}</Text>
          <Text style={styles.playMetaText}>👑 会员专享</Text>
        </View>
      </View>
    );
  }

  return (
    <View style={styles.root}>
      <View style={styles.header}>
        <Text style={styles.title}>🎬 影视</Text>
        <Text style={styles.subtitle}>会员专享 · 点击卡片观看</Text>
      </View>

      <View style={styles.chips}>
        {categories.map((c) => {
          const active = c === cat;
          return (
            <Pressable
              key={c}
              style={[styles.chip, active && styles.chipActive]}
              onPress={() => setCat(c)}
            >
              <Text style={[styles.chipText, active && styles.chipTextActive]}>{c}</Text>
            </Pressable>
          );
        })}
      </View>

      {loading ? (
        <View style={styles.center}>
          <ActivityIndicator color="#60a5fa" />
        </View>
      ) : error ? (
        <View style={styles.center}>
          <Text style={styles.tip}>{error}</Text>
          <Pressable style={styles.retryBtn} onPress={() => void load()}>
            <Text style={styles.backText}>重试</Text>
          </Pressable>
        </View>
      ) : (
        <FlatList
          data={filtered}
          keyExtractor={(item) => item.id}
          contentContainerStyle={{ padding: 12, paddingBottom: 90 }}
          numColumns={2}
          columnWrapperStyle={{ justifyContent: "space-between" }}
          renderItem={({ item }) => (
            <Pressable style={styles.card} onPress={() => void open(item)}>
              <View style={styles.cover}>
                {item.cover ? (
                  <Image
                    source={{ uri: item.cover }}
                    style={StyleSheet.absoluteFill}
                    resizeMode="cover"
                  />
                ) : (
                  <Text style={styles.coverFallback}>🎞️</Text>
                )}
                <View style={styles.vipBadge}>
                  <Text style={styles.vipBadgeText}>👑 会员</Text>
                </View>
              </View>
              <Text style={styles.cardName} numberOfLines={1}>
                {item.name}
              </Text>
              <Text style={styles.cardCat}>{item.category}</Text>
            </Pressable>
          )}
          ListEmptyComponent={
            <View style={styles.center}>
              <Text style={styles.tip}>暂无影视内容，敬请期待</Text>
            </View>
          }
        />
      )}

      {/* 非会员引导：开通会员后可观看 */}
      <Modal visible={showVipGuide} transparent animationType="fade" onRequestClose={() => setShowVipGuide(false)}>
        <View style={styles.mask}>
          <View style={styles.guideBox}>
            <Text style={styles.guideTitle}>👑 开通会员后可观看</Text>
            <Text style={styles.guideText}>
              影视内容为会员专享。开通 / 续费会员后即可无限观看，也可畅看全站付费直播间。
            </Text>
            <View style={styles.guideRow}>
              <Pressable style={styles.guideCancel} onPress={() => setShowVipGuide(false)}>
                <Text style={styles.guideCancelText}>稍后再说</Text>
              </Pressable>
              <Pressable
                style={styles.guideOk}
                onPress={() => {
                  setShowVipGuide(false);
                  onGoMe();
                }}
              >
                <Text style={styles.guideOkText}>去开通会员</Text>
              </Pressable>
            </View>
          </View>
        </View>
      </Modal>
    </View>
  );
}

const styles = StyleSheet.create({
  root: { flex: 1, backgroundColor: "#0b0f17" },
  center: { flex: 1, alignItems: "center", justifyContent: "center", padding: 24 },
  header: { paddingHorizontal: 16, paddingTop: 14, paddingBottom: 4 },
  title: { color: "#f1f5f9", fontSize: 20, fontWeight: "700" },
  subtitle: { color: "#64748b", fontSize: 12, marginTop: 2 },
  chips: { flexDirection: "row", flexWrap: "wrap", gap: 8, paddingHorizontal: 16, paddingVertical: 10 },
  chip: {
    paddingHorizontal: 12,
    paddingVertical: 5,
    borderRadius: 999,
    backgroundColor: "#1e293b",
  },
  chipActive: { backgroundColor: "#2563eb" },
  chipText: { color: "#94a3b8", fontSize: 13 },
  chipTextActive: { color: "#fff", fontWeight: "700" },
  card: {
    width: "48.5%",
    marginBottom: 12,
    borderRadius: 10,
    overflow: "hidden",
    backgroundColor: "#111827",
  },
  cover: {
    aspectRatio: 16 / 9,
    backgroundColor: "#0f172a",
    alignItems: "center",
    justifyContent: "center",
  },
  coverFallback: { fontSize: 30 },
  vipBadge: {
    position: "absolute",
    top: 6,
    right: 6,
    backgroundColor: "rgba(0,0,0,.65)",
    paddingHorizontal: 8,
    paddingVertical: 2,
    borderRadius: 999,
  },
  vipBadgeText: { color: "#fbbf24", fontSize: 11 },
  cardName: { color: "#e5e7eb", fontSize: 14, fontWeight: "600", paddingHorizontal: 10, marginTop: 8 },
  cardCat: { color: "#6b7280", fontSize: 12, paddingHorizontal: 10, marginTop: 2, marginBottom: 10 },
  tip: { color: "#64748b", fontSize: 14, textAlign: "center" },
  retryBtn: {
    marginTop: 12,
    paddingHorizontal: 18,
    paddingVertical: 8,
    borderRadius: 8,
    backgroundColor: "#1e293b",
  },
  backBtn: { paddingHorizontal: 12, paddingVertical: 6, borderRadius: 8, backgroundColor: "#1e293b" },
  backText: { color: "#e5e7eb", fontSize: 14 },
  playBar: {
    flexDirection: "row",
    alignItems: "center",
    gap: 10,
    paddingHorizontal: 12,
    paddingVertical: 10,
  },
  playTitle: { color: "#f1f5f9", fontSize: 16, fontWeight: "700", flex: 1 },
  playerBox: { width: "100%", aspectRatio: 16 / 9, backgroundColor: "#000" },
  playMeta: {
    flexDirection: "row",
    justifyContent: "space-between",
    paddingHorizontal: 14,
    paddingVertical: 10,
  },
  playMetaText: { color: "#64748b", fontSize: 12 },
  mask: { flex: 1, backgroundColor: "rgba(0,0,0,.6)", alignItems: "center", justifyContent: "center" },
  guideBox: {
    width: "82%",
    backgroundColor: "#111827",
    borderRadius: 14,
    padding: 20,
  },
  guideTitle: { color: "#fbbf24", fontSize: 17, fontWeight: "700", textAlign: "center" },
  guideText: { color: "#9ca3af", fontSize: 13, lineHeight: 20, marginTop: 10, textAlign: "center" },
  guideRow: { flexDirection: "row", gap: 10, marginTop: 18 },
  guideCancel: {
    flex: 1,
    paddingVertical: 10,
    borderRadius: 10,
    backgroundColor: "#1e293b",
    alignItems: "center",
  },
  guideCancelText: { color: "#94a3b8", fontSize: 14 },
  guideOk: {
    flex: 1,
    paddingVertical: 10,
    borderRadius: 10,
    backgroundColor: "#dc2626",
    alignItems: "center",
  },
  guideOkText: { color: "#fff", fontSize: 14, fontWeight: "700" },
});
