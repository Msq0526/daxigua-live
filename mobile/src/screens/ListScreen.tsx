import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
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
import { plazaApi, roomApi, type PlazaPage, type PlazaTag, type RoomListItem } from "../api/client";
import { apiBase } from "../config";

/**
 * 直播广场（一屏，对齐 Web 端 LiveList）：搜索框 → 一行细分标签（没有「全部」）→ 房间列表。
 * 数据走 /room/plaza?tag=：自己开播的（在播，按人气）在前 + 当前标签下的导入直播间；
 * 标签行由服务端给（只列广场池里有房间的标签，房间多的在前），没点过标签时服务端选第一个。
 * 搜索走 /room/list?q=（plaza 接口没有 q）；服务端没有 plaza 时降级 /room/list 按同样口径排序。
 */

interface Props {
  onOpenRoom: (roomId: string) => void;
}

/** 停留期间多久刷新一轮（毫秒）：人气、在播状态、标签行都在变 */
const POLL_MS = 8000;

/** 卡片上最多显示几个标签（与 Web 端一致） */
const MAX_CARD_TAGS = 2;

/** 封面加载失败后的重试间隔（毫秒，对齐 Web 端 LiveThumb）：开播 5 秒后才截第一张，头几秒多半还没有 */
const THUMB_RETRY_MS = [1500, 4000, 8000, 15000, 30000];

/** 自己开播的房间（老数据没有 roomType，缺省当 normal） */
const isNormal = (r: RoomListItem) => (r.roomType ?? "normal") === "normal";

/** /room/list 结果的本地排序（搜索 / 降级用，与 Web 端一致）：自己开播且在播的在前（按人气），其余随后 */
function sortRooms(list: RoomListItem[]): RoomListItem[] {
  const userLive = list
    .filter((r) => isNormal(r) && r.status === "active")
    .sort((a, b) => (b.viewerCount ?? 0) - (a.viewerCount ?? 0));
  const seen = new Set(userLive.map((r) => r.id));
  return [...userLive, ...list.filter((r) => !seen.has(r.id))];
}

/**
 * 封面地址（/room/thumbnail，公开接口，不用登录）。
 * 第一次请求不带重试参数——一场直播只截一两张、之后不变，不带参数的地址系统图片缓存得住；
 * 重试时带上序号 = 换个地址：地址没变的话 Image 是不会重新请求的。
 */
function thumbUri(roomId: string, token: number, attempt: number): string {
  const retry = attempt > 0 ? `&r=${token}_${attempt}` : "";
  return `${apiBase()}/room/thumbnail?roomId=${encodeURIComponent(roomId)}${retry}`;
}

/**
 * 房间卡片左侧的封面：服务端 /room/thumbnail 给的「这一场直播截好的那张」。
 * - 没截到 / 加载失败：按 1.5 / 4 / 8 / 15 / 30 秒重试，都失败就停在占位上；
 * - 间隔用完后不再自己重试，等列表下一次刷新（round 变化）换个地址再试一次——
 *   服务端现截封面按 IP 限流（30 次 / 分），不能每张图一直重试下去；
 * - 没在播的房间服务端截不出封面：直接显示占位、不发请求（同 Web 端）。
 */
