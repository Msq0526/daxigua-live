import React, { useCallback, useEffect, useRef, useState } from "react";
import {
  ActivityIndicator,
  FlatList,
  Image,
  ListRenderItem,
  Pressable,
  RefreshControl,
  ScrollView,
  StyleSheet,
  Text,
  TextInput,
  View,
} from "react-native";
import {
  plazaApi,
  roomApi,
  systemApi,
  tagsApi,
  vodApi,
  type PlazaPage,
  type PlazaRoom,
  type RoomListItem,
  type TagRow,
} from "../api/client";

interface Props {
  onOpenRoom: (roomId: string) => void;
  onOpenVod: (vodId: string) => void;
}

/**
 * 广场四标签（与 Web 端一致）：
 * - 全部：所有房，娱乐直播排最前
 * - 娱乐直播：normal active 房
 * - 热门直播：观看数 top50 降序
 * - 精彩直播：redirect 房，分页每页 50
 * 数据走 /room/plaza 聚合接口；服务端未上线时降级 /room/list 本地派生同口径数据。
 */
type TabKey = "" | "entertainment" | "hot" | "wonderful";

const PLAZA_TABS: { label: string; key: TabKey }[] = [
  { label: "全部", key: "" },
  { label: "娱乐直播", key: "entertainment" },
  { label: "热门直播", key: "hot" },
  { label: "精彩直播", key: "wonderful" },
];

const WOND_PAGE_SIZE = 50;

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

/** 降级口径：与 Web 广场一致（rooms 里 roomType 缺省视为 normal） */
const isNormal = (r: RoomListItem) => (r.roomType ?? "normal") === "normal";
const isRedirect = (r: RoomListItem) => r.roomType === "redirect";

