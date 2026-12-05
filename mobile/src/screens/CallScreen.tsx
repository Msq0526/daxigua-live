import React, { useCallback, useEffect, useRef, useState } from "react";
import { ActivityIndicator, BackHandler, Modal, Pressable, StyleSheet, Text, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { RTCView, registerGlobals } from "react-native-webrtc";
import { usePreventScreenCapture } from "expo-screen-capture";
import WhepPlayer from "../components/WhepPlayer";
import { mmss, secondsUntil, useTicker } from "../hooks/useRoomInteractions";
import { normalizeStreamUrl } from "../config";
import { useCriticalScreen } from "../update/AppUpdateContext";
import type { WhipPublishControls } from "../hooks/useWhipPublish";

// 原生模块在非 Expo Go 的裸工程里需手动挂到全局（幂等，可重复调用）
registerGlobals();

interface Props {
  /** 对方的称呼（发起者看到的是主播，主播看到的是发起者昵称） */
  peerName: string;
  minutes: number;
  /** 通话到期时间；到点服务端自动挂断 */
  expiresAt?: number;
  /** 对方那一路的播放地址（已带通话级播放凭据） */
  peerWhepUrl?: string;
  peerPlaybackUrl?: string;
  /** 我这一路的推流（由所在页面建连；这里只显示状态、控制麦克风 / 摄像头） */
  publish: WhipPublishControls;
  /** 自己画面的本地预览流（摄像头关闭时为 null） */
  previewUrl: string | null;
  onHangup: () => void;
  /** 缩小：回到直播间 / 开播页，通话继续 */
  onMinimize: () => void;
}

/** 底部圆按钮 */
function Control({
  icon,
  label,
  off,
  danger,
  onPress,
}: {
  icon: string;
  label: string;
  off?: boolean;
  danger?: boolean;
  onPress: () => void;
}) {
  return (
    <Pressable
      onPress={onPress}
      style={({ pressed }) => [
        styles.ctl,
        off && styles.ctlOff,
        danger && styles.ctlDanger,
        pressed && styles.ctlPressed,
      ]}
      accessibilityRole="button"
      accessibilityLabel={label}
    >
      <Text style={styles.ctlIcon}>{icon}</Text>
      <Text style={[styles.ctlLabel, danger && styles.ctlLabelDanger]}>{label}</Text>
    </Pressable>
  );
}

/**
 * 独立的私密通话页：只有通话本身——对方画面（全屏）、自己的小窗、
 * 麦克风 / 摄像头开关、剩余时间、挂断。礼物、弹幕都不进来。
 * 挂断在 App 里同样按「已履约」结算，所以要连点两下确认，防止误触。
 */
export default function CallScreen({
  peerName,
  minutes,
  expiresAt,
  peerWhepUrl,
  peerPlaybackUrl,
  publish,
  previewUrl,
  onHangup,
  onMinimize,
}: Props) {
  const insets = useSafeAreaInsets();
  // 防录屏 / 防截屏（Android FLAG_SECURE；iOS 11+/13+ 同样生效）：通话页挂载期间禁止截屏录屏，
  // 退出通话页自动恢复。这是客户端能做到的最强保护——操作系统级的屏幕录制器录不到画面（显示为黑屏）。
  usePreventScreenCapture("pv-call");
  // 通话页期间不做启动时的自动更新检查（不盖下载弹窗、不开始下载）
  useCriticalScreen();
  const now = useTicker(true);
  // 不超过套餐总时长（本地时钟与服务器有几秒偏差时，别显示成「20:03 / 20 分钟」）
  const left = Math.min(secondsUntil(expiresAt, now), minutes * 60);
  const [confirmHangup, setConfirmHangup] = useState(false);
  const confirmTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const hangupRef = useRef(onHangup);
  hangupRef.current = onHangup;

  // 到点自动挂断（服务端也会在到期后自动挂断并结算）
  const expired = !!expiresAt && left <= 0;
  useEffect(() => {
    if (expired) hangupRef.current();
  }, [expired]);

  // 安卓返回键：缩小回直播间（不挂断）
  const minimizeRef = useRef(onMinimize);
  minimizeRef.current = onMinimize;
  useEffect(() => {
    const sub = BackHandler.addEventListener("hardwareBackPress", () => {
      minimizeRef.current();
      return true;
    });
    return () => sub.remove();
  }, []);

  const hangup = useCallback(() => {
    if (confirmHangup) {
      if (confirmTimer.current) clearTimeout(confirmTimer.current);
      hangupRef.current();
      return;
    }
    setConfirmHangup(true);
    confirmTimer.current = setTimeout(() => setConfirmHangup(false), 3000);
  }, [confirmHangup]);

  useEffect(() => () => {
    if (confirmTimer.current) clearTimeout(confirmTimer.current);
  }, []);

  return (
    <Modal visible animationType="fade" statusBarTranslucent onRequestClose={onMinimize}>
      <View style={styles.root}>
        {/* 对方画面（全屏，铺满屏幕） */}
        <View style={styles.stage}>
          <WhepPlayer
            whepUrl={normalizeStreamUrl(peerWhepUrl)}
            hlsUrl={normalizeStreamUrl(peerPlaybackUrl)}
            live
            fill
            objectFit="cover"
            controls={false}
          />
        </View>

        {/* 顶部：对方 + 剩余时间 */}
        <View style={[styles.top, { top: insets.top + 10 }]}>
          <View style={styles.pill}>
            <Text style={styles.pillLock}>🔒</Text>
            <Text style={styles.pillText} numberOfLines={1}>
              {peerName}
            </Text>
            <Text style={styles.pillSub}>私密通话</Text>
          </View>
          <View style={{ alignItems: "flex-end", gap: 4 }}>
            <View style={[styles.pill, left <= 60 && styles.pillWarn]}>
              <Text style={[styles.pillText, left <= 60 && styles.pillTextWarn]}>剩余 {mmss(left)}</Text>
              <Text style={styles.pillSub}>/{minutes} 分钟</Text>
            </View>
            <View style={styles.guardPill}>
              <Text style={styles.guardText}>🛡 已开启防录屏</Text>
            </View>
          </View>
        </View>

        {/* 自己的画面（小窗） */}
        <View style={[styles.self, { top: insets.top + 58 }]}>
          {previewUrl ? (
            <RTCView style={StyleSheet.absoluteFill} streamURL={previewUrl} objectFit="cover" />
          ) : publish.state === "connecting" && !publish.error ? (
            <View style={[StyleSheet.absoluteFill, styles.selfOff]}>
              <ActivityIndicator color="#94a3b8" />
              <Text style={styles.selfOffText}>正在连接…</Text>
            </View>
          ) : (
            <View style={[StyleSheet.absoluteFill, styles.selfOff]}>
              <Text style={styles.selfOffIcon}>📷</Text>
              <Text style={styles.selfOffText}>摄像头已关闭</Text>
            </View>
          )}
          {previewUrl ? (
            <View style={styles.selfTag}>
              <Text style={styles.selfTagText}>
                {publish.state === "live" ? "我的画面" : publish.state === "connecting" ? "连接中…" : "连接已断开"}
              </Text>
            </View>
          ) : null}
        </View>

        {/* 底部操作 */}
        <View style={[styles.controls, { bottom: insets.bottom + 24 }]}>
          <Control
            icon={publish.micOn ? "🎤" : "🔇"}
            label={publish.micOn ? "麦克风开" : "麦克风关"}
            off={!publish.micOn}
            onPress={() => void publish.toggleMic()}
          />
          <Control
            icon={publish.cameraOn ? "📷" : "🚫"}
            label={publish.cameraOn ? "摄像头开" : "摄像头关"}
            off={!publish.cameraOn}
            onPress={() => void publish.toggleCamera()}
          />
          <Control
            icon="📞"
            label={confirmHangup ? "确认挂断" : "挂断"}
            danger
            onPress={hangup}
          />
          <Control icon="⤡" label="缩小" onPress={onMinimize} />
        </View>

        {publish.error ? (
          <View style={styles.toast}>
            <Text style={styles.toastText}>{publish.error}</Text>
          </View>
        ) : null}
      </View>
    </Modal>
  );
}

const styles = StyleSheet.create({
  root: { flex: 1, backgroundColor: "#000" },
  stage: { ...StyleSheet.absoluteFill },
  top: {
    position: "absolute",
    left: 14,
    right: 14,
    flexDirection: "row",
    justifyContent: "space-between",
    alignItems: "center",
    gap: 8,
  },
  pill: {
    flexDirection: "row",
    alignItems: "center",
    gap: 6,
    paddingHorizontal: 12,
    paddingVertical: 7,
    borderRadius: 999,
    backgroundColor: "rgba(18,22,31,0.78)",
    borderWidth: 1,
    borderColor: "rgba(148,163,184,0.2)",
    maxWidth: "62%",
  },
  pillWarn: { borderColor: "rgba(255,69,58,0.6)" },
  guardPill: {
    paddingHorizontal: 9,
    paddingVertical: 3,
    borderRadius: 999,
    backgroundColor: "rgba(18,22,31,0.72)",
    borderWidth: 1,
    borderColor: "rgba(48,209,88,0.35)",
  },
  guardText: { color: "#7ee2a8", fontSize: 10, fontWeight: "600" },
  pillLock: { fontSize: 13 },
  pillText: { color: "#f1f5f9", fontSize: 14, fontWeight: "700" },
  pillTextWarn: { color: "#ff6b6b" },
  pillSub: { color: "#94a3b8", fontSize: 12 },
  self: {
    position: "absolute",
    right: 14,
    width: 112,
    height: 84,
    borderRadius: 14,
    overflow: "hidden",
    backgroundColor: "#1c1c1e",
    borderWidth: 1,
    borderColor: "rgba(148,163,184,0.2)",
  },
  selfOff: { alignItems: "center", justifyContent: "center", backgroundColor: "#2c2c2e" },
  selfOffIcon: { fontSize: 22 },
  selfOffText: { color: "#94a3b8", fontSize: 11, marginTop: 2 },
  selfTag: {
    position: "absolute",
    left: 6,
    bottom: 5,
    paddingHorizontal: 7,
    paddingVertical: 2,
    borderRadius: 999,
    backgroundColor: "rgba(0,0,0,0.6)",
  },
  selfTagText: { color: "#cbd5e1", fontSize: 10 },
  controls: {
    position: "absolute",
    left: 14,
    right: 14,
    flexDirection: "row",
    justifyContent: "center",
    gap: 10,
  },
  ctl: {
    minWidth: 72,
    alignItems: "center",
    paddingVertical: 10,
    paddingHorizontal: 10,
    borderRadius: 20,
    backgroundColor: "rgba(28,28,30,0.82)",
    borderWidth: 1,
    borderColor: "rgba(148,163,184,0.16)",
  },
  ctlOff: { backgroundColor: "rgba(255,69,58,0.18)", borderColor: "rgba(255,69,58,0.45)" },
  ctlDanger: { backgroundColor: "#ff453a", borderColor: "#ff453a" },
  ctlPressed: { opacity: 0.75, transform: [{ scale: 0.96 }] },
  ctlIcon: { fontSize: 22, lineHeight: 26 },
  ctlLabel: { color: "#94a3b8", fontSize: 12, marginTop: 3 },
  ctlLabelDanger: { color: "rgba(255,255,255,0.9)" },
  toast: {
    position: "absolute",
    left: 20,
    right: 20,
    bottom: 132,
    alignItems: "center",
  },
  toastText: {
    color: "#fff",
    fontSize: 13,
    textAlign: "center",
    backgroundColor: "rgba(0,0,0,0.75)",
    paddingHorizontal: 14,
    paddingVertical: 8,
    borderRadius: 999,
    overflow: "hidden",
  },
});
