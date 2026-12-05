import { Directory, File, Paths, type DownloadTask } from "expo-file-system";
import * as IntentLauncher from "expo-intent-launcher";
import appConfig from "../../app.json";
import { absoluteUrl, serverConfigured } from "../config";
import { compareVersions } from "../lib/version";
import { api } from "./client";

/**
 * App 内更新（Android）：问服务器最新的安装包版本 → 下载到缓存 → 调起系统安装器覆盖安装。
 * 这里只放「和系统 / 网络打交道」的部分，流程状态在 update/AppUpdateContext.tsx。
 */

/**
 * 当前 App 的版本：app.json 的 expo.version。安装包文件名 dxg_v<版本>.apk 也取自它，是唯一的版本来源
 * （package.json 的 version 是 npm 包用的，和安装包无关）。
 */
export const APP_VERSION: string = appConfig.expo.version;

/** /system/app-latest 的 data（服务器上没有安装包时四项都是 null） */
interface AppLatestInfo {
  version: string | null;
  url: string | null;
  sizeBytes: number | null;
  updatedAt: number | null;
}

export interface AppUpdateCheck {
  /** 服务器上最新的安装包版本；拿不到为 null */
  latest: string | null;
  /** 最新安装包的完整下载地址（按 App 当前连上的服务器地址拼）；拿不到为 null */
  url: string | null;
  /** 服务器报告的安装包大小（字节），下载完据此校验；服务器没给为 null */
  sizeBytes: number | null;
}

const noResult = (): AppUpdateCheck => ({ latest: null, url: null, sizeBytes: null });

/** 版本号只允许点分数字：它会被拼进缓存文件名 */
function isSafeVersion(v: unknown): v is string {
  return typeof v === "string" && /^\d+(\.\d+)*$/.test(v);
}

/**
 * 问服务器「你最新的安装包是哪个版本」。永不抛错：没有服务器地址 / 网络失败 / 服务器上没有安装包，
 * 一律返回 null。url 是相对路径，按 App 当前在用的服务器地址补全——刚做完多域名切换的话，
 * 下载地址也跟着切到能通的那个域名。
 */
export async function checkAppUpdate(): Promise<AppUpdateCheck> {
  try {
    // 还不知道服务器地址（首屏是「服务器设置」）：不发请求
    if (!serverConfigured()) return noResult();
    const info = await api.get<AppLatestInfo>("/system/app-latest", false);
    if (!info || !isSafeVersion(info.version)) return noResult();
    return {
      latest: info.version,
      url: typeof info.url === "string" && info.url ? (absoluteUrl(info.url) ?? null) : null,
      sizeBytes:
        typeof info.sizeBytes === "number" && Number.isFinite(info.sizeBytes) && info.sizeBytes > 0
          ? info.sizeBytes
          : null,
    };
  } catch {
    return noResult();
  }
}

/** 服务器上是否有比当前安装包更新的版本 */
export function hasNewerVersion(latest: string | null): boolean {
  return !!latest && compareVersions(latest, APP_VERSION) > 0;
}

/* ---------------- 缓存里的安装包 ---------------- */

/** 已下载的安装包放在缓存目录的 app-update/ 下（系统空间紧张时可能被清掉，丢了重新下载即可） */
const UPDATE_DIR = "app-update";

/** 某个版本的安装包在缓存里的位置 */
export function apkFile(version: string): File {
  return new File(Paths.cache, UPDATE_DIR, `dxg_v${version}.apk`);
}

/** 安装包是否下载完整：文件存在且非空；服务器报告了大小的话还必须一致 */
export function isApkComplete(file: File, sizeBytes: number | null): boolean {
  if (!file.exists || file.size <= 0) return false;
  return sizeBytes === null || file.size === sizeBytes;
}

/** 删掉一个缓存文件；不存在 / 删不掉都不抛错（删不掉的话下次下载会直接覆盖） */
export function removeApkFile(file: File): void {
  try {
    if (file.exists) file.delete();
  } catch {
    /* 删不掉就算了 */
  }
}

