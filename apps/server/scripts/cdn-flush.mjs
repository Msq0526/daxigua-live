#!/usr/bin/env node
/**
 * 极速CDN（CdnFly 面板）缓存刷新 / 预热客户端。
 *
 * 用途：APK 发布、前端重新构建、上传新视频后，主动调用 CDN 的刷新 / 预热接口，
 * 让边缘节点立刻拿到新文件，而不是等缓存过期（APK 旧缓存 1 天）或被源站 IP 下载
 * （第一次编完 APK 用户直接打源站，非常慢）。
 *
 * 接口：
 *   POST {CDNFLY_URL}/login              {account,password} -> data.access_token
 *   POST {CDNFLY_URL}/v1/jobs            {type,data} 或 [{...},...]
 *     type=clean_url      刷新单个 URL      data={url:"https://站点/路径"}
 *     type=clean_dir      刷新目录          data={url:"https://站点/目录/"}（必须以 / 结尾）
 *     type=pre_cache_url  预热单个 URL      data={url:"https://站点/路径"}
 *   请求头：access-token: <token>   （令牌有有效期，本脚本每次调用都重新登录）
 *
 * 环境变量（.env，可选）：
 *   CDNFLY_URL       面板地址（默认 https://cdn.tycdn.vip）
 *   CDNFLY_ACCOUNT   面板账号
 *   CDNFLY_PASSWORD  面板密码
 *   CDNFLY_SITES     加速域名，逗号分隔（如 dxg4.lol,dxg3.lol）
 *
 * 用法（在项目根目录执行）：
 *   node apps/server/scripts/cdn-flush.mjs apk 1.7.1
 *       = 刷新 + 预热所有站点的 /downloads/dxg_v1.7.1.apk
 *   node apps/server/scripts/cdn-flush.mjs apk-latest
 *       = 读 .env 的 CDNFLY_SITES，对 /downloads/ 做目录刷新 + 预热 /app 与 / 页面
 *   node apps/server/scripts/cdn-flush.mjs url https://dxg4.lol/downloads/dxg_v1.7.1.apk
 *   node apps/server/scripts/cdn-flush.mjs dir https://dxg4.lol/downloads/
 *   node apps/server/scripts/cdn-flush.mjs preheat https://dxg4.lol/downloads/dxg_v1.7.1.apk
 *
 * 设计原则：失败不影响主流程——部署脚本里只打印警告，不退出/不中断部署。
 */
import fs from "fs";
import path from "path";

const ROOT = path.resolve(import.meta.dirname, "../../..");

/** 从 .env 读取（已存在进程环境变量的不覆盖；不依赖 dotenv 包，脚本可在部署镜像外运行） */
function readEnv(key, fallback = "") {
  if (process.env[key] !== undefined && process.env[key] !== "") return String(process.env[key]);
  try {
    const text = fs.readFileSync(path.join(ROOT, ".env"), "utf8");
    for (const raw of text.split(/\r?\n/)) {
      const line = raw.trim();
      if (!line || line.startsWith("#")) continue;
      const i = line.indexOf("=");
      if (i <= 0) continue;
      if (line.slice(0, i).trim() !== key) continue;
      let v = line.slice(i + 1).trim();
      if ((v.startsWith('"') && v.endsWith('"')) || (v.startsWith("'") && v.endsWith("'"))) v = v.slice(1, -1);
      return v;
    }
  } catch {
    /* 没有 .env：用环境变量 / 默认值 */
  }
  return fallback;
}

const BASE = readEnv("CDNFLY_URL", "https://cdn.tycdn.vip").replace(/\/+$/, "");
const ACCOUNT = readEnv("CDNFLY_ACCOUNT");
const PASSWORD = readEnv("CDNFLY_PASSWORD");
const SITES = readEnv("CDNFLY_SITES")
  .split(/[,，\s]+/)
  .map((s) => s.trim())
  .filter(Boolean);

const TIMEOUT_MS = 15000;

async function post(url, body, headers = {}) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), TIMEOUT_MS);
  try {
    const res = await fetch(url, {
      method: "POST",
      headers: { "content-type": "application/json", ...headers },
      body: JSON.stringify(body),
      signal: ctrl.signal,
    });
    const text = await res.text();
    let json;
    try {
      json = JSON.parse(text);
    } catch {
      throw new Error(`HTTP ${res.status}，响应不是 JSON：${text.slice(0, 200)}`);
    }
    return json;
  } finally {
    clearTimeout(timer);
  }
}

function fail(msg) {
  console.error(`[cdn-flush] ${msg}`);
  process.exit(1);
}

/** 登录拿 token；未配置账号或登录失败返回空串（调用方决定是否算错误） */
async function login() {
  if (!ACCOUNT || !PASSWORD) return "";
  const r = await post(`${BASE}/login`, { account: ACCOUNT, password: PASSWORD });
  if (r?.code !== 0 || !r?.data?.access_token) {
    throw new Error(`登录失败：${r?.msg ?? "未知错误"}`);
  }
  return r.data.access_token;
}

