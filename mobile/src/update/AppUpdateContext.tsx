import React, { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState } from "react";
import { Alert, AppState, Platform, type AppStateStatus } from "react-native";
import AsyncStorage from "@react-native-async-storage/async-storage";
import { useAuth } from "../auth/AuthContext";
import {
  APP_VERSION,
  apkFile,
  checkAppUpdate,
  downloadApk,
  hasNewerVersion,
  isApkComplete,
  launchApkInstaller,
  removeApkFile,
  removeDownloadedApks,
  type ApkDownload,
} from "../api/app-update";

/**
 * App 内更新的流程状态：启动后自动检查一次 +「我的 → 检查更新」手动检查 →
 * 有新版本就在 App 内下载（AppUpdateModal 显示进度）→ 调起系统安装器覆盖安装。
 * 与系统 / 网络打交道的部分在 api/app-update.ts，这里只管流程。
 */

/** 应用内更新走的是 Android 的安装器；其它平台不做（也没有 iOS 工程） */
const SUPPORTED = Platform.OS === "android";
/** 启动后过多久做自动检查：错开启动时的登录态校验 / 列表拉取 */
const AUTO_CHECK_DELAY_MS = 5000;
/**
 * 上次调起安装器要装的版本（本地保存）。它等于当前运行的版本 = 那次 App 内安装成功过，「允许安装未知应用」
 * 早就开过了；不等（还没装过 / 上次没装成）= 下一次调起系统可能先弹权限提示，用户也许会去设置页再回来。
 */
const LAST_INSTALL_VERSION_KEY = "starlive.updateLastInstallVersion";
/**
 * 可能有权限提示的那一次，调起安装器后在系统界面停留多久、回到 App 才自动再调起一次：
 * 去设置页再回来肯定不止这么久，而刚弹出来就点了「取消」的（用户并不想装）不该再弹一遍。
 */
const RELAUNCH_MIN_AWAY_MS = 2000;

export type AppUpdateStatus = "idle" | "downloading" | "downloaded" | "failed";

export interface AppUpdateState {
  status: AppUpdateStatus;
  /** 新版本的版本号（idle 以外的状态都有） */
  version: string | null;
  /** 新版本安装包的完整下载地址 */
  url: string | null;
  /** 服务器报告的安装包大小（字节）；服务器没给为 null */
  sizeBytes: number | null;
  /** 已下载 / 总字节数（总字节数 ≤ 0 = 服务器没给长度） */
  receivedBytes: number;
  totalBytes: number;
  /** 安装器调起过：之后「我的」里的入口显示「重新安装」 */
  installLaunched: boolean;
  /** 系统安装界面正显示着（调起安装器的 Promise 还没返回）：入口转圈，避免重复点击 */
  installing: boolean;
}

/** 手动检查的结果，由「我的」页面决定弹哪种提示（有新版本时下载弹窗会自己弹出来） */
export type AppUpdateCheckResult = "update" | "latest" | "failed";

interface AppUpdateApi {
  state: AppUpdateState;
  /** 手动检查（「我的 → 检查更新」） */
  check: () => Promise<AppUpdateCheckResult>;
  /** 取消下载并删掉没下完的文件；下载失败弹窗里的「取消」也走这里 */
  cancelDownload: () => void;
  /** 下载失败后重试 */
  retryDownload: () => void;
  /** 调起系统安装器安装已下载的安装包（到用户从系统界面回到 App 才结束） */
  install: () => Promise<void>;
  /** 关键页面（私密通话 / 开播）挂载期间 +1、卸载时 -1：见 useCriticalScreen */
  setCritical: (delta: 1 | -1) => void;
}

/** 一个待处理的新版本 */
interface NewVersion {
  version: string;
  url: string;
  sizeBytes: number | null;
}

const IDLE: AppUpdateState = {
  status: "idle",
  version: null,
  url: null,
  sizeBytes: null,
  receivedBytes: 0,
  totalBytes: 0,
  installLaunched: false,
  installing: false,
};

const AppUpdateContext = createContext<AppUpdateApi | null>(null);

