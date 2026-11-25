import React from "react";
import { Modal, Pressable, StyleSheet, Text, View } from "react-native";
import type { PvCallState } from "../hooks/useRoomInteractions";
import { normalizeStreamUrl } from "../config";
import WhepPlayer from "./WhepPlayer";

interface Props {
  pv: PvCallState;
  /** 自己这路推流的错误（发起者 / 不在直播页的主播由本页采集摄像头） */
  publishError?: string;
  /** 不给画面（付费墙拦停） */
  showVideo?: boolean;
  /**
   * 紧凑模式（开播页）：对方画面以小窗嵌在这里，不再另占一块
   * 标准模式（直播间页）：对方画面整块 16:9
   */
  compact?: boolean;
}

/**
 * 私密视频通话面板：发起者（选档 → 推流 → 看对方 → 挂断）/ 主播（审批 → 看对方）。
 * 流地址由服务端在接通后才下发，且已带凭据（推流令牌 / 通话级播放凭据），这里只修正主机名。
 * 推流本身不在这里做——开播页要复用直播中的摄像头轨道，由页面用 useWhipPublish 处理。
 */
export default function PvBoard({ pv, publishError, showVideo = true, compact = false }: Props) {
  const { view } = pv;
  // 只有功能可用、且我是当事人（发起者 / 房主）才显示；其他观众看不到任何入口
  if (!view || (!view.pvAvailable && !view.myCall)) return null;

  // 主播：审批队列 + 进行中的那一路；发起者：自己的申请（接通后才有对方的画面地址）
  const ownerActive = view.ownerView?.active ?? null;
  const mine = view.isOwner ? null : view.myCall;
  const myActive = mine?.status === "active" ? mine : null;
  // 看对方那一路：主播看发起者（whepUrl），发起者看主播（peerWhepUrl）
  const peer = view.isOwner
    ? { whep: ownerActive?.whepUrl, hls: ownerActive?.playbackUrl }
    : { whep: myActive?.peerWhepUrl, hls: myActive?.peerPlaybackUrl };
  const pending = view.ownerView?.pending ?? [];

  return (
    <View style={styles.card}>
      <Text style={styles.title}>📞 私密视频通话（仅你和对方可见）</Text>
      {pv.error || publishError ? (
        <Text style={styles.error}>{[pv.error, publishError].filter(Boolean).join("；")}</Text>
      ) : null}

      {view.isOwner ? (
        <View>
          {pending.map((p) => (
            <View key={p.id} style={styles.queueRow}>
              <Text style={styles.queueName} numberOfLines={1}>
                {p.userName} 申请私密通话
              </Text>
              <View style={styles.rowBtns}>
                <Pressable
                  style={[styles.smallBtn, styles.okBtn, pv.busy && styles.disabled]}
                  disabled={pv.busy}
                  onPress={() => pv.approve(p.id, true)}
                >
                  <Text style={styles.smallBtnText}>接通</Text>
                </Pressable>
                <Pressable
                  style={[styles.smallBtn, styles.noBtn, pv.busy && styles.disabled]}
                  disabled={pv.busy}
                  onPress={() => pv.approve(p.id, false)}
                >
                  <Text style={styles.smallBtnText}>拒绝</Text>
                </Pressable>
              </View>
            </View>
          ))}

          {ownerActive ? (
            <View>
              <Text style={styles.status}>与 {ownerActive.userName} 私密通话中（仅双方可见）</Text>
              {showVideo ? (
                <WhepPlayer
                  whepUrl={normalizeStreamUrl(peer.whep)}
                  hlsUrl={normalizeStreamUrl(peer.hls)}
                  style={compact ? styles.peerSmall : undefined}
                  // 通话已接通 = 对方这路流应该马上就有：刚接通时对方还没推上来（WHEP 404），播放器要重试等它
                  live
                  controls={false}
                />
              ) : null}
            </View>
          ) : pending.length === 0 ? (
            <Text style={styles.hint}>暂无私密通话申请</Text>
          ) : null}
        </View>
      ) : mine ? (
        <View>
          <Text style={styles.status}>
            {mine.status === "active"
              ? `通话中（${mine.minutes} 分钟档）· 到期自动挂断`
              : "等待主播接通…（取消全额退款）"}
          </Text>
          {myActive && showVideo ? (
            <WhepPlayer
              whepUrl={normalizeStreamUrl(peer.whep)}
              hlsUrl={normalizeStreamUrl(peer.hls)}
              style={compact ? styles.peerSmall : undefined}
              live
              controls={false}
            />
          ) : null}
          <Pressable
            style={[styles.btn, pv.busy && styles.disabled]}
            disabled={pv.busy}
            onPress={() => pv.end(mine.callId)}
          >
            <Text style={styles.btnText}>{mine.status === "active" ? "挂断" : "取消申请"}</Text>
          </Pressable>
        </View>
      ) : (
        <Pressable style={styles.btn} disabled={pv.busy} onPress={() => pv.setPickerOpen(true)}>
          <Text style={styles.btnText}>发起私密视频通话</Text>
        </Pressable>
      )}

      {/* 档位选择 */}
      <Modal transparent visible={pv.pickerOpen} onRequestClose={() => pv.setPickerOpen(false)}>
        <Pressable style={styles.mask} onPress={() => pv.setPickerOpen(false)}>
          <Pressable style={styles.picker} onPress={() => undefined}>
            <Text style={styles.pickerTitle}>选择私密通话时长</Text>
            {(view.packages ?? []).map((p, i) => (
              <Pressable
                key={i}
                onPress={() => pv.apply(i)}
                disabled={pv.busy}
                style={styles.package}
              >
                <Text style={styles.packageMin}>{p.minutes} 分钟</Text>
                <Text style={styles.packageCoins}>{p.coins} 币</Text>
              </Pressable>
            ))}
            <Pressable onPress={() => pv.setPickerOpen(false)} style={styles.pickerCancel}>
              <Text style={styles.hint}>取消</Text>
            </Pressable>
          </Pressable>
        </Pressable>
      </Modal>
    </View>
  );
}

