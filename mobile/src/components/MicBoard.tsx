import React from "react";
import { Pressable, StyleSheet, Text, View } from "react-native";
import type { MicInfo } from "../api/client";
import { normalizeStreamUrl, withPlayToken } from "../config";
import WhepPlayer from "./WhepPlayer";

/** 最多同时拉几路麦位画面：手机上能同时解码的路数有限，超出的麦位只显示名字 */
const MAX_SEAT_VIDEOS = 4;

interface Props {
  mic: MicInfo | null;
  /** 房间播放凭据：看麦位流要带（不带会被流服务器拒绝） */
  playSid?: string | null;
  /** 不给画面（付费墙拦停 / 房间没在播） */
  showVideo?: boolean;
  busy?: boolean;
  error?: string;
  /** 连麦推流的错误（申请被同意后往麦位推流失败） */
  publishError?: string;
  /**
   * 视角：viewer = 观众（申请 / 下麦），owner = 主播（审批）。
   * 没有申请、也不是房主时，观众看到申请按钮。
   */
  role: "viewer" | "owner";
  onApply?: () => void;
  onEnd: (applicationId: string) => void;
  onApprove: (applicationId: string) => void;
  onReject: (applicationId: string) => void;
}

/**
 * 连麦面板：麦位（在麦的人 + 画面）、房主的排队审批、我的申请。
 * 直播间页和开播页共用。
 */
export default function MicBoard({
  mic,
  playSid,
  showVideo = true,
  busy = false,
  error,
  publishError,
  role,
  onApply,
  onEnd,
  onApprove,
  onReject,
}: Props) {
  if (!mic?.enabled) return null;

  const errs = [error, publishError].filter(Boolean);
  const pending = role === "owner" ? (mic.pending ?? []) : [];
  let videos = 0;
  const my = mic.myApplication;

  return (
    <View style={styles.card}>
      <Text style={styles.title}>🎙️ 连麦 · {mic.priceCoins} 币 / 次</Text>
      {errs.map((e, i) => (
        <Text key={i} style={styles.error}>
          {e}
        </Text>
      ))}

      {pending.length > 0 ? (
        <View style={styles.queue}>
          {pending.map((p) => (
            <View key={p.id} style={styles.queueRow}>
              <Text style={styles.queueName} numberOfLines={1}>
                {p.userName} 申请上麦（{p.priceCoins} 币）
              </Text>
              <View style={styles.rowBtns}>
                <Pressable
                  style={[styles.smallBtn, styles.okBtn, busy && styles.disabled]}
                  disabled={busy}
                  onPress={() => onApprove(p.id)}
                >
                  <Text style={styles.smallBtnText}>同意</Text>
                </Pressable>
                <Pressable
                  style={[styles.smallBtn, styles.noBtn, busy && styles.disabled]}
                  disabled={busy}
                  onPress={() => onReject(p.id)}
                >
                  <Text style={styles.smallBtnText}>拒绝</Text>
                </Pressable>
              </View>
            </View>
          ))}
        </View>
      ) : null}

      <View style={styles.seats}>
        {Array.from({ length: mic.maxSeats }, (_, i) => i + 1).map((n) => {
          const seat = mic.activeSeats.find((x) => x.seatNo === n);
          const mine = !!seat && !!my && seat.id === my.id;
          // 在麦的人自己不用看自己这路回放
          const video = !!seat && showVideo && !mine && videos < MAX_SEAT_VIDEOS;
          if (video) videos += 1;
          return (
            <View
              key={n}
              style={[styles.seat, seat ? (mine ? styles.seatMine : styles.seatTaken) : null]}
            >
              {video ? (
                <WhepPlayer
                  whepUrl={withPlayToken(normalizeStreamUrl(seat!.whepUrl), playSid)}
                  hlsUrl={withPlayToken(normalizeStreamUrl(seat!.playbackUrl), playSid)}
                  style={styles.seatVideo}
                  // 在麦 = 这路流应该马上就有：审批刚通过时对方还没推上来（WHEP 404），播放器要重试等它
                  live
                  controls={false}
                />
              ) : (
                <Text style={styles.seatIcon}>{seat ? "🎤" : "＋"}</Text>
              )}
              <Text style={styles.seatName} numberOfLines={1}>
                {seat ? seat.userName : `麦位 ${n}`}
              </Text>
            </View>
          );
        })}
      </View>

      {my ? (
        <View style={styles.row}>
          <Text style={styles.status}>
            {my.status === "pending"
              ? `已付 ${my.priceCoins} 币，等待房主同意…`
              : `你正在 ${my.seatNo} 号麦位`}
          </Text>
          <Pressable
            style={[styles.ghostBtn, busy && styles.disabled]}
            disabled={busy}
            onPress={() => onEnd(my.id)}
          >
            <Text style={styles.ghostBtnText}>{my.status === "pending" ? "取消退款" : "下麦"}</Text>
          </Pressable>
        </View>
      ) : role === "owner" ? (
        <Text style={styles.status}>你是主播，麦位由观众付费申请</Text>
      ) : (
        <Pressable style={[styles.btn, busy && styles.disabled]} disabled={busy} onPress={onApply}>
          <Text style={styles.btnText}>{busy ? "处理中…" : `申请连麦（${mic.priceCoins} 币）`}</Text>
        </Pressable>
      )}
    </View>
  );
}

