import React, { useCallback, useEffect, useState } from "react";
import { ActivityIndicator, Modal, Pressable, StyleSheet, Text, TextInput, View } from "react-native";
import {
  broadcastApi,
  hasUserPerm,
  type BroadcastApplication,
} from "../api/client";
import { useAuth } from "../auth/AuthContext";

interface Props {
  visible: boolean;
  /** 审批通过后回调（此时父级会直接进入开播页） */
  onClose: () => void;
}

const POLL_MS = 5000;

/**
 * 开播权限申请面板（对齐 Web BroadcastPermCard）：
 * 底部「开播」tab 点击但无 broadcast 权限时弹出。
 * - 展示申请状态：未申请 → 留言 + 提交；pending → 审核中；rejected → 原因 + 重新申请；approved → 提示后直接关闭进开播。
 * - pending 状态下每 5s 轮询一次 /broadcast/my，管理员审批通过后自动进入开播。
 */
export default function BroadcastPermPanel({ visible, onClose }: Props) {
  const { user, refresh } = useAuth();
  const [app, setApp] = useState<BroadcastApplication | null>(null);
  const [note, setNote] = useState("");
  const [loaded, setLoaded] = useState(false);
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState("");
  const [msgWarn, setMsgWarn] = useState(false);

  const load = useCallback(async (): Promise<BroadcastApplication | null> => {
    try {
      const r = await broadcastApi.my();
      setApp(r);
      return r;
    } catch {
      return null;
    }
  }, []);

  // 每次打开拉取最新状态；关闭时清理轮询
  useEffect(() => {
    if (!visible) return;
    setLoaded(false);
    setMsg("");
    setMsgWarn(false);
    load().finally(() => setLoaded(true));
    const timer = setInterval(() => {
      void load();
    }, POLL_MS);
    return () => clearInterval(timer);
  }, [visible, load]);

  // 审批通过：刷新全局权限，提示后关闭（父级下次点开播直接进）
  useEffect(() => {
    if (app?.status === "approved") {
      void refresh().catch(() => undefined);
      setMsg("✅ 申请已通过，权限已开通");
      setMsgWarn(false);
    }
  }, [app?.status, refresh]);

  const submit = async () => {
    if (busy) return;
    setBusy(true);
    setMsg("");
    setMsgWarn(false);
    try {
      await broadcastApi.apply(note.trim() || undefined);
      setMsg("申请已提交，等待管理员审核");
      await load();
    } catch (e) {
      setMsgWarn(true);
      setMsg((e as Error).message);
    } finally {
      setBusy(false);
    }
  };

  const status = app?.status;
  // approved 后 permission 已同步进 user.permissions；直接以权限为准（申请被 grant 而非审批时也能识别）
  const approvedNow = status === "approved" || hasUserPerm(user, "broadcast");

  return (
    <Modal visible={visible} transparent animationType="slide" onRequestClose={onClose}>
      <View style={styles.mask}>
        <Pressable style={styles.maskTouch} onPress={onClose} />
        <View style={styles.sheet}>
          <View style={styles.grabber} />
          <Text style={styles.title}>开播权限</Text>
          <Text style={styles.desc}>开播需要管理员审批，提交申请后请耐心等待</Text>

          {!loaded ? (
            <View style={styles.centerRow}>
              <ActivityIndicator color="#60a5fa" />
            </View>
          ) : status === "pending" ? (
            <View style={styles.statusCard}>
              <Text style={styles.statusEmoji}>⏳</Text>
              <Text style={styles.statusTitle}>审批中</Text>
              <Text style={styles.statusText}>申请正在等待管理员处理，本面板每 5 秒自动刷新</Text>
              {app?.note ? <Text style={styles.statusNote}>留言：{app.note}</Text> : null}
            </View>
          ) : status === "rejected" ? (
            <>
              <View style={[styles.statusCard, styles.statusCardRejected]}>
                <Text style={styles.statusEmoji}>❌</Text>
                <Text style={styles.statusTitle}>已拒绝</Text>
                <Text style={styles.statusText}>
                  {app?.rejectReason ? `原因：${app.rejectReason}` : "管理员驳回了你的申请"}
                </Text>
              </View>
              <View style={styles.applyBox}>
                <Text style={styles.label}>重新申请留言（选填，供管理员参考）</Text>
                <TextInput
                  style={styles.noteInput}
                  multiline
                  placeholder="例如：想开播唱歌 / 游戏直播…"
                  placeholderTextColor="#6b7280"
                  value={note}
                  onChangeText={setNote}
                  maxLength={255}
                />
                <Pressable
                  style={[styles.submitBtn, busy && { opacity: 0.6 }]}
                  disabled={busy}
                  onPress={() => void submit()}
                >
                  {busy ? (
                    <ActivityIndicator color="#fff" />
                  ) : (
                    <Text style={styles.submitText}>重新申请</Text>
                  )}
                </Pressable>
              </View>
            </>
          ) : approvedNow ? (
            <View style={[styles.statusCard, styles.statusCardOk]}>
              <Text style={styles.statusEmoji}>✅</Text>
              <Text style={styles.statusTitle}>已开通</Text>
              <Text style={styles.statusText}>关闭本面板后再点「开播」即可进入开播控制台</Text>
            </View>
          ) : (
            <View style={styles.applyBox}>
              <Text style={styles.label}>申请留言（选填，供管理员参考）</Text>
              <TextInput
                style={styles.noteInput}
                multiline
                placeholder="例如：想开播唱歌 / 游戏直播…"
                placeholderTextColor="#6b7280"
                value={note}
                onChangeText={setNote}
                maxLength={255}
              />
              <Pressable
                style={[styles.submitBtn, busy && { opacity: 0.6 }]}
                disabled={busy}
                onPress={() => void submit()}
              >
                {busy ? (
                  <ActivityIndicator color="#fff" />
                ) : (
                  <Text style={styles.submitText}>提交申请</Text>
                )}
              </Pressable>
            </View>
          )}

          {msg ? <Text style={msgWarn ? styles.msgWarn : styles.msg}>{msg}</Text> : null}

          <Pressable style={styles.closeBtn} onPress={onClose}>
            <Text style={styles.closeText}>{approvedNow ? "去开播" : "关闭"}</Text>
          </Pressable>
        </View>
      </View>
    </Modal>
  );
}

