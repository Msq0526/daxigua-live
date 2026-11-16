import React, { useEffect, useState } from "react";
import { Alert, Image, Pressable, ScrollView, StyleSheet, Text, TextInput, View } from "react-native";
import {
  broadcastApi,
  hasUserPerm,
  type BroadcastApplication,
} from "../api/client";
import { absoluteUrl } from "../config";
import { useAuth } from "../auth/AuthContext";

interface Props {
  /** 余额（币），由 MeScreen 已加载的数据传入；null 表示还没拉到 */
  coins: number | null;
  /** 货币名/符号，来自 system/config，缺省用西瓜币默认值 */
  currencyName?: string;
  currencySymbol?: string;
  onBack: () => void;
}

function formatTime(v: string | number | undefined): string {
  if (v === undefined || v === null || v === "") return "--";
  const n = typeof v === "number" ? v : Number(v);
  const fmt = (d: Date): string => {
    const p = (x: number) => String(x).padStart(2, "0");
    return (
      d.getFullYear() + "-" + p(d.getMonth() + 1) + "-" + p(d.getDate()) +
      " " + p(d.getHours()) + ":" + p(d.getMinutes())
    );
  };
  if (Number.isFinite(n) && n > 0) {
    const ms = n < 1e12 ? n * 1000 : n; // 秒 / 毫秒时间戳容错
    const d = new Date(ms);
    if (!Number.isNaN(d.getTime())) return fmt(d);
  }
  const d2 = new Date(v);
  if (!Number.isNaN(d2.getTime())) return fmt(d2);
  return String(v);
}

/**
 * 个人资料详情页（MeScreen 头像区点击进入）：
 * 大头像、用户名、UID、余额、会员状态、开播权限状态卡、注册时间。
 * 只展示 /auth/me 与已有接口返回的字段，不造数据。
 */