export default function ListScreen({ onOpenRoom, onOpenVod }: Props) {
  // 「热门影视」经典分区入口保留（categories 配置驱动，与四标签并存）
  const [categories, setCategories] = useState<string[]>(DEFAULT_CATEGORIES);
  const [legacyCategory, setLegacyCategory] = useState<string | null>(null); // null = 不在热门影视分区
  const [tab, setTab] = useState<TabKey>(""); // 四标签当前项
  const [rooms, setRooms] = useState<PlazaRoom[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");

  // 精彩直播分页状态
  const [wondRooms, setWondRooms] = useState<PlazaRoom[]>([]);
  const [wondPage, setWondPage] = useState(1);
  const [wondHasMore, setWondHasMore] = useState(false);
  const [wondLoadingMore, setWondLoadingMore] = useState(false);
  const wondReqId = useRef(0); // 竞态防护：切标签/翻页过期响应丢弃

  // 精彩直播标签二级筛选（全动态，对齐 Web 端：/tags/list 拉取，wonderful tab 下 chips 展示）
  const [tagList, setTagList] = useState<TagRow[]>([]);
  const [wondTag, setWondTag] = useState<string>(""); // "" = 全部

  const [query, setQuery] = useState("");
  const [searchText, setSearchText] = useState("");
  const [hotVods, setHotVods] = useState<VodHotCard[]>([]);
  const [needLogin, setNeedLogin] = useState(false);
  const [plazaDegraded, setPlazaDegraded] = useState(false); // /room/plaza 不可用，已降级
  const debounceRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  // 分区：读 /system/config 的 categories，失败用默认分区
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

  // 动态标签（全动态体系）：/tags/list 拉取，精彩直播 tab 下 chips 二级筛选
  // 挂载时拉一次 + 切到精彩直播时重拉（登录态就绪后重试，避免启动早于 token 导致 401 空列表）
  useEffect(() => {
    if (tab !== "wonderful") return;
    tagsApi
      .list()
      .then((tags) => setTagList(Array.isArray(tags) ? tags : []))
      .catch(() => {
        /* 标签不可用则不出 chips（仅四标签） */
      });
  }, [tab]);

  /** 「热门影视」分区：拉影片播放量 top100（不请求房间列表） */
  const loadHotVods = useCallback(async () => {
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
  }, []);

  /** 降级：/room/list 全量拉取后按四标签口径本地派生 */
  const deriveFromList = useCallback(
    async (
      key: TabKey,
      page: number,
    ): Promise<{ rooms: PlazaRoom[]; hasMore: boolean }> => {
      const all = await roomApi.list(query ? { q: query } : undefined);
      const list = all ?? [];
      let rooms: PlazaRoom[];
      switch (key) {
        case "entertainment":
          rooms = list.filter((r) => isNormal(r) && r.status === "active");
          break;
        case "hot":
          rooms = [...list]
            .filter((r) => r.status === "active")
            .sort((a, b) => (b.viewerCount ?? 0) - (a.viewerCount ?? 0))
            .slice(0, 50);
          break;
        case "wonderful": {
          const red = list.filter(isRedirect);
          const start = (page - 1) * WOND_PAGE_SIZE;
          rooms = red.slice(start, start + WOND_PAGE_SIZE);
          return { rooms, hasMore: start + WOND_PAGE_SIZE < red.length };
        }
        default: {
          // 全部：直播中优先，娱乐直播（normal）排最前
          const live = list.filter((r) => r.status === "active");
          const ent = live.filter(isNormal);
          const restLive = live.filter((r) => !isNormal(r));
          const idle = list.filter((r) => r.status !== "active");
          rooms = [...ent, ...restLive, ...idle];
        }
      }
      return { rooms, hasMore: false };
    },
    [query],
  );

  // 四标签主加载：tab/query 变化或下拉刷新时整页重置
  const load = useCallback(async () => {
    if (legacyCategory === "热门影视") {
      await loadHotVods();
      return;
    }
    setError("");
    const myReq = ++wondReqId.current;
    setLoading(true);
    try {
      let result: { rooms: PlazaRoom[]; hasMore: boolean };
      // 搜索词非空时不走 plaza（契约无 q 参数）：直接本地派生，保证四标签下搜索可用
      if (query) {
        result = await deriveFromList(tab, 1);
        setPlazaDegraded(true);
      } else {
        try {
          // 精彩直播 tab 带标签筛选（wondTag="" 为全部，接口 tag 参数仅 wonderful 生效）
          result = await plazaApi.page(tab, 1, WOND_PAGE_SIZE, wondTag || undefined);
          setPlazaDegraded(false);
        } catch {
          // plaza 未上线/失败：降级 /room/list 同口径派生
          result = await deriveFromList(tab, 1);
          setPlazaDegraded(true);
        }
      }
      if (myReq !== wondReqId.current) return; // 过期响应丢弃
      if (tab === "wonderful") {
        setWondRooms(result.rooms);
        setWondPage(1);
        setWondHasMore(result.hasMore);
      } else {
        setRooms(result.rooms);
      }
    } catch (e) {
      if (myReq === wondReqId.current) setError((e as Error).message);
    } finally {
      if (myReq === wondReqId.current) setLoading(false);
    }
  }, [tab, query, legacyCategory, loadHotVods, deriveFromList, wondTag]);

  useEffect(() => {
    void load();
    // 精彩直播是分页拉取，不做 8s 轮询（避免翻页时重复加载第一页）；
    // 其余标签保持广场 8s 轮询
    if (tab === "wonderful") return;
    const timer = setInterval(() => void load(), 8000);
    return () => clearInterval(timer);
  }, [load, tab]);

  /** 精彩直播加载更多（只对 wonderful 生效） */
  const loadMoreWonderful = useCallback(async () => {
    if (tab !== "wonderful" || wondLoadingMore || !wondHasMore) return;
    setWondLoadingMore(true);
    const next = wondPage + 1;
    const myReq = ++wondReqId.current;
    try {
      let result: { rooms: PlazaRoom[]; hasMore: boolean };
      try {
        result = await plazaApi.page("wonderful", next, WOND_PAGE_SIZE, wondTag || undefined);
        setPlazaDegraded(false);
      } catch {
        result = await deriveFromList("wonderful", next);
        setPlazaDegraded(true);
      }
      if (myReq !== wondReqId.current) return;
      setWondRooms((prev) => {
        const seen = new Set(prev.map((r) => r.id));
        return [...prev, ...result.rooms.filter((r) => !seen.has(r.id))];
      });
      setWondPage(next);
      setWondHasMore(result.hasMore);
    } catch (e) {
      if (myReq === wondReqId.current) setError((e as Error).message);
    } finally {
      if (myReq === wondReqId.current) setWondLoadingMore(false);
    }
  }, [tab, wondLoadingMore, wondHasMore, wondPage, deriveFromList]);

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

  const isAll = (c: string) => c === "全部" || c === categories[0];

  const pickTab = (key: TabKey) => {
    setLegacyCategory(null);
    // 切走精彩直播时清标签筛选（重进重拉）
    if (key !== "wonderful") setWondTag("");
    setTab(key);
  };

  const pickLegacyCategory = (cat: string) => {
    // 「全部」分区回到四标签的「全部」；其他分区（热门影视）单独渲染
    setLegacyCategory(isAll(cat) ? null : cat);
    if (isAll(cat)) setTab("");
  };

  const currentTab = PLAZA_TABS.find((t) => t.key === tab) ?? PLAZA_TABS[0];
  const data = tab === "wonderful" ? wondRooms : rooms;

  const renderRoom: ListRenderItem<PlazaRoom> = useCallback(({ item }) => {
    // redirect 房：卡片徽标用「精彩直播」，不出现来源房相关字样
    const redirect = item.roomType === "redirect";
    return (
      <Pressable style={styles.card} onPress={() => onOpenRoom(item.id)}>
        <View style={styles.thumbBox}>
          <View style={styles.thumbPlaceholder}>
            <Text style={styles.thumbText}>{item.title.slice(0, 2)}</Text>
          </View>
          {item.status === "active" ? (
            <View style={styles.badgeLive}>
              <Text style={styles.badgeLiveText}>直播中</Text>
            </View>
          ) : redirect ? (
            <View style={styles.badgeWonderful}>
              <Text style={styles.badgeWonderfulText}>精彩直播</Text>
            </View>
          ) : (
            <View style={styles.badgeIdle}>
              <Text style={styles.badgeIdleText}>未开播</Text>
            </View>
          )}
          {redirect ? (
            <View style={styles.badgeWonderfulCorner}>
              <Text style={styles.badgeWonderfulCornerText}>📺</Text>
            </View>
          ) : item.isPaid ? (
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
    );
  }, [onOpenRoom]);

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

      {/* 广场四标签（与 Web 一致） */}
      <View style={styles.catsWrap}>
        <ScrollView
          horizontal
          showsHorizontalScrollIndicator={false}
          contentContainerStyle={styles.catsRow}
        >
          {PLAZA_TABS.map((t) => (
            <Pressable
              key={t.label}
              style={[styles.catBtn, legacyCategory === null && tab === t.key && styles.catBtnActive]}
              onPress={() => pickTab(t.key)}
            >
              <Text
                style={[
                  styles.catText,
                  legacyCategory === null && tab === t.key && styles.catTextActive,
                ]}
              >
                {t.label}
              </Text>
            </Pressable>
          ))}
          {/* 经典分区（热门影视等）保留在四标签右侧 */}
          {categories
            .filter((c) => !isAll(c))
            .map((cat) => (
              <Pressable
                key={cat}
                style={[styles.catBtn, legacyCategory === cat && styles.catBtnActive]}
                onPress={() => pickLegacyCategory(cat)}
              >
                <Text style={[styles.catText, legacyCategory === cat && styles.catTextActive]}>
                  {cat}
                </Text>
              </Pressable>
            ))}
        </ScrollView>
      </View>

      {/* 精彩直播标签二级筛选 chips（全动态：/tags/list，仅 wonderful tab 显示） */}
      {legacyCategory === null && tab === "wonderful" && tagList.length > 0 ? (
        <View style={styles.catsWrap}>
          <ScrollView
            horizontal
            showsHorizontalScrollIndicator={false}
            contentContainerStyle={styles.catsRow}
          >
            <Pressable
              style={[styles.catBtn, wondTag === "" && styles.catBtnActive]}
              onPress={() => setWondTag("")}
            >
              <Text style={[styles.catText, wondTag === "" && styles.catTextActive]}>全部</Text>
            </Pressable>
            {tagList.map((tg) => (
              <Pressable
                key={tg.id}
                style={[styles.catBtn, wondTag === tg.id && styles.catBtnActive]}
                onPress={() => setWondTag(tg.id)}
              >
                <Text style={[styles.catText, wondTag === tg.id && styles.catTextActive]}>
                  {tg.name}
                </Text>
              </Pressable>
            ))}
          </ScrollView>
        </View>
      ) : null}

      {plazaDegraded && legacyCategory === null ? (
        <Text style={styles.degradedTip}>广场服务升级中，已切换本地排序</Text>
      ) : null}
      {error ? <Text style={styles.error}>{error}</Text> : null}

      {legacyCategory === "热门影视" ? (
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
          extraData={tab}
          keyExtractor={(item) => item.id}
          contentContainerStyle={{ padding: 12, paddingBottom: 40 }}
          refreshControl={<RefreshControl refreshing={loading} onRefresh={load} tintColor="#60a5fa" />}
          ListEmptyComponent={
            !loading ? (
              <Text style={styles.empty}>
                {query ? `没有找到「${query}」相关直播间` : "还没有直播间"}
              </Text>
            ) : undefined
          }
          renderItem={renderRoom}
          // 精彩直播分页：滚到底部自动加载下一页（每页 50）
          onEndReached={tab === "wonderful" ? () => void loadMoreWonderful() : undefined}
          onEndReachedThreshold={0.3}
          ListFooterComponent={
            tab === "wonderful" && wondRooms.length > 0 ? (
              wondLoadingMore ? (
                <View style={styles.footer}>
                  <ActivityIndicator color="#60a5fa" size="small" />
                  <Text style={styles.footerText}>加载中…</Text>
                </View>
              ) : wondHasMore ? (
                <Text style={styles.footerText}>上拉加载更多</Text>
              ) : (
                <Text style={styles.footerText}>没有更多了</Text>
              )
            ) : undefined
          }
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
  degradedTip: { color: "#94a3b8", fontSize: 11, paddingHorizontal: 12, paddingTop: 6 },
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
  badgeWonderful: {
    position: "absolute",
    left: 6,
    top: 6,
    backgroundColor: "#7c3aed",
    paddingHorizontal: 6,
    paddingVertical: 2,
    borderRadius: 4,
  },
  badgeWonderfulText: { color: "#fff", fontSize: 10, fontWeight: "600" },
  badgeWonderfulCorner: {
    position: "absolute",
    right: 6,
    top: 6,
    backgroundColor: "rgba(0,0,0,.55)",
    paddingHorizontal: 5,
    paddingVertical: 2,
    borderRadius: 4,
  },
  badgeWonderfulCornerText: { fontSize: 12 },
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
  footer: { flexDirection: "row", alignItems: "center", justifyContent: "center", paddingVertical: 12, gap: 6 },
  footerText: { color: "#64748b", fontSize: 12, paddingVertical: 12, textAlign: "center" },
  empty: { color: "#64748b", textAlign: "center", marginTop: 60 },
  error: { color: "#f87171", padding: 12 },
});