/** 清掉缓存里的安装包：keepVersion 传了就只删别的版本（换新版本后别让旧的占着空间） */
export function removeDownloadedApks(keepVersion?: string | null): void {
  try {
    const dir = new Directory(Paths.cache, UPDATE_DIR);
    if (!dir.exists) return;
    const keep = keepVersion ? apkFile(keepVersion).uri : null;
    for (const entry of dir.list()) {
      if (!(entry instanceof File) || entry.uri === keep) continue;
      removeApkFile(entry);
    }
  } catch {
    /* 目录不存在 / 读不了：没什么可清的 */
  }
}

/* ---------------- 下载 ---------------- */

export interface ApkDownload {
  /** 下载目标（没下完的半截文件也在这里） */
  file: File;
  /** 取消下载；之后 result 会 reject */
  cancel: () => void;
  /** 下载完成 resolve 为目标文件；HTTP 非 2xx / 网络错误 / 取消 → reject */
  result: Promise<File>;
}

/**
 * 把安装包下载到缓存（同名旧文件直接覆盖）。onProgress 回调（已下载字节, 总字节），总字节 ≤ 0 表示服务器没给长度。
 * HTTP 非 2xx 时 expo-file-system 直接 reject、不落文件；Android 上开始传输后失败会留下半截文件，由调用方删。
 */
export function downloadApk(
  url: string,
  version: string,
  onProgress: (written: number, total: number) => void,
): ApkDownload {
  const file = apkFile(version);
  // 上次没下完的 / 被动过的同名文件先删掉，免得把它当成下载好的
  removeApkFile(file);
  const task: DownloadTask = File.createDownloadTask(url, file, {
    onProgress: ({ bytesWritten, totalBytes }) => onProgress(bytesWritten, totalBytes),
  });
  return {
    file,
    cancel: () => task.cancel(),
    result: task.downloadAsync().then((downloaded) => {
      // null 只在「被暂停」时出现；本流程不暂停，保险起见按失败处理
      if (!downloaded) throw new Error("下载被中断");
      return downloaded;
    }),
  };
}

/* ---------------- 调起系统安装器 ---------------- */

/** Intent.FLAG_GRANT_READ_URI_PERMISSION：允许系统安装器读我们缓存目录里的文件（content URI） */
const FLAG_GRANT_READ_URI_PERMISSION = 1;
const ACTION_INSTALL_PACKAGE = "android.intent.action.INSTALL_PACKAGE";
const ACTION_VIEW = "android.intent.action.VIEW";
const APK_MIME_TYPE = "application/vnd.android.package-archive";

/**
 * 同一时间只能有一个系统页面在等返回——expo-intent-launcher 在上一个还没回来时再调会直接报错，
 * 所以这里排队：上一次的 Promise 结束（用户回到 App）后再发下一次。
 */
let installerQueue: Promise<unknown> = Promise.resolve();

/**
 * 调起系统安装器安装缓存里的安装包（同签名 + versionCode 递增 = 覆盖安装，登录态保留）。
 * 返回的 Promise 在用户从系统界面回到 App 时才结束，只有启动失败（系统没有能处理的安装器等）才会 reject。
 * Android 8+ 第一次会先弹系统的「不允许安装未知应用」提示，用户去设置里打开后回来由调用方再调一次。
 */
export function launchApkInstaller(file: File): Promise<void> {
  // content:// 地址由 expo-file-system 自带的 FileProvider 生成（缓存目录在它可共享的范围内）
  const data = file.contentUri;
  const run = async (): Promise<void> => {
    try {
      await IntentLauncher.startActivityAsync(ACTION_INSTALL_PACKAGE, {
        data,
        flags: FLAG_GRANT_READ_URI_PERMISSION,
      });
    } catch {
      // 个别系统不认 INSTALL_PACKAGE（API 29 起标记为废弃）：退回「用安装器打开这个 APK 文件」
      await IntentLauncher.startActivityAsync(ACTION_VIEW, {
        data,
        type: APK_MIME_TYPE,
        flags: FLAG_GRANT_READ_URI_PERMISSION,
      });
    }
  };
  const queued = installerQueue.then(run, run);
  installerQueue = queued.catch(() => undefined);
  return queued;
}
