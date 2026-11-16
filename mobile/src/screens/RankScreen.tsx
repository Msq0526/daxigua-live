import React, { useCallback, useEffect, useState } from "react";
import {
  FlatList,
  Pressable,
  RefreshControl,
  ScrollView,
  StyleSheet,
  Text,
  View,
} from "react-native";
import {
  rankApi,
  type RankPeriod,
  type RoomRankItem,
  type UserRankItem,
  type VipRankItem,
} from "../api/client";

interface Props {
  onOpenRoom: (roomId: string) => void;
}

type MetricTab = "rooms" | "spent" | "vip";

const MEDALS = ["🥇", "🥈", "🥉"];

const METRIC_TABS: { key: MetricTab; label: string }[] = [
  { key: "rooms", label: "房间" },
  { key: "spent", label: "消费" },
  { key: "vip", label: "VIP" },
];

const PERIODS: { key: RankPeriod; label: string }[] = [
  { key: "day", label: "日榜" },
  { key: "week", label: "周榜" },
  { key: "all", label: "总榜" },
];

interface Row {
  key: string;
  rank: number;
  main: string;
  sub: string;
  value: string;
  roomId?: string;
}

function fmtValue(v: unknown): string {
  if (typeof v === "number" && Number.isFinite(v)) return v.toLocaleString("en-US");
  if (v === null || v === undefined) return "-";
  return String(v);
}

function fmtExpiry(v: unknown): string {
  if (v === null || v === undefined || v === "") return "-";
  const t = typeof v === "number" ? v : Date.parse(String(v));
  if (!Number.isFinite(t)) return String(v);
  const d = new Date(t);
  const p = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
}

