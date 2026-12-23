import React, { useCallback, useEffect, useState } from "react";
import {
  AppState,
  Pressable,
  StatusBar,
  StyleSheet,
  Text,
  View,
  type AppStateStatus,
} from "react-native";
import { SafeAreaProvider, SafeAreaView } from "react-native-safe-area-context";
import { hasUserPerm, systemApi } from "./src/api/client";
import { AuthProvider, useAuth } from "./src/auth/AuthContext";
import BroadcastPermPanel from "./src/components/BroadcastPermPanel";
import CustomerServiceBall from "./src/components/CustomerServiceBall";
import AppUpdateModal from "./src/components/AppUpdateModal";
import { AppUpdateProvider } from "./src/update/AppUpdateContext";
import BroadcastScreen from "./src/screens/BroadcastScreen";
import ListScreen from "./src/screens/ListScreen";
import LoginScreen from "./src/screens/LoginScreen";
import MeScreen from "./src/screens/MeScreen";
import MomentsScreen from "./src/screens/MomentsScreen";
import ServerScreen from "./src/screens/ServerScreen";
import RankScreen from "./src/screens/RankScreen";
import RoomScreen from "./src/screens/RoomScreen";
import VodScreen from "./src/screens/VodScreen";

type Tab = "list" | "rank" | "vod" | "moments" | "me";

function Shell() {
  const { ready, user, permReady, serverReady, recheckServer } = useAuth();
  const [tab, setTab] = useState<Tab>("list");
  const [roomId, setRoomId] = useState<string | null>(null);
  const [broadcasting, setBroadcasting] = useState(false);
  const [permPanel, setPermPanel] = useState(false);

  // 影视库开没开（后台功能开关，默认关）：问到 true 才显示底部「影视」页。
  // 没问到 / 接口失败 / 旧版服务器不下发 vodEnabled → 不显示（同 Web 端）
  const [vodEnabled, setVodEnabled] = useState(false);
  // 瓜友圈开没开（后台功能开关，默认开）：旧版服务器不下发 momentsEnabled → 不显示
  const [momentsEnabled, setMomentsEnabled] = useState(false);

  // 进主界面后问一次，从后台回到前台再问一次；换了服务器会先登出再登录，所以按「有没有登录」重问
  const signedIn = user !== null;
  useEffect(() => {
    // 登出了就按关处理：换了台服务器再登录，不能沿用上一台的开关
    if (!serverReady || !signedIn) {
      setVodEnabled(false);
      setMomentsEnabled(false);
      return;
    }
    let cancelled = false; // 登出 / 换服务器之后，之前发出去的请求回来也不算数
    let seq = 0; // 只认最后一次问的结果（先发的请求可能后回来，别让旧结果盖掉新的）
    const ask = () => {
      const my = ++seq;
      systemApi
        .features()
        .then((f) => {
          if (!cancelled && my === seq) {
            setVodEnabled(f?.vodEnabled === true);
            setMomentsEnabled(f?.momentsEnabled === true);
          }
        })
        .catch(() => {
          /* 问不到保持现状（登录后第一次问不到就是关） */
        });
    };
    void ask();

    // 后台开 / 关了影视库，不用重新登录：回到前台时再问一次。
    // 只认「去过后台再回来」——iOS 上拉一下通知中心、来个电话也只是 inactive → active，不算
    let inBackground = false;
    const sub = AppState.addEventListener("change", (next: AppStateStatus) => {
      if (next === "background") {
        inBackground = true;
        return;
      }
      if (next !== "active" || !inBackground) return;
      inBackground = false;
      void ask();
    });
    return () => {
      cancelled = true;
      sub.remove();
    };
  }, [serverReady, signedIn]);

  // 功能开关关掉时不能停在对应页上（开关刚被关掉 / 换了台服务器）：按广场算
  const curTab: Tab =
    (tab === "vod" && !vodEnabled) || (tab === "moments" && !momentsEnabled) ? "list" : tab;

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
      ) : curTab === "list" ? (
        <ListScreen onOpenRoom={setRoomId} />
      ) : curTab === "rank" ? (
        <RankScreen onOpenRoom={setRoomId} />
      ) : curTab === "vod" ? (
        <VodScreen onGoMe={() => setTab("me")} />
      ) : curTab === "moments" ? (
        <MomentsScreen />
      ) : (
        <MeScreen />
      )}

      {/* 全局客服悬浮球：仅非全屏页（广场/排行/影视/我的）显示，开播/房间播放页隐藏 */}
      {!roomId && !broadcasting ? <CustomerServiceBall /> : null}

      {!roomId && !broadcasting ? (
        <View style={styles.tabBar}>
          <Pressable style={styles.tab} onPress={() => setTab("list")}>
            <Text style={[styles.tabText, curTab === "list" && styles.tabActive]}>广场</Text>
          </Pressable>
          <Pressable style={styles.tab} onPress={() => setTab("rank")}>
            <Text style={[styles.tabText, curTab === "rank" && styles.tabActive]}>排行</Text>
          </Pressable>
          {/* 影视库关着（默认关）就不出这一项，也没有别的入口能进影视页 */}
          {vodEnabled ? (
            <Pressable style={styles.tab} onPress={() => setTab("vod")}>
              <Text style={[styles.tabText, curTab === "vod" && styles.tabActive]}>影视</Text>
            </Pressable>
          ) : null}
          {/* admin 只读账号不开播：隐藏中央红钮 */}
          {!isAdmin ? (
            <Pressable style={styles.tabCenter} onPress={onBroadcastPress}>
              <View style={styles.tabCenterBtn}>
                <Text style={styles.tabCenterText}>开播</Text>
              </View>
            </Pressable>
          ) : null}
          {momentsEnabled ? (
            <Pressable style={styles.tab} onPress={() => setTab("moments")}>
              <Text style={[styles.tabText, curTab === "moments" && styles.tabActive]}>瓜友圈</Text>
            </Pressable>
          ) : null}
          <Pressable style={styles.tab} onPress={() => setTab("me")}>
            <Text style={[styles.tabText, curTab === "me" && styles.tabActive]}>我的</Text>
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