const styles = StyleSheet.create({
  card: { margin: 12, padding: 12, backgroundColor: "#141a24", borderRadius: 12 },
  title: { color: "#fff", fontWeight: "700", marginBottom: 8 },
  error: { color: "#ff6b6b", fontSize: 12, marginBottom: 6 },
  queueRow: { flexDirection: "row", justifyContent: "space-between", alignItems: "center", marginBottom: 8 },
  queueName: { color: "#ddd", flex: 1, marginRight: 8 },
  rowBtns: { flexDirection: "row", gap: 8 },
  smallBtn: { paddingVertical: 4, paddingHorizontal: 12, borderRadius: 8 },
  smallBtnText: { color: "#fff", fontSize: 12, fontWeight: "600" },
  okBtn: { backgroundColor: "#2563eb" },
  noBtn: { backgroundColor: "#ef4444" },
  status: { color: "#ddd", marginBottom: 8 },
  hint: { color: "#888" },
  btn: { backgroundColor: "#2563eb", borderRadius: 10, paddingVertical: 11, alignItems: "center" },
  btnText: { color: "#fff", fontWeight: "600", fontSize: 13 },
  peerSmall: { alignSelf: "flex-end", width: "45%" },
  disabled: { opacity: 0.5 },
  /* 档位弹窗 */
  mask: {
    flex: 1,
    backgroundColor: "rgba(0,0,0,0.6)",
    alignItems: "center",
    justifyContent: "center",
  },
  picker: { backgroundColor: "#1c1c1e", borderRadius: 16, padding: 18, width: "82%" },
  pickerTitle: { color: "#fff", fontWeight: "800", fontSize: 15, marginBottom: 12 },
  package: {
    flexDirection: "row",
    justifyContent: "space-between",
    padding: 12,
    borderRadius: 10,
    borderWidth: 1,
    borderColor: "rgba(127,127,127,0.35)",
    marginBottom: 8,
  },
  packageMin: { color: "#fff", fontWeight: "700" },
  packageCoins: { color: "#3b82f6", fontWeight: "800" },
  pickerCancel: { alignItems: "center", padding: 8 },
});
