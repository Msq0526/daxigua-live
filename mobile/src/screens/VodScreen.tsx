import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  ActivityIndicator,
  FlatList,
  Image,
  Modal,
  Pressable,
  RefreshControl,
  ScrollView,
  StyleSheet,
  Text,
  View,
} from "react-native";
import { tagsApi, vodApi, type TagRow, type VodCard } from "../api/client";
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
 * - 标签筛选（对齐 Web 端 Vod 页）：「全部 + 各标签」一行，点标签走 /vod/list?tag=<id> 重拉列表；
 *   分类行是基于当前列表的本地二次筛选（与标签是「且」的关系，切标签不清分类）
 */
export default function VodScreen({ onGoMe }: Props) {
  const [cards, setCards] = useState<VodCard[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");
  const [cat, setCat] = useState(ALL);
  const [tags, setTags] = useState<TagRow[]>([]);
  const [activeTag, setActiveTag] = useState(""); // ""=全部；否则为标签 id
  const [playing, setPlaying] = useState<VodCard | null>(null);
  const [playUrl, setPlayUrl] = useState<string | null>(null);
  const [playLoading, setPlayLoading] = useState(false);
  const [playError, setPlayError] = useState("");
  const [showVipGuide, setShowVipGuide] = useState(false);
  const listRef = useRef<FlatList<VodCard>>(null);
  const reqId = useRef(0); // 竞态防护：连点标签 / 重试时过期响应丢弃（同 ListScreen）

  // 列表跟随标签重拉：activeTag 为空走全量，否则只取该标签下的点播（卡片附带 tagIds）
  const load = useCallback(async () => {
    const myReq = ++reqId.current;
    setLoading(true);
    setError("");
    // 从顶部开始看：切标签前列表可能滚到很下面，新内容更少时会停在空白处
    listRef.current?.scrollToOffset({ offset: 0, animated: false });
    try {
      const list = await vodApi.list(activeTag || undefined);
      if (myReq !== reqId.current) return; // 过期响应丢弃
      setCards(Array.isArray(list) ? list : []);
    } catch (e) {
      if (myReq === reqId.current) setError((e as Error).message || "加载失败");
    } finally {
      if (myReq === reqId.current) setLoading(false);
    }
  }, [activeTag]);

  useEffect(() => {
    void load();
  }, [load]);

  // 标签列表拉一次（/tags/list，登录可见）：拿不到或是空 → 不出标签行，页面与原来一致（不报错，对齐 Web 端）
  useEffect(() => {
    tagsApi
      .list()
      .then((rows) => setTags(Array.isArray(rows) ? rows.filter((t) => t?.id) : []))
      .catch(() => {
        /* 标签不可用：不出标签行，不影响影视列表 */
      });
  }, []);

  // 点标签 = 只看该标签；再点一次已选中的标签 = 回到「全部」
  const pickTag = useCallback((id: string) => {
    setActiveTag((cur) => (cur === id ? "" : id));
  }, []);

  // 分类行跟随当前列表（与 Web 端同口径）：标签视图下只列该标签下视频的分类
  const categories = useMemo(() => {
    const set = new Set(cards.map((c) => c.category));
    return [ALL, ...Array.from(set)];
  }, [cards]);

  // 之前选中的分类在切标签后的列表里已不存在 → 按「全部」展示，不然会停在空列表、像是这个标签没内容
  const curCat = categories.includes(cat) ? cat : ALL;

  const filtered = useMemo(
    () => (curCat === ALL ? cards : cards.filter((c) => c.category === curCat)),
    [cards, curCat],
  );

  // 卡片上的标签名（tagIds → 名称）：全量列表不带 tagIds，所以只有标签视图下有
  const tagNamesByCard = useMemo(() => {
    const nameOf = new Map<string, string>(tags.map((t) => [t.id, t.name] as const));
    const out = new Map<string, string>();
    for (const c of cards) {
      const names = (c.tagIds ?? []).map((id) => nameOf.get(id) ?? "").filter(Boolean);
      if (names.length > 0) out.set(c.id, names.join(" · "));
    }
    return out;
  }, [cards, tags]);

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
        <Text style={styles.title}>影视</Text>
        <Text style={styles.subtitle}>会员专享 · 点击卡片观看</Text>
      </View>

      {/* 标签筛选行（全部 + 各标签，横向滚动）：站点没有标签 / 标签接口失败时整行不出，页面与原来一致 */}
      {tags.length > 0 ? (
        <ScrollView
          horizontal
          showsHorizontalScrollIndicator={false}
          style={styles.tagScroll}
          contentContainerStyle={styles.tagRow}
        >
          {[{ id: "", name: ALL }, ...tags].map((t) => {
            const active = activeTag === t.id;
            return (
              <Pressable
                key={t.id || "all"}
                style={[styles.chip, styles.tagChip, active && styles.chipActive]}
                onPress={() => pickTag(t.id)}
              >
                <Text style={[styles.chipText, active && styles.chipTextActive]} numberOfLines={1}>
                  {t.name}
                </Text>
              </Pressable>
            );
          })}
        </ScrollView>
      ) : null}

      <View style={styles.chips}>
        {categories.map((c) => {
          const active = c === curCat;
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

      {loading && cards.length === 0 ? (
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
          ref={listRef}
          data={filtered}
          extraData={tagNamesByCard}
          keyExtractor={(item) => item.id}
          contentContainerStyle={{ padding: 12, paddingBottom: 90 }}
          numColumns={2}
          columnWrapperStyle={{ justifyContent: "space-between" }}
          refreshControl={
            <RefreshControl refreshing={loading} onRefresh={() => void load()} tintColor="#60a5fa" />
          }
          renderItem={({ item }) => {
            const tagLine = tagNamesByCard.get(item.id);
            return (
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
                <Text style={tagLine ? [styles.cardCat, styles.cardCatTight] : styles.cardCat}>
                  {item.category}
                </Text>
                {tagLine ? (
                  <Text style={styles.cardTags} numberOfLines={1}>
                    🏷 {tagLine}
                  </Text>
                ) : null}
              </Pressable>
            );
          }}
          ListEmptyComponent={
            <View style={styles.center}>
              <Text style={styles.tip}>
                {activeTag ? "该标签下暂无内容" : "暂无影视内容，敬请期待"}
              </Text>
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
  // 标签行：横向滚动（多了一行，下边距收窄，和分类行之间留 12）。
  // 横向 ScrollView 默认 flexGrow: 1：列表内容不满一屏时它会分走一半空余高度，chip 被拉成竖着的长条（真机上实测到）→ 不许它伸展
  tagScroll: { flexGrow: 0, flexShrink: 0 },
  tagRow: { alignItems: "center", gap: 8, paddingHorizontal: 16, paddingTop: 10, paddingBottom: 2 },
  // 标签名最长 64 字：超长的截断成省略号，不让一个 chip 占满整屏
  tagChip: { maxWidth: 260 },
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
  // 卡片带标签行时，分类行的下边距挪到标签行上（卡片底边距保持不变）
  cardCatTight: { marginBottom: 0 },
  cardTags: { color: "#60a5fa", fontSize: 11, paddingHorizontal: 10, marginTop: 2, marginBottom: 10 },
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