function RoomThumb({
  roomId,
  title,
  live,
  round,
}: {
  roomId: string;
  title: string;
  live: boolean;
  /** 列表刷新轮次 */
  round: number;
}) {
  // attempt：第几次尝试（0 = 第一次）；failed：这次加载失败了；done：重试间隔用完，停在占位上
  const [attempt, setAttempt] = useState(0);
  const [failed, setFailed] = useState(false);
  const [done, setDone] = useState(false);
  // 这轮最多尝试到第几次：刚挂载时走完整的重试间隔；列表刷新换地址那次只试一下
  const budget = useRef(THUMB_RETRY_MS.length);
  const roundSeen = useRef(round);
  // 换地址用的序号：每个卡片实例一个，重试地址不会和这个卡片之前用过的重复
  const token = useRef(Date.now());

  // 失败后按间隔重试；这轮的次数用完就停
  useEffect(() => {
    if (!failed || done) return;
    if (attempt >= budget.current) {
      setDone(true);
      return;
    }
    const timer = setTimeout(() => {
      setFailed(false);
      setAttempt((n) => n + 1);
    }, THUMB_RETRY_MS[attempt]);
    return () => clearTimeout(timer);
  }, [failed, done, attempt]);

  // 停下之后列表刷新了：换个地址再试一次（已经加载出来 / 还在按间隔重试的不动）
  useEffect(() => {
    if (roundSeen.current === round) return;
    roundSeen.current = round;
    if (!done) return;
    // 只许试这一次：失败了继续等下一次列表刷新
    budget.current = attempt;
    setFailed(false);
    setDone(false);
    setAttempt((n) => n + 1);
  }, [round, done, attempt]);

  const uri = thumbUri(roomId, token.current, attempt);
  // 地址没变就不给 Image 新的 source 对象，免得每轮列表刷新都白重渲染一次
  const source = useMemo(() => ({ uri }), [uri]);

  return (
    <View style={styles.thumbFill}>
      {/* 占位（标题前两个字）垫在底下：封面没加载出来的时候露出来 */}
      <View style={styles.thumbPlaceholder}>
        <Text style={styles.thumbText}>{title.slice(0, 2)}</Text>
      </View>
      {live && !done ? (
        // 地址变了就换一个新的 Image（key），让它重新请求
        <Image key={uri} source={source} style={styles.thumbFill} resizeMode="cover" onError={() => setFailed(true)} />
      ) : null}
    </View>
  );
}

