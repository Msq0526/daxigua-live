import React, { useCallback, useState } from "react";
import { Pressable, StatusBar, StyleSheet, Text, View } from "react-native";
import { SafeAreaProvider, SafeAreaView } from "react-native-safe-area-context";
import { hasUserPerm } from "./src/api/client";
import { AuthProvider, useAuth } from "./src/auth/AuthContext";
import BroadcastPermPanel from "./src/components/BroadcastPermPanel";
import CustomerServiceBall from "./src/components/CustomerServiceBall";
import AppUpdateModal from "./src/components/AppUpdateModal";
import { AppUpdateProvider } from "./src/update/AppUpdateContext";
import BroadcastScreen from "./src/screens/BroadcastScreen";
import ListScreen from "./src/screens/ListScreen";
import LoginScreen from "./src/screens/LoginScreen";
import MeScreen from "./src/screens/MeScreen";
import ServerScreen from "./src/screens/ServerScreen";
import RankScreen from "./src/screens/RankScreen";
import RoomScreen from "./src/screens/RoomScreen";
import VodScreen from "./src/screens/VodScreen";

type Tab = "list" | "rank" | "vod" | "me";

function Shell() {
  const { ready, user, permReady, serverReady, recheckServer } = useAuth();
  const [tab, setTab] = useState<Tab>("list");
  const [roomId, setRoomId] = useState<string | null>(null);
  const [broadcasting, setBroadcasting] = useState(false);
  const [permPanel, setPermPanel] = useState(false);

  const canBroadcast = hasUserPerm(user, "broadcast");
  /** admin（超管）App 端只读：不开播 */
  const isAdmin = user?.isSuperAdmin === true;

  /** 底部「开播」入口：有权限直接进控制台，无权限弹申请面板 */
  const onBroadcastPress = useCallback(() => {
    // 冷启动权限未核实前一律先弹面板（面板内 /broadcast/my 会兜底校验），
    // 避免缓存 user 缺 permissions 时越权进入开播页
    if (permReady && canBroadcast) {
      setBroadcasting(true);
      return;
    }
    setPermPanel(true);
  }, [permReady, canBroadcast]);

  if (!ready) {
    return (
      <View style={[styles.root, styles.center]}>
        <Text style={styles.loading}>加载中…</Text>
      </View>
    );
  }

  // 还不知道服务器地址（全新安装、且打包时没写死地址）：首屏就是「服务器设置」，填完才能继续
  if (!serverReady) {
    return (
      <View style={styles.root}>
        <StatusBar barStyle="light-content" />
        <ServerScreen
          visible
          closable={false}
          onClose={() => undefined}
          onSaved={() => void recheckServer()}
        />
      </View>
    );
  }

  if (!user) {
    return (
      <View style={styles.root}>
        <StatusBar barStyle="light-content" />
        <LoginScreen />
      </View>
    );
  }

  return (
    <View style={styles.root}>
      <StatusBar barStyle="light-content" />
      {broadcasting ? (
        <BroadcastScreen onDone={() => setBroadcasting(false)} />
      ) : roomId ? (
        <RoomScreen roomId={roomId} onBack={() => setRoomId(null)} />
      ) : tab === "list" ? (
        <ListScreen
          onOpenRoom={setRoomId}
          onOpenVod={() => setTab("vod")}
        />
      ) : tab === "rank" ? (
        <RankScreen onOpenRoom={setRoomId} />
      ) : tab === "vod" ? (
        <VodScreen onGoMe={() => setTab("me")} />
      ) : (
        <MeScreen />
      )}

      {/* 全局客服悬浮球：仅非全屏页（广场/排行/影视/我的）显示，开播/房间播放页隐藏 */}
      {!roomId && !broadcasting ? <CustomerServiceBall /> : null}

      {!roomId && !broadcasting ? (
        <View style={styles.tabBar}>
          <Pressable style={styles.tab} onPress={() => setTab("list")}>
            <Text style={[styles.tabText, tab === "list" && styles.tabActive]}>广场</Text>
          </Pressable>
          <Pressable style={styles.tab} onPress={() => setTab("rank")}>
            <Text style={[styles.tabText, tab === "rank" && styles.tabActive]}>排行</Text>
          </Pressable>
          <Pressable style={styles.tab} onPress={() => setTab("vod")}>
            <Text style={[styles.tabText, tab === "vod" && styles.tabActive]}>影视</Text>
          </Pressable>
          {/* admin 只读账号不开播：隐藏中央红钮，tab 栏保持四项 */}
          {!isAdmin ? (
            <Pressable style={styles.tabCenter} onPress={onBroadcastPress}>
              <View style={styles.tabCenterBtn}>
                <Text style={styles.tabCenterText}>开播</Text>
              </View>
            </Pressable>
          ) : null}
          <Pressable style={styles.tab} onPress={() => setTab("me")}>
            <Text style={[styles.tabText, tab === "me" && styles.tabActive]}>我的</Text>
          </Pressable>
        </View>
      ) : null}

      <BroadcastPermPanel
        visible={permPanel}
        onClose={() => {
          setPermPanel(false);
          // 面板关闭时权限可能刚审批通过（轮询期间 refresh 已更新 user），直接放行进开播
          if (hasUserPerm(user, "broadcast")) setBroadcasting(true);
        }}
      />
    </View>
  );
}

export default function App() {
  return (
    <SafeAreaProvider>
      <SafeAreaView style={styles.root} edges={["top"]}>
        <AuthProvider>
          {/* 应用内更新：启动后自动检查一次新版本；下载弹窗挂在最外层，登录页 / 各个 tab 上都能弹 */}
          <AppUpdateProvider>
            <Shell />
            <AppUpdateModal />
          </AppUpdateProvider>
        </AuthProvider>
      </SafeAreaView>
    </SafeAreaProvider>
  );
}

const styles = StyleSheet.create({
  root: { flex: 1, backgroundColor: "#0b0f17" },
  center: { alignItems: "center", justifyContent: "center" },
  loading: { color: "#64748b" },
  tabBar: {
    flexDirection: "row",
    borderTopWidth: 1,
    borderTopColor: "#1e293b",
    backgroundColor: "#0f1520",
    paddingBottom: 18,
    paddingTop: 10,
  },
  tab: { flex: 1, alignItems: "center" },
  tabText: { color: "#64748b", fontSize: 13 },
  tabActive: { color: "#60a5fa", fontWeight: "700" },
  tabCenter: { flex: 1, alignItems: "center", marginTop: -18 },
  tabCenterBtn: {
    backgroundColor: "#dc2626",
    borderRadius: 24,
    width: 52,
    height: 52,
    alignItems: "center",
    justifyContent: "center",
    borderWidth: 3,
    borderColor: "#0b0f17",
  },
  tabCenterText: { color: "#fff", fontSize: 14, fontWeight: "700" },
});