export default function RankScreen({ onOpenRoom }: Props) {
  const [tab, setTab] = useState<MetricTab>("rooms");
  const [period, setPeriod] = useState<RankPeriod>("day");
  const [rows, setRows] = useState<Row[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");

  const load = useCallback(async () => {
    setLoading(true);
    setError("");
    try {
      let next: Row[];
      if (tab === "rooms") {
        const list = await rankApi.rooms("viewers", period);
        next = (list ?? []).map((it: RoomRankItem, i) => ({
          key: `room-${it.roomId ?? i}`,
          rank: i + 1,
          main: it.title ?? "未命名房间",
          sub: it.ownerName ? `主播：${it.ownerName}` : "",
          value: fmtValue(it.metricValue),
          roomId: it.roomId,
        }));
      } else if (tab === "spent") {
        const list = await rankApi.users("coins_spent", period);
        next = (list ?? []).map((it: UserRankItem, i) => ({
          key: `user-${it.userId ?? i}`,
          rank: i + 1,
          main: it.userName ?? it.userId ?? "未知用户",
          sub: "消费榜",
          value: fmtValue(it.metricValue),
        }));
      } else {
        const list = await rankApi.vip();
        next = (list ?? []).map((it: VipRankItem, i) => ({
          key: `vip-${it.userId ?? i}`,
          rank: i + 1,
          main: it.userName ?? it.userId ?? "未知用户",
          sub: "VIP 会员",
          value: `至 ${fmtExpiry(it.expiresAt)}`,
        }));
      }
      setRows(next);
    } catch (e) {
      setRows([]);
      setError((e as Error).message);
    } finally {
      setLoading(false);
    }
  }, [tab, period]);

  useEffect(() => {
    void load();
  }, [load]);

  const renderItem = ({ item }: { item: Row }) => {
    const inner = (
      <View style={styles.row}>
        <View style={styles.rankBox}>
          {item.rank <= 3 ? (
            <Text style={styles.medal}>{MEDALS[item.rank - 1]}</Text>
          ) : (
            <Text style={styles.rankNum}>{item.rank}</Text>
          )}
        </View>
        <View style={styles.rowMain}>
          <Text style={styles.rowTitle} numberOfLines={1}>
            {item.main}
          </Text>
          {item.sub ? <Text style={styles.rowSub} numberOfLines={1}>{item.sub}</Text> : null}
        </View>
        <Text style={styles.rowValue}>{item.value}</Text>
      </View>
    );
    if (item.roomId) {
      return (
        <Pressable style={styles.card} onPress={() => onOpenRoom(item.roomId as string)}>
          {inner}
        </Pressable>
      );
    }
    return <View style={styles.card}>{inner}</View>;
  };

  return (
    <View style={styles.wrap}>
      <Text style={styles.header}>排行榜</Text>

      {/* 榜单类型 */}
      <View style={styles.tabsRow}>
        {METRIC_TABS.map((t) => (
          <Pressable
            key={t.key}
            style={[styles.tabBtn, tab === t.key && styles.tabBtnActive]}
            onPress={() => setTab(t.key)}
          >
            <Text style={[styles.tabBtnText, tab === t.key && styles.tabBtnTextActive]}>
              {t.label}
            </Text>
          </Pressable>
        ))}
      </View>

      {/* 时间范围（VIP 榜无周期） */}
      {tab !== "vip" ? (
        <View style={styles.periodRow}>
          {PERIODS.map((p) => (
            <Pressable
              key={p.key}
              style={[styles.periodBtn, period === p.key && styles.periodBtnActive]}
              onPress={() => setPeriod(p.key)}
            >
              <Text style={[styles.periodText, period === p.key && styles.periodTextActive]}>
                {p.label}
              </Text>
            </Pressable>
          ))}
        </View>
      ) : null}

      {error ? (
        <View style={styles.errorBox}>
          <Text style={styles.errorText}>榜单暂不可用：{error}</Text>
          <Pressable style={styles.retryBtn} onPress={() => void load()}>
            <Text style={styles.retryText}>重试</Text>
          </Pressable>
        </View>
      ) : null}

      <FlatList
        data={rows}
        keyExtractor={(item) => item.key}
        contentContainerStyle={{ padding: 12, paddingBottom: 40 }}
        refreshControl={
          <RefreshControl refreshing={loading} onRefresh={() => void load()} tintColor="#60a5fa" />
        }
        ListEmptyComponent={
          !loading && !error ? (
            <Text style={styles.empty}>暂无榜单数据</Text>
          ) : undefined
        }
        renderItem={renderItem}
      />
    </View>
  );
}

const styles = StyleSheet.create({
  wrap: { flex: 1, backgroundColor: "#0b0f17" },
  header: {
    color: "#e5e7eb",
    fontSize: 18,
    fontWeight: "700",
    paddingHorizontal: 14,
    paddingTop: 10,
    paddingBottom: 4,
  },
  tabsRow: {
    flexDirection: "row",
    paddingHorizontal: 12,
    paddingTop: 8,
    gap: 8,
  },
  tabBtn: {
    flex: 1,
    paddingVertical: 8,
    borderRadius: 8,
    backgroundColor: "#141a24",
    alignItems: "center",
  },
  tabBtnActive: { backgroundColor: "#1d4ed8" },
  tabBtnText: { color: "#8b97a8", fontSize: 14 },
  tabBtnTextActive: { color: "#fff", fontWeight: "700" },
  periodRow: {
    flexDirection: "row",
    paddingHorizontal: 12,
    paddingTop: 8,
    gap: 8,
  },
  periodBtn: {
    paddingHorizontal: 14,
    paddingVertical: 5,
    borderRadius: 999,
    backgroundColor: "#141a24",
  },
  periodBtnActive: { backgroundColor: "#1e293b", borderWidth: 1, borderColor: "#60a5fa" },
  periodText: { color: "#8b97a8", fontSize: 12 },
  periodTextActive: { color: "#60a5fa", fontWeight: "600" },
  card: {
    backgroundColor: "#141a24",
    borderRadius: 12,
    marginBottom: 10,
  },
  row: {
    flexDirection: "row",
    alignItems: "center",
    paddingVertical: 12,
    paddingHorizontal: 12,
  },
  rankBox: { width: 36, alignItems: "center" },
  medal: { fontSize: 22 },
  rankNum: { color: "#64748b", fontSize: 15, fontWeight: "700" },
  rowMain: { flex: 1, marginRight: 8 },
  rowTitle: { color: "#e5e7eb", fontSize: 15, fontWeight: "600" },
  rowSub: { color: "#64748b", fontSize: 12, marginTop: 3 },
  rowValue: { color: "#60a5fa", fontSize: 14, fontWeight: "700" },
  errorBox: {
    marginHorizontal: 12,
    marginTop: 8,
    backgroundColor: "#1a1520",
    borderRadius: 10,
    padding: 12,
    borderWidth: 1,
    borderColor: "#7f1d1d",
  },
  errorText: { color: "#f87171", fontSize: 12 },
  retryBtn: {
    marginTop: 8,
    alignSelf: "flex-start",
    paddingHorizontal: 14,
    paddingVertical: 6,
    borderRadius: 8,
    backgroundColor: "#1e293b",
  },
  retryText: { color: "#60a5fa", fontSize: 13, fontWeight: "600" },
  empty: { color: "#64748b", textAlign: "center", marginTop: 60 },
});