export function AppUpdateProvider({ children }: { children: React.ReactNode }) {
  const { ready, serverReady } = useAuth();
  const [state, setState] = useState<AppUpdateState>(IDLE);
  /** 最新状态给不随渲染重建的回调读 */
  const stateRef = useRef(state);
  stateRef.current = state;

  /** 关键页面（私密通话 / 开播）挂载了几个：> 0 时启动自动检查先不弹 */
  const criticalRef = useRef(0);
  const [critical, setCriticalCount] = useState(0);
  /** 每次启动只自动检查一次 */
  const autoCheckedRef = useRef(false);
  /** 正在处理的新版本（下载中 / 已下载 / 失败弹窗开着）：同一个版本不重复发起 */
  const versionRef = useRef<string | null>(null);
  /** 进行中的下载；null = 没在下载 */
  const taskRef = useRef<ApkDownload | null>(null);
  /** 这一次调起安装器可能带着系统的权限提示：回到 App 时自动再调起一次（去过设置页开了权限的话，这次才是真正的安装确认） */
  const armedRef = useRef(false);
  /** 之前是否成功装过一次（上次要装的版本 == 当前运行的版本）；启动时从本地存储读 */
  const installedBeforeRef = useRef(false);
  const backgroundAtRef = useRef<number | null>(null);
  const installingRef = useRef(false);
  /** 每次调起安装器 +1：上一次的收尾不会把后来那次标成「已结束」 */
  const installTokenRef = useRef(0);

  useEffect(() => {
    void AsyncStorage.getItem(LAST_INSTALL_VERSION_KEY)
      .then((v) => {
        installedBeforeRef.current = v === APP_VERSION;
      })
      .catch(() => undefined);
  }, []);

  const setCritical = useCallback((delta: 1 | -1) => {
    criticalRef.current = Math.max(0, criticalRef.current + delta);
    setCriticalCount(criticalRef.current);
  }, []);

  /**
   * 调起系统安装器。auto = 回到 App 时的自动重拉（不再重新武装，免得每次返回都弹）。
   * 一直等到用户从系统界面回到 App 才结束。
   */
  const install = useCallback(async (auto = false): Promise<void> => {
    const s = stateRef.current;
    if (s.status !== "downloaded" || !s.version) return;
    // 入口连点：系统安装界面已经开着了，不用再调
    if (!auto && installingRef.current) return;
    const file = apkFile(s.version);
    // 缓存被系统清掉了：回到「检查更新」，重新下载
    if (!isApkComplete(file, s.sizeBytes)) {
      versionRef.current = null;
      setState({ ...IDLE });
      Alert.alert("安装包已失效", "请重新检查更新");
      return;
    }
    // 还没有过一次成功的 App 内安装：系统可能先弹「允许安装未知应用」，用户也许去设置页再回来 →
    // 回到 App 时自动重拉一次。成功装过一次之后权限早已开过，系统直接是安装确认——用户点「取消」就是不想装，
    // 不再自动重拉（「我的」里的「重新安装」一直可用）。
    if (!auto && !installedBeforeRef.current) {
      armedRef.current = true;
      void AsyncStorage.setItem(LAST_INSTALL_VERSION_KEY, s.version).catch(() => undefined);
    }
    installingRef.current = true;
    const token = ++installTokenRef.current;
    setState((prev) => ({ ...prev, installing: true, installLaunched: true }));
    try {
      await launchApkInstaller(file);
    } catch {
      armedRef.current = false;
      Alert.alert("无法调起安装器", "请在「我的」里点「重新安装」再试一次");
    } finally {
      if (installTokenRef.current === token) {
        installingRef.current = false;
        setState((prev) => ({ ...prev, installing: false }));
      }
    }
  }, []);

  /** 下载完成（或缓存里已经有完整文件）：进入待安装，并问一句是否立即安装 */
  const enterDownloaded = useCallback(
    (info: NewVersion) => {
      setState({ ...IDLE, status: "downloaded", version: info.version, url: info.url, sizeBytes: info.sizeBytes });
      Alert.alert(`发现新版本 v${info.version}`, "新版本已下载，是否立即安装？", [
        { text: "稍后", style: "cancel" },
        { text: "立即安装", onPress: () => void install() },
      ]);
    },
    [install],
  );

  /** 开始下载新版本（弹窗随之显示）；完成后校验大小再进入待安装 */
  const runDownload = useCallback(
    (info: NewVersion) => {
      let task: ApkDownload;
      try {
        task = downloadApk(info.url, info.version, (written, total) => {
          setState((s) => (s.status === "downloading" ? { ...s, receivedBytes: written, totalBytes: total } : s));
        });
      } catch {
        setState({ ...IDLE, status: "failed", version: info.version, url: info.url, sizeBytes: info.sizeBytes });
        return;
      }
      taskRef.current = task;
      setState({ ...IDLE, status: "downloading", version: info.version, url: info.url, sizeBytes: info.sizeBytes });
      void task.result
        .then((file) => {
          if (taskRef.current !== task) return; // 已取消：cancelDownload 收尾过了
          // HTTP 状态码不对 expo-file-system 已经 reject 了；这里再核对大小（半截文件 / 服务器换了包）
          if (!isApkComplete(file, info.sizeBytes)) throw new Error("安装包不完整");
          taskRef.current = null;
          enterDownloaded(info);
        })
        .catch(() => {
          if (taskRef.current !== task) return;
          taskRef.current = null;
          removeApkFile(task.file); // 半截文件删掉，免得下次被当成下载好的
          setState((s) => ({ ...s, status: "failed" }));
        });
    },
    [enterDownloaded],
  );

  /** 发现新版本：缓存里已有完整安装包就直接待安装（不重复下载），否则开始下载 */
  const startUpdate = useCallback(
    (info: NewVersion) => {
      if (versionRef.current === info.version) return;
      versionRef.current = info.version;
      removeDownloadedApks(info.version); // 别的版本的旧安装包清掉
      if (isApkComplete(apkFile(info.version), info.sizeBytes)) enterDownloaded(info);
      else runDownload(info);
    },
    [enterDownloaded, runDownload],
  );

  const cancelDownload = useCallback(() => {
    versionRef.current = null;
    setState({ ...IDLE });
    const task = taskRef.current;
    if (!task) return;
    // 先摘掉句柄：下载的收尾逻辑看到句柄不在了就不再改状态
    taskRef.current = null;
    task.cancel();
    // 等原生这边真正停了再删文件（它可能还握着文件在写）；期间若又开始了同一个版本的下载则不动
    void task.result
      .catch(() => undefined)
      .then(() => {
        if (taskRef.current?.file.uri !== task.file.uri) removeApkFile(task.file);
      });
  }, []);

  const retryDownload = useCallback(() => {
    const s = stateRef.current;
    if (!s.version || !s.url) return;
    versionRef.current = null;
    startUpdate({ version: s.version, url: s.url, sizeBytes: s.sizeBytes });
  }, [startUpdate]);

  const check = useCallback(async (): Promise<AppUpdateCheckResult> => {
    if (!SUPPORTED) return "failed";
    const info = await checkAppUpdate();
    if (!info.latest || !info.url) return "failed";
    if (!hasNewerVersion(info.latest)) {
      // 已是最新：之前下载过又没装上的安装包（比如刚覆盖安装完重启回来）顺手清掉
      if (stateRef.current.status === "idle") removeDownloadedApks();
      return "latest";
    }
    startUpdate({ version: info.latest, url: info.url, sizeBytes: info.sizeBytes });
    return "update";
  }, [startUpdate]);

  /** 启动后的自动检查：每次启动只查一次；有新版本才弹下载窗，已是最新 / 查不到一律静默 */
  const autoCheck = useCallback(async () => {
    if (autoCheckedRef.current) return;
    autoCheckedRef.current = true;
    const info = await checkAppUpdate();
    if (!info.latest || !info.url || !hasNewerVersion(info.latest)) {
      // 服务器明确说没有更新的版本：之前下载过又没装上的安装包顺手清掉（查询失败时不动，留着下次用）
      if (info.latest && stateRef.current.status === "idle") removeDownloadedApks();
      return;
    }
    // 查询期间用户进了私密通话 / 开播页：这次就不弹了，别盖在关键页面上
    if (criticalRef.current > 0) return;
    startUpdate({ version: info.latest, url: info.url, sizeBytes: info.sizeBytes });
  }, [startUpdate]);

  // 服务器地址就绪后延迟几秒自动检查一次。还在关键页面（私密通话 / 开播）里先不查，出来后再查。
  // 没有服务器地址（首屏是「服务器设置」）时 serverReady 为 false，自然不查。
  useEffect(() => {
    if (!SUPPORTED || !ready || !serverReady || critical > 0) return;
    const t = setTimeout(() => void autoCheck(), AUTO_CHECK_DELAY_MS);
    return () => clearTimeout(t);
  }, [ready, serverReady, critical, autoCheck]);

  // 已下载待安装、且这次调起可能带着系统的权限提示：用户从「允许安装未知应用」设置页回到 App 时，
  // 自动再调起一次安装器——第一次调起只是触发了系统的权限提示，开了权限回来得有人再拉一次。
  // 每次手动调起最多自动重拉一次，不会循环。
  useEffect(() => {
    if (state.status !== "downloaded") return;
    const sub = AppState.addEventListener("change", (next: AppStateStatus) => {
      if (next === "background") {
        backgroundAtRef.current = Date.now();
        return;
      }
      if (next !== "active" || !armedRef.current) return;
      armedRef.current = false;
      const away = backgroundAtRef.current === null ? 0 : Date.now() - backgroundAtRef.current;
      if (away < RELAUNCH_MIN_AWAY_MS) return; // 刚调起就回来 = 直接点了「取消」
      void install(true);
    });
    return () => sub.remove();
  }, [state.status, install]);

  const value = useMemo<AppUpdateApi>(
    () => ({
      state,
      check,
      cancelDownload,
      retryDownload,
      install: () => install(),
      setCritical,
    }),
    [state, check, cancelDownload, retryDownload, install, setCritical],
  );

  return <AppUpdateContext.Provider value={value}>{children}</AppUpdateContext.Provider>;
}

export function useAppUpdate(): AppUpdateApi {
  const ctx = useContext(AppUpdateContext);
  if (!ctx) throw new Error("useAppUpdate 必须在 AppUpdateProvider 内使用");
  return ctx;
}

/**
 * 私密通话页 / 开播页挂载期间调用：启动时的自动更新检查不往上面盖下载弹窗，也不开始下载。
 */
export function useCriticalScreen(): void {
  const { setCritical } = useAppUpdate();
  useEffect(() => {
    setCritical(1);
    return () => setCritical(-1);
  }, [setCritical]);
}
