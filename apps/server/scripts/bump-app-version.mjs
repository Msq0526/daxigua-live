#!/usr/bin/env node
/**
 * 发布前递增原生 App 版本号：native-android/version.properties 的 versionName（末位 +1）和 versionCode（+1）。
 *
 * 为什么需要：安装包文件名是 dxg_v<version>.apk，服务器按「/downloads 里版本号最高」判断最新版，
 * App 内更新也靠版本号比较。源码变了但版本号没变 → 同名文件覆盖，旧包检查不到更新、CDN 还可能拿到旧包。
 *
 * 用法：node apps/server/scripts/bump-app-version.mjs
 *   - 只在 App 源码确实变化、即将重新出包时由 app-autosync.sh / 部署脚本调用
 *   - 幂等：只在需要出一包新版本时调用；调用即递增
 *   - 输出新版本号（最后一行），便于调用方拿来做 CDN 刷新
 */
import fs from "node:fs";
import path from "node:path";

const ROOT = path.resolve(import.meta.dirname, "../../..");
const VERSION_FILE = path.join(ROOT, "native-android", "version.properties");

function readProps(text) {
  const out = {};
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#") || line.startsWith("!")) continue;
    const i = line.indexOf("=");
    if (i < 1) continue;
    out[line.slice(0, i).trim()] = line.slice(i + 1).trim();
  }
  return out;
}

let raw;
try {
  raw = fs.readFileSync(VERSION_FILE, "utf8");
} catch (e) {
  console.error(`[bump-version] 读不到 ${VERSION_FILE}：${e?.message ?? e}`);
  process.exit(1);
}

const props = readProps(raw);
const cur = String(props.versionName ?? "").trim();
if (!/^\d+(\.\d+)+$/.test(cur)) {
  console.error(`[bump-version] versionName 不是点分数字版本号：${cur || "(空)"}`);
  process.exit(1);
}

// 末位 +1：2.0.0 → 2.0.1；2.0.9 → 2.0.10
const parts = cur.split(".");
parts[parts.length - 1] = String(Number(parts[parts.length - 1]) + 1);
const next = parts.join(".");

const oldCode = Number(props.versionCode ?? 0);
const nextCode = Number.isFinite(oldCode) ? Math.max(0, Math.floor(oldCode)) + 1 : 1;

// 保留文件注释，只替换两行值。
let nextRaw = raw
  .replace(/^versionName=.*$/m, `versionName=${next}`)
  .replace(/^versionCode=.*$/m, `versionCode=${nextCode}`);
if (!/^versionName=/m.test(nextRaw)) nextRaw += `\nversionName=${next}\n`;
if (!/^versionCode=/m.test(nextRaw)) nextRaw += `\nversionCode=${nextCode}\n`;
if (!nextRaw.endsWith("\n")) nextRaw += "\n";

fs.writeFileSync(VERSION_FILE, nextRaw, "utf8");
console.log(`[bump-version] ${cur} (versionCode ${oldCode}) -> ${next} (versionCode ${nextCode})`);
console.log(next);