export default function ProfileScreen({ coins, currencyName, currencySymbol, onBack }: Props) {
  const { user, logout, refresh } = useAuth();
  const [app, setApp] = useState<BroadcastApplication | null>(null);
  const [appBusy, setAppBusy] = useState(false);
  const [appMsg, setAppMsg] = useState("");
  // 行内申请留言输入（Alert.prompt 仅 iOS，跨平台统一用 TextInput）
  const [inputVisible, setInputVisible] = useState(false);
  const [permNote, setPermNote] = useState("");

  useEffect(() => {
    // 无权限用户拉一次申请状态，展示 审批中/已拒绝/未申请
    if (user && !hasUserPerm(user, "broadcast")) {
      broadcastApi
        .my()
        .then(setApp)
        .catch(() => undefined);
    }
  }, [user]);

  if (!user) return null;
  const perm = hasUserPerm(user, "broadcast");
  const avatar = user.avatarUrl ? absoluteUrl(user.avatarUrl) : undefined;

  const applyPerm = () => {
    if (appBusy) return;
    // Alert.prompt 仅 iOS，Android 没有：改为行内留言输入（permInput 状态）
    setInputVisible((v) => !v);
    setAppMsg("");
  };

  const submitPerm = async () => {
    setAppBusy(true);
    setAppMsg("");
    try {
      await broadcastApi.apply(permNote.trim() || undefined);
      setAppMsg("申请已提交，等待管理员审核");
      setInputVisible(false);
      const r = await broadcastApi.my().catch(() => null);
      setApp(r);
      await refresh().catch(() => undefined);
    } catch (e) {
      setAppMsg((e as Error).message);
    } finally {
      setAppBusy(false);
    }
  };

  const confirmLogout = (mode: "logout" | "switch") => {
    const isSwitch = mode === "switch";
    Alert.alert(
      isSwitch ? "切换账号" : "退出登录",
      isSwitch ? "将退出当前账号并前往登录页，确认切换？" : "确定要退出当前账号吗？",
      [
        { text: "取消", style: "cancel" },
        {
          text: isSwitch ? "切换" : "退出",
          style: "destructive",
          onPress: () => void logout(),
        },
      ],
    );
  };

  const permCard = () => {
    if (perm) {
      return (
        <View style={[styles.permCard, styles.permOk]}>
          <Text style={styles.permTitle}>✅ 开播权限已开通</Text>
          <Text style={styles.permText}>可在底部「开播」进入开播控制台</Text>
        </View>
      );
    }
    if (app?.status === "pending") {
      return (
        <View style={[styles.permCard, styles.permPending]}>
          <Text style={styles.permTitle}>⏳ 开播权限审批中</Text>
          <Text style={styles.permText}>申请正在等待管理员处理</Text>
          {app.note ? <Text style={styles.permNote}>留言：{app.note}</Text> : null}
        </View>
      );
    }
    if (app?.status === "rejected") {
      return (
        <View style={[styles.permCard, styles.permRejected]}>
          <Text style={styles.permTitle}>❌ 开播申请已拒绝</Text>
          <Text style={styles.permText}>
            {app.rejectReason ? `原因：${app.rejectReason}` : "管理员驳回了你的申请"}
          </Text>
          <Pressable style={styles.permBtn} disabled={appBusy} onPress={applyPerm}>
            <Text style={styles.permBtnText}>重新申请</Text>
          </Pressable>
        </View>
      );
    }
    return (
      <View style={[styles.permCard, styles.permNone]}>
        <Text style={styles.permTitle}>⭕ 开播权限未申请</Text>
        <Text style={styles.permText}>开播需要管理员审批，提交申请后等待开通</Text>
        {inputVisible ? (
          <View style={styles.permInputBox}>
            <TextInput
              style={styles.permInput}
              multiline
              placeholder="申请留言（选填，供管理员参考）"
              placeholderTextColor="#6b7280"
              value={permNote}
              onChangeText={setPermNote}
              maxLength={255}
            />
            <Pressable
              style={[styles.permBtn, appBusy && { opacity: 0.6 }]}
              disabled={appBusy}
              onPress={() => void submitPerm()}
            >
              <Text style={styles.permBtnText}>{appBusy ? "提交中…" : "确认提交"}</Text>
            </Pressable>
          </View>
        ) : (
          <Pressable style={styles.permBtn} onPress={applyPerm}>
            <Text style={styles.permBtnText}>申请开播权限</Text>
          </Pressable>
        )}
      </View>
    );
  };

  return (
    <ScrollView style={styles.wrap} contentContainerStyle={{ padding: 16, paddingBottom: 40 }}>
      <View style={styles.topRow}>
        <Pressable onPress={onBack} hitSlop={10}>
          <Text style={styles.backText}>‹ 返回</Text>
        </Pressable>
        <Text style={styles.title}>个人资料</Text>
        <View style={{ width: 44 }} />
      </View>

      <View style={styles.profileCard}>
        {avatar ? (
          <Image source={{ uri: avatar }} style={styles.avatarBig} />
        ) : (
          <View style={[styles.avatarBig, styles.avatarFallback]}>
            <Text style={styles.avatarBigText}>{user.name?.slice(0, 1).toUpperCase() ?? "?"}</Text>
          </View>
        )}
        <Text style={styles.name}>{user.name}</Text>
        <Text style={styles.sub}>
          @{user.username}
          {user.isSuperAdmin ? " · 管理员" : ""}
          {user.levelBadge ? ` · ${user.levelBadge}` : ""}
        </Text>
        <View style={styles.uidRow}>
          <Text style={styles.uidLabel}>UID</Text>
          <Text style={styles.uidValue}>{user.id}</Text>
        </View>
      </View>

      <View style={styles.card}>
        <View style={styles.itemRow}>
          <Text style={styles.itemLabel}>余额</Text>
          <Text style={styles.itemValue}>
            {coins === null ? "--" : coins.toLocaleString()} {currencySymbol ?? "币"}
          </Text>
        </View>
        <View style={styles.itemRow}>
          <Text style={styles.itemLabel}>{currencyName ?? "西瓜币"}会员</Text>
          <Text style={[styles.itemValue, { color: "#fcd34d" }]}>在「我的」页查看 / 续费</Text>
        </View>
        <View style={styles.itemRow}>
          <Text style={styles.itemLabel}>注册时间</Text>
          <Text style={styles.itemValue}>{formatTime(user.createdAt)}</Text>
        </View>
        {user.email ? (
          <View style={styles.itemRow}>
            <Text style={styles.itemLabel}>邮箱</Text>
            <Text style={[styles.itemValue, styles.itemSmall]}>{user.email}</Text>
          </View>
        ) : null}
        <View style={styles.itemRow}>
          <Text style={styles.itemLabel}>账号状态</Text>
          <Text style={[styles.itemValue, user.banned ? { color: "#f87171" } : { color: "#34d399" }]}>
            {user.banned ? "已封禁" : "正常"}
            {user.muted ? " · 已禁言" : ""}
          </Text>
        </View>
      </View>

      {permCard()}

      {appMsg ? <Text style={styles.appMsg}>{appMsg}</Text> : null}

      <Pressable
        style={[styles.bigBtn, styles.logoutBtn]}
        onPress={() => confirmLogout("logout")}
      >
        <Text style={styles.bigBtnText}>退出登录</Text>
      </Pressable>
      <Pressable
        style={[styles.bigBtn, styles.switchBtn]}
        onPress={() => confirmLogout("switch")}
      >
        <Text style={[styles.bigBtnText, { color: "#93c5fd" }]}>切换账号</Text>
      </Pressable>
    </ScrollView>
  );
}

