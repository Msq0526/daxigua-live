#!/usr/bin/env node
/**
 * 发布后递增 App 版本号：mobile/app.json 的 version（点分数字，末位 +1）和 android.versionCode（+1）。
 *
 * 为什么需要：安装包文件名是 dxg_v<version>.apk，服务器按「/downloads 里版本号最高」判断最新版，
 * App 内更新也靠「服务器最新版本 > 当前安装包版本」触发。源码变了但版本号没变 →
 * 同名文件覆盖、App 内更新既不提示、CDN 还可能拿到旧包。人工记得改版本号的成本高，这里做成机械动作。
 *
 * 用法：node apps/server/scripts/bump-app-version.mjs
 *   - 只在 App 源码确实变化、即将重新出包时由 app-autosync.sh / 部署脚本调用
 *   - 幂等：只在需要出一包新版本时调用；调用即递增
 *   - 输出新版本号（最后一行），便于调用方拿来做 CDN 刷新
 */
import fs from "node:fs";
import path from "node:path";

const ROOT = path.resolve(import.meta.dirname, "../../..");
const APP_JSON = path.join(ROOT, "mobile", "app.json");

let raw;
try {
  raw = fs.readFileSync(APP_JSON, "utf8");
} catch (e) {
  console.error(`[bump-version] 读不到 ${APP_JSON}：${e?.message ?? e}`);
  process.exit(1);
}

let json;
try {
  json = JSON.parse(raw);
} catch (e) {
  console.error(`[bump-version] ${APP_JSON} 不是合法 JSON：${e?.message ?? e}`);
  process.exit(1);
}

const cur = String(json?.expo?.version ?? "").trim();
if (!/^\d+(\.\d+)+$/.test(cur)) {
  console.error(`[bump-version] expo.version 不是点分数字版本号：${cur || "(空)"}`);
  process.exit(1);
}

// 末位 +1：1.7.0 → 1.7.1；1.7.9 → 1.7.10；1 → 1.1
const parts = cur.split(".");
parts[parts.length - 1] = String(Number(parts[parts.length - 1]) + 1);
const next = parts.join(".");

const oldCode = Number(json?.expo?.android?.versionCode ?? 0);
const nextCode = Number.isFinite(oldCode) ? Math.max(0, Math.floor(oldCode)) + 1 : 1;

json.expo.version = next;
if (json.expo.android && typeof json.expo.android === "object") {
  json.expo.android.versionCode = nextCode;
}

fs.writeFileSync(APP_JSON, JSON.stringify(json, null, 2) + "\n", "utf8");
console.log(`[bump-version] ${cur} (versionCode ${oldCode}) -> ${next} (versionCode ${nextCode})`);
console.log(next);