export default function ListScreen({ onOpenRoom }: Props) {
  const [rooms, setRooms] = useState<RoomListItem[]>([]);
  const [tags, setTags] = useState<PlazaTag[]>([]);
  // picked：用户点过的标签（"" = 没点过，由服务端选第一个）；activeTag：服务端这次实际选中的
  const [picked, setPicked] = useState("");
  const [activeTag, setActiveTag] = useState("");
  // 首屏加载过没有：之后切标签 / 轮询都保留上一屏内容，不回整页加载态
  const [loaded, setLoaded] = useState(false);
  const [refreshing, setRefreshing] = useState(false); // 下拉刷新指示器（轮询不转圈）
  const [error, setError] = useState("");
  const [degraded, setDegraded] = useState(false); // /room/plaza 不可用，已降级
  const [thumbRound, setThumbRound] = useState(0); // 列表刷新轮次：封面重试用完了的靠它换地址再试
  const [pollTick, setPollTick] = useState(0); // 下拉刷新时 +1：8 秒轮询从现在重新计时
  const reqId = useRef(0); // 竞态防护：切标签 / 改搜索词 / 下拉时过期响应丢弃
  const pullRef = useRef(false); // 这次刷新是不是下拉触发的
  const listRef = useRef<FlatList<RoomListItem>>(null);

  const [query, setQuery] = useState("");
  const [searchText, setSearchText] = useState("");
  const debounceRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  /** 拉广场：搜索词非空走 /room/list?q=（plaza 接口没有 q）；否则按选中的标签走 /room/plaza */
  const load = useCallback(
    async (pull = false) => {
      const myReq = ++reqId.current;
      setError("");
      if (pull) setRefreshing(true);
      try {
        let result: PlazaPage;
        let degradedNow = false;
        if (query) {
          const list = await roomApi.list({ q: query });
          result = { rooms: sortRooms(list ?? []), hasMore: false, tags: [], tag: "" };
        } else {
          try {
            result = await plazaApi.list(picked || undefined);
          } catch {
            // plaza 不可用（旧版服务端 / 出错）：降级 /room/list，按同样「自己开播的在前」排
            const list = await roomApi.list();
            result = { rooms: sortRooms(list ?? []), hasMore: false, tags: [], tag: "" };
            degradedNow = true;
          }
        }
        if (myReq !== reqId.current) return; // 过期响应丢弃
        setRooms(result.rooms);
        setTags(result.tags);
        setActiveTag(result.tag);
        setDegraded(degradedNow);
        setThumbRound((n) => n + 1);
      } catch (e) {
        if (myReq === reqId.current) setError((e as Error).message);
      } finally {
        if (myReq === reqId.current) {
          setLoaded(true);
          setRefreshing(false);
        }
      }
    },
    [picked, query],
  );

  useEffect(() => {
    const pull = pullRef.current;
    pullRef.current = false;
    // 从顶部开始看：切标签 / 改搜索词前列表可能滚到很下面，新内容更少时会停在空白处。
    // 下拉刷新不动它：用户本来就在顶部，这时候滚一下会把刷新指示器顶出去
    if (!pull) listRef.current?.scrollToOffset({ offset: 0, animated: false });
    void load(pull);
    // 停留期间 8 秒刷新一轮；切标签 / 搜索词变化（load 变了）、下拉刷新（pollTick 变了）都从现在重新计时
    const timer = setInterval(() => void load(), POLL_MS);
    return () => clearInterval(timer);
  }, [load, pollTick]);

  /** 下拉刷新：不直接调 load，改 pollTick 让上面的 effect 重跑，轮询同时重新计时（只发一次请求） */
  const onPullRefresh = useCallback(() => {
    setRefreshing(true);
    pullRef.current = true;
    setPollTick((n) => n + 1);
  }, []);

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

  // 点标签 = 只看这个标签；点已经选中的不重拉
  const pickTag = useCallback((id: string) => {
    setPicked((cur) => (cur === id ? cur : id));
  }, []);

  // 高亮的标签：点过就用点的，没点过用服务端选的那个
  const currentTag = picked || activeTag;
  const current = tags.find((t) => t.id === currentTag);
  const emptyText = query
    ? `没有找到「${query}」相关直播间`
    : current
      ? `「${current.name}」里暂时没有在播的直播间`
      : "还没有直播间";

  const renderRoom: ListRenderItem<RoomListItem> = useCallback(
    ({ item }) => {
      const live = item.status === "active";
      // 导入频道（redirect 房）：角标显示它自己的标签（最多两个，没打标签就不出角标），不出现「直播中」
      const cardTags = item.roomType === "redirect" ? (item.tags ?? []).slice(0, MAX_CARD_TAGS) : [];
      let statusBadge: React.ReactNode = null;
      if (cardTags.length > 0) {
        statusBadge = cardTags.map((t, i) => (
          <View key={`${i}-${t}`} style={styles.badgeTag}>
            <Text style={styles.badgeTagText} numberOfLines={1}>
              {t}
            </Text>
          </View>
        ));
      } else if (item.roomType !== "redirect") {
        statusBadge = live ? (
          <View style={styles.badgeLive}>
            <Text style={styles.badgeLiveText}>直播中</Text>
          </View>
        ) : (
          <View style={styles.badgeIdle}>
            <Text style={styles.badgeIdleText}>未开播</Text>
          </View>
        );
      }
      return (
        <Pressable style={styles.card} onPress={() => onOpenRoom(item.id)}>
          <View style={styles.thumbBox}>
            <RoomThumb roomId={item.id} title={item.title} live={live} round={thumbRound} />
            <View style={styles.badgeRow}>
              {statusBadge}
              {item.isPaid ? (
                <View style={styles.badgePaid}>
                  <Text style={styles.badgePaidText}>💰付费</Text>
                </View>
              ) : null}
            </View>
          </View>
          <View style={styles.info}>
            <Text style={styles.title} numberOfLines={1}>
              {item.title}
            </Text>
            {/* 导入频道的标签已经写在角标上，这里不再重复一遍分类（同 Web 端） */}
            <Text style={styles.meta} numberOfLines={1}>
              {item.roomType === "redirect" && cardTags.length > 0 ? "" : item.category ? `${item.category} · ` : ""}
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
    },
    [onOpenRoom, thumbRound],
  );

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

      {/* 标签行：只有细分标签，没有「全部」；一个标签都没有（搜索中 / 服务端没给）时整行不显示 */}
      {tags.length > 0 ? (
        <View style={styles.catsWrap}>
          <ScrollView
            horizontal
            showsHorizontalScrollIndicator={false}
            contentContainerStyle={styles.catsRow}
          >
            {tags.map((t) => {
              const active = t.id === currentTag;
              return (
                <Pressable
                  key={t.id}
                  style={[styles.catBtn, active && styles.catBtnActive]}
                  onPress={() => pickTag(t.id)}
                >
                  <Text style={[styles.catText, active && styles.catTextActive]}>
                    {t.name}
                    {typeof t.count === "number" ? <Text style={styles.catCount}> {t.count}</Text> : null}
                  </Text>
                </Pressable>
              );
            })}
          </ScrollView>
        </View>
      ) : null}

      {degraded ? <Text style={styles.degradedTip}>广场服务升级中，已切换本地排序</Text> : null}
      {error ? <Text style={styles.error}>{error}</Text> : null}

      {!loaded ? (
        <View style={styles.center}>
          <ActivityIndicator color="#60a5fa" />
          <Text style={styles.loadingText}>加载中…</Text>
        </View>
      ) : (
        <FlatList
          ref={listRef}
          data={rooms}
          // 封面重试用完了要靠 thumbRound 换地址再试，行得跟着重渲染
          extraData={thumbRound}
          keyExtractor={(item) => item.id}
          contentContainerStyle={{ padding: 12, paddingBottom: 40 }}
          refreshControl={<RefreshControl refreshing={refreshing} onRefresh={onPullRefresh} tintColor="#60a5fa" />}
          ListEmptyComponent={!error ? <Text style={styles.empty}>{emptyText}</Text> : undefined}
          renderItem={renderRoom}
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
  // 标签后的房间数：颜色跟外面的标签名走（选中跟着变白）
  catCount: { fontSize: 11, fontWeight: "400" },
  degradedTip: { color: "#94a3b8", fontSize: 11, paddingHorizontal: 12, paddingTop: 6 },
  card: {
    flexDirection: "row",
    backgroundColor: "#141a24",
    borderRadius: 12,
    marginBottom: 12,
    overflow: "hidden",
  },
  thumbBox: { width: 132, height: 78, backgroundColor: "#0f1520" },
  // 封面区里铺满一层（占位 / 图片各一层）
  thumbFill: { position: "absolute", top: 0, left: 0, right: 0, bottom: 0 },
  thumbPlaceholder: { flex: 1, alignItems: "center", justifyContent: "center" },
  thumbText: { color: "#334155", fontSize: 22, fontWeight: "700" },
  // 角标行：贴在封面左上角，放不下时（标签名长）各自收缩截断
  badgeRow: {
    position: "absolute",
    left: 6,
    right: 6,
    top: 6,
    flexDirection: "row",
    gap: 4,
  },
  badgeLive: {
    backgroundColor: "#dc2626",
    paddingHorizontal: 6,
    paddingVertical: 2,
    borderRadius: 4,
  },
  badgeLiveText: { color: "#fff", fontSize: 10, fontWeight: "600" },
  badgeIdle: {
    backgroundColor: "rgba(0,0,0,.55)",
    paddingHorizontal: 6,
    paddingVertical: 2,
    borderRadius: 4,
  },
  badgeIdleText: { color: "#cbd5e1", fontSize: 10 },
  badgeTag: {
    flexShrink: 1,
    backgroundColor: "rgba(15,21,32,.8)",
    paddingHorizontal: 6,
    paddingVertical: 2,
    borderRadius: 4,
  },
  badgeTagText: { color: "#e5e7eb", fontSize: 10, fontWeight: "600" },
  badgePaid: {
    backgroundColor: "rgba(0,0,0,.55)",
    paddingHorizontal: 6,
    paddingVertical: 2,
    borderRadius: 4,
  },
  badgePaidText: { color: "#fbbf24", fontSize: 10, fontWeight: "600" },
  info: { flex: 1, padding: 10, justifyContent: "center" },
  title: { color: "#e5e7eb", fontSize: 15, fontWeight: "600" },
  meta: { color: "#8b97a8", fontSize: 12, marginTop: 4 },
  announce: { color: "#64748b", fontSize: 11, marginTop: 4 },
  center: { alignItems: "center", paddingTop: 60 },
  loadingText: { color: "#64748b", marginTop: 8 },
  empty: { color: "#64748b", textAlign: "center", marginTop: 60 },
  error: { color: "#f87171", padding: 12 },
});