const styles = StyleSheet.create({
  wrap: { flex: 1, backgroundColor: "#0b0f17" },
  topRow: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    marginBottom: 16,
  },
  backText: { color: "#60a5fa", fontSize: 15 },
  title: { color: "#f1f5f9", fontSize: 16, fontWeight: "700" },
  profileCard: { alignItems: "center", paddingVertical: 20 },
  avatarBig: {
    width: 96,
    height: 96,
    borderRadius: 48,
    marginBottom: 12,
    backgroundColor: "#1e3a8a",
  },
  avatarFallback: { alignItems: "center", justifyContent: "center" },
  avatarBigText: { color: "#fff", fontSize: 34, fontWeight: "700" },
  name: { color: "#f1f5f9", fontSize: 19, fontWeight: "700" },
  sub: { color: "#8b97a8", fontSize: 13, marginTop: 4 },
  uidRow: {
    flexDirection: "row",
    alignItems: "center",
    marginTop: 10,
    backgroundColor: "#141a24",
    borderRadius: 8,
    paddingHorizontal: 10,
    paddingVertical: 5,
  },
  uidLabel: { color: "#64748b", fontSize: 11, marginRight: 8 },
  uidValue: { color: "#cbd5e1", fontSize: 11 },
  card: {
    backgroundColor: "#141a24",
    borderRadius: 14,
    padding: 16,
    marginTop: 14,
  },
  itemRow: {
    flexDirection: "row",
    justifyContent: "space-between",
    alignItems: "center",
    paddingVertical: 8,
  },
  itemLabel: { color: "#8b97a8", fontSize: 13 },
  itemValue: { color: "#f1f5f9", fontSize: 13, fontWeight: "600", flexShrink: 1, textAlign: "right" },
  itemSmall: { fontSize: 11, color: "#94a3b8", fontWeight: "400" },
  permCard: {
    borderRadius: 14,
    padding: 16,
    marginTop: 14,
    borderWidth: 1,
  },
  permOk: { backgroundColor: "#0d2118", borderColor: "#166534" },
  permPending: { backgroundColor: "#1a1533", borderColor: "#4c3a86" },
  permRejected: { backgroundColor: "#230f12", borderColor: "#7f1d1d" },
  permNone: { backgroundColor: "#141a24", borderColor: "#26314a" },
  permTitle: { color: "#f1f5f9", fontSize: 14, fontWeight: "700" },
  permText: { color: "#94a3b8", fontSize: 12, marginTop: 6, lineHeight: 18 },
  permNote: { color: "#64748b", fontSize: 11, marginTop: 6 },
  permBtn: {
    marginTop: 12,
    backgroundColor: "#2563eb",
    borderRadius: 10,
    paddingVertical: 10,
    alignItems: "center",
  },
  permBtnText: { color: "#fff", fontWeight: "700", fontSize: 13 },
  permInputBox: { marginTop: 12 },
  permInput: {
    backgroundColor: "#0b0f17",
    borderRadius: 10,
    borderWidth: 1,
    borderColor: "#26314a",
    color: "#fff",
    minHeight: 64,
    padding: 10,
    textAlignVertical: "top",
  },
  appMsg: { color: "#34d399", fontSize: 12, marginTop: 10 },
  bigBtn: {
    marginTop: 16,
    borderRadius: 12,
    paddingVertical: 13,
    alignItems: "center",
  },
  logoutBtn: { backgroundColor: "#dc2626" },
  switchBtn: { backgroundColor: "#101a2e", borderWidth: 1, borderColor: "#2563eb" },
  bigBtnText: { color: "#fff", fontWeight: "700", fontSize: 14 },
});