const styles = StyleSheet.create({
  mask: { flex: 1, backgroundColor: "rgba(2,6,17,.65)" },
  maskTouch: { flex: 1 },
  sheet: {
    backgroundColor: "#10192b",
    borderTopLeftRadius: 18,
    borderTopRightRadius: 18,
    paddingHorizontal: 18,
    paddingTop: 10,
    paddingBottom: 28,
  },
  grabber: {
    alignSelf: "center",
    width: 44,
    height: 4,
    borderRadius: 2,
    backgroundColor: "#31405c",
    marginBottom: 12,
  },
  title: { color: "#f1f5f9", fontSize: 17, fontWeight: "700" },
  desc: { color: "#8b97a8", fontSize: 12, marginTop: 4 },
  centerRow: { paddingVertical: 28, alignItems: "center" },
  statusCard: {
    marginTop: 14,
    backgroundColor: "#141a24",
    borderRadius: 12,
    padding: 16,
    borderWidth: 1,
    borderColor: "#26314a",
  },
  statusCardOk: { borderColor: "#166534", backgroundColor: "#0d2118" },
  statusCardRejected: { borderColor: "#7f1d1d", backgroundColor: "#230f12" },
  statusEmoji: { fontSize: 26 },
  statusTitle: { color: "#f1f5f9", fontSize: 15, fontWeight: "700", marginTop: 6 },
  statusText: { color: "#94a3b8", fontSize: 12, marginTop: 6, lineHeight: 18 },
  statusNote: { color: "#64748b", fontSize: 11, marginTop: 8 },
  applyBox: { marginTop: 14 },
  label: { color: "#8b97a8", fontSize: 12, marginBottom: 8 },
  noteInput: {
    backgroundColor: "#141a24",
    borderRadius: 10,
    borderWidth: 1,
    borderColor: "#26314a",
    color: "#fff",
    minHeight: 72,
    padding: 12,
    textAlignVertical: "top",
  },
  submitBtn: {
    marginTop: 12,
    backgroundColor: "#2563eb",
    borderRadius: 10,
    paddingVertical: 12,
    alignItems: "center",
  },
  submitText: { color: "#fff", fontWeight: "700", fontSize: 14 },
  msg: { color: "#34d399", fontSize: 12, marginTop: 10 },
  msgWarn: { color: "#fbbf24", fontSize: 12, marginTop: 10 },
  closeBtn: {
    marginTop: 14,
    borderRadius: 10,
    borderWidth: 1,
    borderColor: "#31405c",
    paddingVertical: 11,
    alignItems: "center",
  },
  closeText: { color: "#cbd5e1", fontSize: 13, fontWeight: "600" },
});
