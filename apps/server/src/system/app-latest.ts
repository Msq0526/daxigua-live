import { promises as fs } from "fs";
import path from "path";

/**
 * 「检查更新」的服务端依据：/downloads/ 目录里实际存在的安装包，取版本最高的那个。
 * 不读任何配置 / 数据库——服务器上有什么文件，App 就能更新到什么版本。
 */

/** 安装包文件名：dxg_v<版本>.apk（版本 = 点分数字，与 mobile/scripts/build-apk.sh 的命名一致） */
const APK_NAME_RE = /^dxg_v(\d+(?:\.\d+)*)\.apk$/;

/** /downloads/ 静态目录对外的前缀（main.ts 托管 web dist 时一并托管） */
const DOWNLOADS_URL_PREFIX = "/downloads/";

/** 没找到安装包时四项都是 null */
export interface AppLatestInfo {
  /** 安装包版本（取自文件名） */
  version: string | null;
  /**
   * 下载地址，相对路径：App 按自己当前连上的服务器地址补全——主域名被墙切到备用域名时，
   * 下载地址跟着切，不用在服务端判断该报哪个域名
   */
  url: string | null;
  /** 文件大小（字节） */
  sizeBytes: number | null;
  /** 文件修改时间（毫秒时间戳） */
  updatedAt: number | null;
}

const NO_APK: AppLatestInfo = { version: null, url: null, sizeBytes: null, updatedAt: null };

/** 从文件名里解析版本号（dxg_v1.5.0.apk → "1.5.0"）；不是安装包的命名返回 null */
export function parseApkVersion(fileName: string): string | null {
  const m = APK_NAME_RE.exec(fileName);
  return m ? m[1] : null;
}

/** 版本号的一段按数值算；认不出 / 负数按 0 处理（compareVersions 对任何输入都不抛错） */
function segmentOf(part: string | undefined): number {
  const n = Number(part);
  return Number.isSafeInteger(n) && n >= 0 ? n : 0;
}

/**
 * 比较两个点分数字版本号：a < b 返回 -1，相等返回 0，a > b 返回 1。
 * 逐段按数值比较（1.10.0 > 1.9.0，不是字符串比较）；段数不同的，缺的段按 0 算（1.5 等于 1.5.0）。
 */
export function compareVersions(a: string, b: string): number {
  const as = a.split(".");
  const bs = b.split(".");
  const n = Math.max(as.length, bs.length);
  for (let i = 0; i < n; i++) {
    const d = segmentOf(as[i]) - segmentOf(bs[i]);
    if (d !== 0) return d < 0 ? -1 : 1;
  }
  return 0;
}

/** 候选安装包从新到旧排序：版本高的在前；数值相同的版本（1.5 与 1.5.0）段多的在前，保证结果确定 */
function newestFirst(a: { version: string }, b: { version: string }): number {
  return -compareVersions(a.version, b.version) || b.version.split(".").length - a.version.split(".").length;
}

/**
 * 在目录里找版本最高的安装包。只认 dxg_v<版本>.apk 这一种命名：.apk-source-hash、临时文件、
 * 其它名字一律忽略。目录不存在 / 读不了 / 没有安装包：四项都返回 null，绝不抛错——
 * 检查更新是锦上添花，不能因为目录没挂上就把接口拖垮。
 */
export async function findLatestApk(dir: string): Promise<AppLatestInfo> {
  let names: string[];
  try {
    names = await fs.readdir(dir);
  } catch {
    return { ...NO_APK }; // 目录不存在 / 不可读
  }
  const candidates = names
    .map((name) => ({ name, version: parseApkVersion(name) }))
    .filter((c): c is { name: string; version: string } => c.version !== null)
    .sort(newestFirst);
  for (const c of candidates) {
    try {
      const st = await fs.stat(path.join(dir, c.name));
      // 同名的目录 / 读不了的文件（正在写入、权限不足）跳过，看下一个候选
      if (st.isFile()) {
        return {
          version: c.version,
          url: `${DOWNLOADS_URL_PREFIX}${c.name}`,
          sizeBytes: st.size,
          updatedAt: Math.round(st.mtimeMs),
        };
      }
    } catch {
      /* 这个文件读不了：试下一个 */
    }
  }
  return { ...NO_APK };
}