/**
 * 提交一批刷新 / 预热任务。
 * tasks: [{ type: "clean_url"|"clean_dir"|"pre_cache_url", url }]
 * 返回每个任务的提交结果（成功/失败），不抛错——调用方只记录日志。
 */
async function flush(tasks) {
  if (tasks.length === 0) return [];
  if (!ACCOUNT || !PASSWORD) {
    console.error("[cdn-flush] 未配置 CDNFLY_ACCOUNT / CDNFLY_PASSWORD，跳过 CDN 刷新");
    return [];
  }
  const token = await login();
  const headers = { "access-token": token };
  /** CdnFly 允许一次提交一个对象或对象数组；按 20 个一批，避免单次请求过大 */
  const results = [];
  const BATCH = 20;
  for (let i = 0; i < tasks.length; i += BATCH) {
    const batch = tasks.slice(i, i + BATCH).map((t) => ({ type: t.type, data: { url: t.url } }));
    const payload = batch.length === 1 ? batch[0] : batch;
    try {
      // 数组提交时服务端返回的 code 可能以字符串形式出现（实测 "0"）
      const r = await post(`${BASE}/v1/jobs`, payload, headers);
      const ok = String(r?.code) === "0";
      results.push({ batch: batch.length, ok, msg: r?.msg ?? "" });
      console.log(`[cdn-flush] ${batch.length} 条任务 => ${ok ? "成功" : "失败"}：${r?.msg ?? ""}`);
    } catch (e) {
      results.push({ batch: batch.length, ok: false, msg: String(e?.message ?? e) });
      console.error(`[cdn-flush] ${batch.length} 条任务提交异常：${e?.message ?? e}`);
    }
  }
  return results;
}

/** 站点列表：优先 .env 的 CDNFLY_SITES；没配则按 --sites 参数兜底 */
function sitesFromArg(cliSites) {
  const list = cliSites
    ? cliSites.split(/[,，\s]+/).map((s) => s.trim()).filter(Boolean)
    : SITES;
  return list.map((s) => s.replace(/^https?:\/\//i, "").replace(/\/+$/, ""));
}

function usage() {
  console.log(
    [
      "用法：node apps/server/scripts/cdn-flush.mjs <命令> [参数]",
      "  apk <版本号>               刷新并预热所有站点的 /downloads/dxg_v<版本>.apk",
      "  url <完整URL>              刷新单个 URL（clean_url）",
      "  dir <目录URL>              刷新目录（clean_dir，URL 必须以 / 结尾）",
      "  preheat <完整URL>          预热单个 URL（pre_cache_url）",
      "  --sites a.com,b.com        可选：本次使用的站点域名（不填用 .env 的 CDNFLY_SITES）",
    ].join("\n"),
  );
}

const args = process.argv.slice(2);
const cmd = args[0];
const positional = args.slice(1).filter((a) => !a.startsWith("--"));
let cliSites = "";
const sitesIdx = args.indexOf("--sites");
if (sitesIdx >= 0 && args[sitesIdx + 1]) cliSites = args[sitesIdx + 1];
const sites = sitesFromArg(cliSites);

if (!cmd || cmd === "-h" || cmd === "--help") {
  usage();
  process.exit(0);
}

try {
  if (cmd === "apk") {
    const version = positional[0];
    if (!version) fail("apk 命令需要版本号，例如：apk 1.7.1");
    if (sites.length === 0) fail("没有站点域名：在 .env 配 CDNFLY_SITES，或加 --sites a.com,b.com");
    const tasks = [];
    for (const site of sites) {
      const url = `https://${site}/downloads/dxg_v${version}.apk`;
      // 刷新（旧同名文件）+ 预热（把新文件拉到边缘，首个访客直接命中）
      tasks.push({ type: "clean_url", url }, { type: "pre_cache_url", url });
    }
    const results = await flush(tasks);
    if (results.length && results.every((r) => !r.ok)) process.exit(1);
  } else if (cmd === "url") {
    const url = positional[0];
    if (!url) fail("url 命令需要完整 URL");
    await flush([{ type: "clean_url", url }]);
  } else if (cmd === "dir") {
    const url = positional[0];
    if (!url) fail("dir 命令需要目录 URL");
    if (!url.endsWith("/")) fail("clean_dir 的 URL 必须以 / 结尾");
    await flush([{ type: "clean_dir", url }]);
  } else if (cmd === "preheat") {
    const url = positional[0];
    if (!url) fail("preheat 命令需要完整 URL");
    await flush([{ type: "pre_cache_url", url }]);
  } else {
    usage();
    process.exit(2);
  }
} catch (e) {
  console.error(`[cdn-flush] ${e?.message ?? e}`);
  process.exit(1);
}