const styles = StyleSheet.create({
  card: { margin: 12, padding: 12, backgroundColor: "#141a24", borderRadius: 12 },
  title: { color: "#e2e8f0", fontSize: 13, fontWeight: "600", marginBottom: 10 },
  error: { color: "#f87171", fontSize: 12, marginBottom: 8 },
  /* 房主审批队列 */
  queue: { marginBottom: 10 },
  queueRow: { flexDirection: "row", alignItems: "center", justifyContent: "space-between", marginBottom: 8 },
  queueName: { color: "#ddd", fontSize: 13, flex: 1, marginRight: 8 },
  rowBtns: { flexDirection: "row", gap: 8 },
  smallBtn: { paddingVertical: 5, paddingHorizontal: 12, borderRadius: 8 },
  smallBtnText: { color: "#fff", fontSize: 12, fontWeight: "600" },
  okBtn: { backgroundColor: "#2563eb" },
  noBtn: { backgroundColor: "#ef4444" },
  /* 麦位 */
  seats: { flexDirection: "row", flexWrap: "wrap", gap: 8 },
  seat: {
    width: "48%",
    marginBottom: 8,
    borderRadius: 10,
    backgroundColor: "rgba(148,163,184,.10)",
    borderWidth: 1,
    borderColor: "#334155",
    alignItems: "center",
    paddingBottom: 6,
    overflow: "hidden",
  },
  seatTaken: { backgroundColor: "rgba(34,197,94,.10)", borderColor: "#22c55e" },
  seatMine: { backgroundColor: "rgba(37,99,235,.25)", borderColor: "#2563eb" },
  seatVideo: { width: "100%", borderTopLeftRadius: 9, borderTopRightRadius: 9 },
  seatIcon: { fontSize: 22, paddingVertical: 18 },
  seatName: { color: "#cbd5e1", fontSize: 11, marginTop: 4, maxWidth: 150 },
  /* 我的申请 */
  row: { flexDirection: "row", alignItems: "center", marginTop: 2 },
  status: { flex: 1, color: "#94a3b8", fontSize: 12 },
  ghostBtn: { paddingHorizontal: 12, paddingVertical: 7, borderRadius: 8, borderWidth: 1, borderColor: "#475569" },
  ghostBtnText: { color: "#cbd5e1", fontSize: 12 },
  btn: { backgroundColor: "#2563eb", borderRadius: 10, paddingVertical: 11, alignItems: "center" },
  btnText: { color: "#fff", fontWeight: "600", fontSize: 13 },
  disabled: { opacity: 0.5 },
});
