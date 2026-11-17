import React, { useCallback, useEffect, useRef, useState } from "react";
import {
  FlatList,
  Image,
  Pressable,
  RefreshControl,
  ScrollView,
  StyleSheet,
  Text,
  TextInput,
  View,
} from "react-native";
import { roomApi, systemApi, vodApi, type RoomListItem } from "../api/client";

interface Props {
  onOpenRoom: (roomId: string) => void;
  onOpenVod: (vodId: string) => void;
}

/** 后端 categories 未就绪时的默认分区 */
const DEFAULT_CATEGORIES = ["全部", "娱乐直播", "热门影视"];

/** 热门影视影片卡片（/vod/hot，无 url 字段） */
interface VodHotCard {
  id: string;
  name: string;
  cover?: string | null;
  category: string;
  playCount?: number;
}

export default function ListScreen({ onOpenRoom, onOpenVod }: Props) {
  const [rooms, setRooms] = useState<RoomListItem[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");

  const [categories, setCategories] = useState<string[]>(DEFAULT_CATEGORIES);
  const [category, setCategory] = useState(""); // "" = 全部
  const [query, setQuery] = useState("");
  const [searchText, setSearchText] = useState("");
  const [hotVods, setHotVods] = useState<VodHotCard[]>([]);
  const [needLogin, setNeedLogin] = useState(false);
  const debounceRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  // 分区：读 /system/config 的 categories，失败用默认六分区
  useEffect(() => {
    systemApi
      .config()
      .then((cfg) => {
        const cats = (cfg.categories ?? []).filter(
          (c) => typeof c === "string" && c.length > 0,
        );
        if (cats.length > 0) setCategories(cats);
      })
      .catch(() => {
        /* 保持默认分区 */
      });
  }, []);

  const load = useCallback(async () => {
    setError("");
    // 「热门影视」分区：拉影片播放量 top100（不请求房间列表）
    if (category === "热门影视") {
      try {
        const hot = await vodApi.hot();
        setHotVods(hot ?? []);
        setNeedLogin(false);
        setError("");
      } catch (e) {
        const msg = (e as Error).message ?? "";
        if (msg.includes("401") || msg.includes("认证") || msg.includes("登录")) {
          setNeedLogin(true);
          setHotVods([]);
        } else {
          setError(msg || "热门影视加载失败");
        }
      } finally {
        setLoading(false);
      }
      return;
    }
    try {
      const all = await roomApi.list({
        q: query || undefined,
        category: category || undefined,
      });
      setRooms(all ?? []);
    } catch (e) {
      // 搜索/分区参数可能后端未就绪，回退一次不带参数的请求
      if (query || category) {
        try {
          const all = await roomApi.list();
          setRooms(all ?? []);
        } catch (e2) {
          setError((e2 as Error).message);
        }
      } else {
        setError((e as Error).message);
      }
    } finally {
      setLoading(false);
    }
  }, [query, category]);

  useEffect(() => {
    void load();
    const timer = setInterval(load, 8000); // 广场 8s 轮询
    return () => clearInterval(timer);
  }, [load]);

  // 搜索防抖 400ms（回车提交由 onSubmitEditing 直接触发）
  const onSearchChange = (text: string) => {
    setSearchText(text);
    if (debounceRef.current) clearTimeout(debounceRef.current);
    debounceRef.current = setTimeout(() => setQuery(text.trim()), 400);
  };

  useEffect(() => {
    return () => {
      if (debounceRef.current) clearTimeout(debounceRef.current);
    };
  }, []);

  const submitSearch = () => {
    if (debounceRef.current) clearTimeout(debounceRef.current);
    setQuery(searchText.trim());
  };

  const pickCategory = (cat: string) => {
    // 「全部」分区用空字符串表示，不传 category 参数
    setCategory(isAll(cat) ? "" : cat);
  };

  const live = rooms.filter((r) => r.status === "active");
  const rest = rooms.filter((r) => r.status !== "active");
  const data = [...live, ...rest];

  const isAll = (c: string) => c === "全部" || c === categories[0];
  const catActive = (c: string) => (category === "" ? isAll(c) : category === c);

  return (
    <View style={styles.wrap}>
      {/* 搜索框 */}
      <View style={styles.searchRow}>
        <View style={styles.searchBox}>
          <Text style={styles.searchIcon}>🔍</Text>
          <TextInput
            style={styles.searchInput}
            placeholder="搜索直播间"
            placeholderTextColor="#475569"
            value={searchText}
            onChangeText={onSearchChange}
            onSubmitEditing={submitSearch}
            returnKeyType="search"
            autoCapitalize="none"
            autoCorrect={false}
          />
          {searchText.length > 0 ? (
            <Pressable hitSlop={8} onPress={() => onSearchChange("")}>
              <Text style={styles.searchClear}>✕</Text>
            </Pressable>
          ) : null}
        </View>
      </View>

      {/* 分区块 */}
      <View style={styles.catsWrap}>
        <ScrollView
          horizontal
          showsHorizontalScrollIndicator={false}
          contentContainerStyle={styles.catsRow}
        >
          {categories.map((cat) => (
            <Pressable
              key={cat}
              style={[styles.catBtn, catActive(cat) && styles.catBtnActive]}
              onPress={() => pickCategory(cat)}
            >
              <Text style={[styles.catText, catActive(cat) && styles.catTextActive]}>
                {cat}
              </Text>
            </Pressable>
          ))}
        </ScrollView>
      </View>

      {error ? <Text style={styles.error}>{error}</Text> : null}
      {category === "热门影视" ? (
        needLogin ? (
          <Text style={styles.empty}>
            登录后可浏览热门影视（会员专享内容）
          </Text>
        ) : (
          <FlatList
            data={hotVods}
            keyExtractor={(item) => item.id}
            contentContainerStyle={{ padding: 12, paddingBottom: 40 }}
            refreshControl={<RefreshControl refreshing={loading} onRefresh={load} tintColor="#60a5fa" />}
            ListEmptyComponent={
              !loading ? <Text style={styles.empty}>暂无影视内容，敬请期待</Text> : undefined
            }
            renderItem={({ item, index }) => (
              <Pressable style={styles.card} onPress={() => onOpenVod(item.id)}>
                <View style={styles.thumbBox}>
                  {item.cover ? (
                    <Image
                      source={{ uri: item.cover }}
                      style={{ width: "100%", height: 110, borderRadius: 10 }}
                      resizeMode="cover"
                    />
                  ) : (
                    <View style={[styles.thumbPlaceholder, { height: 110 }]}>
                      <Text style={styles.thumbText}>🎬</Text>
                    </View>
                  )}
                  {index < 3 ? (
                    <View style={[styles.badgeLive, { backgroundColor: "#b45309" }]}>
                      <Text style={styles.badgeLiveText}>🔥 No.{index + 1}</Text>
                    </View>
                  ) : null}
                  <View style={styles.badgePaid}>
                    <Text style={styles.badgePaidText}>👑</Text>
                  </View>
                </View>
                <View style={styles.info}>
                  <Text style={styles.title} numberOfLines={1}>
                    {item.name}
                  </Text>
                  <Text style={styles.meta}>
                    {item.category} · ▶️ {item.playCount ?? 0} 次播放 · 会员专享
                  </Text>
                </View>
              </Pressable>
            )}
          />
        )
      ) : (
      <FlatList
        data={data}
        keyExtractor={(item) => item.id}
        contentContainerStyle={{ padding: 12, paddingBottom: 40 }}
        refreshControl={<RefreshControl refreshing={loading} onRefresh={load} tintColor="#60a5fa" />}
        ListEmptyComponent={
          !loading ? (
            <Text style={styles.empty}>{query ? `没有找到「${query}」相关直播间` : "还没有直播间"}</Text>
          ) : undefined
        }
        renderItem={({ item }) => (
          <Pressable style={styles.card} onPress={() => onOpenRoom(item.id)}>
            <View style={styles.thumbBox}>
              <View style={styles.thumbPlaceholder}>
                <Text style={styles.thumbText}>{item.title.slice(0, 2)}</Text>
              </View>
              {item.status === "active" ? (
                <View style={styles.badgeLive}>
                  <Text style={styles.badgeLiveText}>直播中</Text>
                </View>
              ) : (
                <View style={styles.badgeIdle}>
                  <Text style={styles.badgeIdleText}>未开播</Text>
                </View>
              )}
              {item.isPaid ? (
                <View style={styles.badgePaid}>
                  <Text style={styles.badgePaidText}>💰</Text>
                </View>
              ) : null}
            </View>
            <View style={styles.info}>
              <Text style={styles.title} numberOfLines={1}>
                {item.title}
              </Text>
              <Text style={styles.meta}>
                {item.category ? `${item.category} · ` : ""}
                {item.viewerCount ?? 0} 人在看
              </Text>
              {item.announcement ? (
                <Text style={styles.announce} numberOfLines={1}>
                  {item.announcement}
                </Text>
              ) : null}
            </View>
          </Pressable>
        )}
      />
      )}
    </View>
  );
}

const styles = StyleSheet.create({
  wrap: { flex: 1, backgroundColor: "#0b0f17" },
  searchRow: {
    paddingHorizontal: 12,
    paddingTop: 8,
  },
  searchBox: {
    flexDirection: "row",
    alignItems: "center",
    backgroundColor: "#141a24",
    borderRadius: 10,
    paddingHorizontal: 10,
    height: 38,
  },
  searchIcon: { fontSize: 14, marginRight: 6 },
  searchInput: {
    flex: 1,
    color: "#e5e7eb",
    fontSize: 14,
    paddingVertical: 0,
  },
  searchClear: { color: "#64748b", fontSize: 14, paddingHorizontal: 4 },
  catsWrap: { marginTop: 8 },
  catsRow: { paddingHorizontal: 12, gap: 8, paddingBottom: 2 },
  catBtn: {
    paddingHorizontal: 14,
    paddingVertical: 6,
    borderRadius: 999,
    backgroundColor: "#141a24",
  },
  catBtnActive: { backgroundColor: "#1d4ed8" },
  catText: { color: "#8b97a8", fontSize: 13 },
  catTextActive: { color: "#fff", fontWeight: "600" },
  card: {
    flexDirection: "row",
    backgroundColor: "#141a24",
    borderRadius: 12,
    marginBottom: 12,
    overflow: "hidden",
  },
  thumbBox: { width: 132, height: 78, backgroundColor: "#0f1520" },
  thumbPlaceholder: { flex: 1, alignItems: "center", justifyContent: "center" },
  thumbText: { color: "#334155", fontSize: 22, fontWeight: "700" },
  badgeLive: {
    position: "absolute",
    left: 6,
    top: 6,
    backgroundColor: "#dc2626",
    paddingHorizontal: 6,
    paddingVertical: 2,
    borderRadius: 4,
  },
  badgeLiveText: { color: "#fff", fontSize: 10, fontWeight: "600" },
  badgeIdle: {
    position: "absolute",
    left: 6,
    top: 6,
    backgroundColor: "rgba(0,0,0,.55)",
    paddingHorizontal: 6,
    paddingVertical: 2,
    borderRadius: 4,
  },
  badgeIdleText: { color: "#cbd5e1", fontSize: 10 },
  badgePaid: {
    position: "absolute",
    right: 6,
    top: 6,
    backgroundColor: "rgba(0,0,0,.55)",
    paddingHorizontal: 5,
    paddingVertical: 2,
    borderRadius: 4,
  },
  badgePaidText: { fontSize: 12 },
  info: { flex: 1, padding: 10, justifyContent: "center" },
  title: { color: "#e5e7eb", fontSize: 15, fontWeight: "600" },
  meta: { color: "#8b97a8", fontSize: 12, marginTop: 4 },
  announce: { color: "#64748b", fontSize: 11, marginTop: 4 },
  empty: { color: "#64748b", textAlign: "center", marginTop: 60 },
  error: { color: "#f87171", padding: 12 },
});
