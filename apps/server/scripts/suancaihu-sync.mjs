/**
 * 聚合站（live.suancaihu.eu.org）自动同步脚本——监控 122 平台主播，自动同步到直播广场。
 *
 * 工作原理：
 * 1. 拿聚合站的登录态，两种方式按顺序来：
 *    - 配了 SUANCAIHU_COOKIE（人自己登录后复制的 cookie）：直接带 cookie 调站点接口，不启动浏览器；
 *    - 没配、或者 cookie 不可用：puppeteer-core 驱动本机 Chrome（持久 profile，headed 窗口）打开站点，
 *      自动填访问密码，等 Turnstile 人机验证自己通过后保持登录态。登录页的人机验证是给人做的，
 *      这个脚本不会去伪装或者自动点它——验证不让过时（云服务器上常见）就用 cookie 方式。
 * 2. 每 SYNC_INTERVAL_MINUTES 分钟抓取全部平台主播流地址；
 * 3. 与上一轮快照对比：地址有变化 → 删除旧「聚合站同步」订阅（连带删旧频道房）
 *    → 把当前清单作为 TXT 走统一导入管道（探活过滤死链 → 建房上架直播广场）；
 * 4. 无变化则跳过本轮。
 *
 * 运行：node apps/server/scripts/suancaihu-sync.mjs          （常驻循环，24h 无人值守）
 *       node apps/server/scripts/suancaihu-sync.mjs --once   （单轮同步后退出，适合 cron）
 * Linux 服务器（无显示器）：Chrome 以「有头」模式跑在 Xvfb 虚拟屏幕里，Turnstile 才能通过：
 *   apt install -y xvfb chromium-browser   （或 google-chrome-stable）
 *   xvfb-run -a node apps/server/scripts/suancaihu-sync.mjs
 * 常驻自启：见 apps/server/scripts/install-sync-linux.sh（systemd）与
 *           apps/server/scripts/install-sync-windows.ps1（Windows 计划任务）。
 * 配置（.env 或环境变量）：
 *   SUANCAIHU_URL        站点地址（默认 https://live.suancaihu.eu.org/）
 *   SUANCAIHU_PASSWORD   访问密码（默认 ghs）
 *   SUANCAIHU_COOKIE     站点登录 cookie（可选）：自己电脑的浏览器登录后，从开发者工具里复制请求头里的 Cookie。
 *                        填了就不启动浏览器、直接带 cookie 调接口（见 suancaihu-fetch.mjs）；约 24 小时过期，
 *                        日志提示「不认这个 cookie」后重新登录、重新填
 *   SYNC_INTERVAL_MINUTES 同步间隔分钟（默认 30）
 *   PLATFORM_URL         平台地址（默认 http://localhost:3000）
 *   SYNC_BOT_USER / SYNC_BOT_PASS  平台同步机器人账号（默认 sync-bot）
 *   CHROME_PATH          Chrome 可执行路径（默认自动探测：Windows/Linux 常见路径）
 *   HEADLESS             true = 无头模式（默认 false；Linux 下配合 xvfb-run 保持有头）
 *   HTTPS_PROXY / HTTP_PROXY / NO_PROXY   出站代理（可选）：服务器连不上聚合站时配。浏览器方式由 Chromium 读，
 *                        cookie 方式由 suancaihu-fetch.mjs 读；平台地址（PLATFORM_URL）记得写进 NO_PROXY
 */

import puppeteer from "puppeteer-core";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describeCookieFailure, fetchChannelsWithCookie } from "./suancaihu-fetch.mjs";

// ── 读取项目根 .env（与 server 同源配置） ──
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, "../../..");
try {
  const envText = fs.readFileSync(path.join(ROOT, ".env"), "utf8");
  for (const line of envText.split(/\r?\n/)) {
    const m = line.match(/^\s*([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)\s*$/);
    if (!m) continue;
    let v = m[2].trim();
    if ((v.startsWith('"') && v.endsWith('"')) || (v.startsWith("'") && v.endsWith("'"))) v = v.slice(1, -1);
    if (process.env[m[1]] === undefined) process.env[m[1]] = v;
  }
} catch {
  /* 无 .env 时跳过 */
}

const SITE_URL = process.env.SUANCAIHU_URL || "https://live.suancaihu.eu.org/";
const SITE_PASSWORD = process.env.SUANCAIHU_PASSWORD || "ghs";
// 登录 cookie（可选）：人自己登录聚合站后复制出来的。配了就优先直接带 cookie 调接口（见 suancaihu-fetch.mjs）；
// 日志里任何地方都不打它的值
const SITE_COOKIE = (process.env.SUANCAIHU_COOKIE || "").trim();
const INTERVAL_MIN = Number(process.env.SYNC_INTERVAL_MINUTES || 30);
const PLATFORM_URL = (process.env.PLATFORM_URL || "http://localhost:3000").replace(/\/+$/, "");
const BOT_USER = process.env.SYNC_BOT_USER || "sync-bot";
// 机器人是超管账号：密码必须由部署方显式提供（.env 的 SYNC_BOT_PASS），这里不设默认值——
// 写死的默认密码一旦随仓库公开，等于给所有部署留了一个谁都知道的超管入口。
const BOT_PASS = process.env.SYNC_BOT_PASS || "";
if (!BOT_PASS) {
  console.error("[suancaihu-sync] 启动失败：未配置 SYNC_BOT_PASS（同步机器人为超管账号，密码必须显式设置）");
  process.exit(1);
}
const HEADLESS = process.env.HEADLESS === "true";
const SUB_NAME = "聚合站同步";

const CHROME_CANDIDATES = [
  process.env.CHROME_PATH,
  // Windows
  "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe",
  "C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe",
  process.env.LOCALAPPDATA ? path.join(process.env.LOCALAPPDATA, "Google/Chrome/Application/chrome.exe") : "",
  // Linux
  "/usr/bin/google-chrome-stable",
  "/usr/bin/google-chrome",
  "/usr/bin/chromium-browser",
  "/usr/bin/chromium",
  "/snap/bin/chromium",
].filter(Boolean);

function log(...args) {
  console.log(`[${new Date().toLocaleString("zh-CN", { hour12: false })}]`, ...args);
}

function findChrome() {
  for (const p of CHROME_CANDIDATES) {
    if (p && fs.existsSync(p)) return p;
  }
  throw new Error("找不到 Chrome，请设置 CHROME_PATH 环境变量");
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** 页面内抓取全部平台主播（在站点登录态下执行） */
async function scrapeAll(page) {
  return page.evaluate(async () => {
    const pl = (await (await fetch("/api/platforms")).json()).data || [];
    const out = [];
    let idx = 0;
    const CONC = 3;
    async function worker() {
      while (idx < pl.length) {
        const p = pl[idx++];
        try {
          let page = 1;
          for (;;) {
            const r = await (await fetch(`/api/streamers/${encodeURIComponent(p.code)}?page=${page}&pageSize=30`)).json();
            const arr = r.data || [];
            for (const s of arr) {
              if (s.address) out.push({ name: `${p.name}-${s.title}`, url: s.address, platform: p.name });
            }
            if (!r.pagination || !r.pagination.hasNext || page >= 50) break;
            page++;
          }
        } catch {
          /* 单平台失败跳过 */
        }
      }
    }
    await Promise.all(Array.from({ length: CONC }, worker));
    // URL 去重（站点多个「平台」是同一批流的马甲）
    const seen = new Set();
    const uniq = [];
    for (const s of out) {
      if (seen.has(s.url)) continue;
      seen.add(s.url);
      const name = String(s.name || "").replace(/[,\r\n#]/g, " ").trim().slice(0, 60) || "未命名";
      uniq.push({ name, url: s.url, platform: s.platform });
    }
    return uniq;
  });
}

/** 平台侧：登录拿会话 cookie */
async function platformLogin() {
  const resp = await fetch(`${PLATFORM_URL}/api/auth/login`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ account: BOT_USER, password: BOT_PASS }),
  });
  const setCookie = resp.headers.get("set-cookie");
  if (!resp.ok || !setCookie) throw new Error(`平台登录失败 HTTP ${resp.status}`);
  // set-cookie 可能多段（session + 其他），全部带上
  return setCookie.split(/,(?=[^;]+=)/).map((c) => c.split(";")[0]).join("; ");
}

/** 平台侧：找到并删除「聚合站同步」订阅（连带删除其频道房） */
async function deleteOldSub(cookie) {
  const list = await (await fetch(`${PLATFORM_URL}/api/tvbox/subs`, { headers: { cookie } })).json();
  const subs = list?.data || [];
  const mine = subs.find((s) => s.name === SUB_NAME);
  if (!mine) return false;
  const del = await fetch(`${PLATFORM_URL}/api/tvbox/subs`, {
    method: "DELETE",
    headers: { "Content-Type": "application/json", cookie },
    body: JSON.stringify({ id: mine.id }),
  });
  if (!del.ok) throw new Error(`删除旧订阅失败 HTTP ${del.status}`);
  return true;
}

/** 平台侧：把清单作为 TXT 上传走统一导入（探活过滤 + 建房上架） */
async function importChannels(cookie, channels) {
  const txt = channels.map((c) => `${c.name},${c.url}`).join("\n");
  const fd = new FormData();
  fd.append("file", new Blob([txt], { type: "text/plain" }), "suancaihu-sync.txt");
  fd.append("name", SUB_NAME);
  fd.append("kind", "live");
  const resp = await fetch(`${PLATFORM_URL}/api/content/import`, {
    method: "POST",
    headers: { cookie },
    body: fd,
  });
  const body = await resp.json().catch(() => ({}));
  if (resp.status === 400 && /探活失败/.test(body.message || "")) {
    return { imported: 0, skipped: channels.length, note: body.message };
  }
  if (!resp.ok || body.code !== 0) {
    throw new Error(`导入失败 HTTP ${resp.status}: ${body.message || "未知错误"}`);
  }
  return body.data;
}

/** 站点登录：检测验证页并自动提交密码 */
async function ensureLogin(page) {
  const needLogin = await page.evaluate(() => !!document.querySelector("#password"));
  if (!needLogin) return true;
  log("站点要求登录，自动填密码提交…");
  await page.evaluate((pwd) => {
    const el = document.querySelector("#password");
    if (el) el.value = pwd;
  }, SITE_PASSWORD);
  // 等 Turnstile token 就绪（widget async 加载，自动挑战通常 1-5s 出 token）
  let token = "";
  for (let i = 0; i < 25; i++) {
    await sleep(1000);
    token = await page.evaluate(() => document.querySelector('[name="cf-turnstile-response"]')?.value || "");
    if (token) break;
  }
  if (!token) {
    log("⚠️ Turnstile token 未生成（20s），下轮重试");
    return false;
  }
  await page.click("#passwordForm button[type=submit]");
  // 等待登录完成（最长 15s）
  for (let i = 0; i < 15; i++) {
    await sleep(1000);
    const ok = await page.evaluate(() => !document.querySelector("#password"));
    if (ok) {
      log("站点登录成功");
      return true;
    }
  }
  const err = await page.evaluate(() => document.querySelector("#errorMessage")?.textContent || "");
  log(`⚠️ 站点登录未完成（${err || "无错误提示"}），下轮重试`);
  return false;
}

async function syncOnce(getPage) {
  // 1. 拿站点清单：配了 cookie 就直接调接口；没配、或者 cookie 不可用，再走浏览器
  let channels = null;
  if (SITE_COOKIE) {
    const r = await fetchChannelsWithCookie({ siteUrl: SITE_URL, cookie: SITE_COOKIE });
    if (r.ok) {
      channels = r.channels;
      log(
        `cookie 方式抓取完成：${channels.length} 个唯一流地址（${r.platforms} 个平台${
          r.unavailablePlatforms ? `，其中 ${r.unavailablePlatforms} 个平台源站暂时拉不到数据` : ""
        }${r.failedPlatforms ? `，${r.failedPlatforms} 个没拉到数据已跳过` : ""}）`,
      );
    } else {
      const { reason, hint } = describeCookieFailure(r);
      log(`⚠️ cookie 方式不可用：${reason}。`);
      log(`   ${hint}`);
    }
  }
  if (!channels) {
    // 浏览器方式：先确保站点登录态（人机验证自己通过才算登录上）
    if (!(await ensureLogin(await getPage()))) return { ok: false, reason: "site-login" };

    // 抓全量
    channels = await scrapeAll(await getPage());
  }
  if (channels.length === 0) {
    return { ok: false, reason: "抓取 0 条（登录态可能失效，下轮重走登录）" };
  }
  log(`抓取完成：${channels.length} 个唯一流地址`);

  // 3. 快照对比（地址集合一致 → 无需同步）
  const snapPath = path.join(ROOT, "logs", "suancaihu-last-snapshot.json");
  let last = { urls: [] };
  try {
    last = JSON.parse(fs.readFileSync(snapPath, "utf8"));
  } catch {
    /* 首轮无快照 */
  }
  const currentUrls = channels.map((c) => c.url).sort();
  const lastUrls = (last.urls || []).sort();
  const same = currentUrls.length === lastUrls.length && currentUrls.every((u, i) => u === lastUrls[i]);
  if (same) {
    log(`清单与上轮一致（${channels.length} 条），跳过同步`);
    return { ok: true, skipped: true, count: channels.length };
  }
  const added = currentUrls.filter((u) => !lastUrls.includes(u)).length;
  const removed = lastUrls.filter((u) => !currentUrls.includes(u)).length;
  log(`检测到变化：新增 ${added} 个地址，移除 ${removed} 个 → 开始同步`);

  // 4. 平台侧：删旧订阅（连带删旧房）→ 导入新清单
  const cookie = await platformLogin();
  const hadOld = await deleteOldSub(cookie);
  const result = await importChannels(cookie, channels);
  fs.writeFileSync(snapPath, JSON.stringify({ urls: currentUrls, at: Date.now() }), "utf8");
  log(
    `同步完成：${hadOld ? "已移除旧频道房，" : ""}导入 ${result.imported} 条` +
      (result.skipped ? `（探活跳过 ${result.skipped} 条死链）` : "") +
      (result.duplicated ? `，去重 ${result.duplicated}` : "") +
      `——直播广场已更新`,
  );
  return { ok: true, count: channels.length, ...result };
}

const ONCE = process.argv.includes("--once");

function isPidAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return e.code === "EPERM"; // 进程存在，只是没权限发信号
  }
}

/**
 * 清理 Chrome profile 残留的单例锁（SingletonLock / SingletonSocket / SingletonCookie）。
 * 上一次不是正常退出（容器被重建 / 强杀、机器重启、崩溃）时锁还在；换了个主机名再启动（容器重建后主机名会变），
 * Chrome 就认为「配置文件正被另一台电脑上的进程使用」，弹一个没人点的对话框卡住，机器人永远起不来。
 * 锁指向「主机名-进程号」：只有「就是本机、且那个进程还活着」才算真的被占用，其余一律按残留清掉。
 */
function clearStaleProfileLock(profileDir) {
  let target = "";
  try {
    target = fs.readlinkSync(path.join(profileDir, "SingletonLock"));
  } catch {
    return; // 没有锁
  }
  const cut = target.lastIndexOf("-");
  const host = target.slice(0, cut);
  const pid = Number(target.slice(cut + 1));
  if (host === os.hostname() && Number.isInteger(pid) && isPidAlive(pid)) {
    log(`Chrome profile 正被本机进程 ${pid} 使用，不动它的锁`);
    return;
  }
  for (const name of ["SingletonLock", "SingletonSocket", "SingletonCookie"]) {
    fs.rmSync(path.join(profileDir, name), { force: true });
  }
  log(`已清理 Chrome profile 残留的单例锁（来自 ${target || "未知进程"}）`);
}

async function main() {
  fs.mkdirSync(path.join(ROOT, "logs"), { recursive: true });
  // 浏览器按需启动：配了可用的 cookie 时整轮都用不到它
  let browser = null;
  let page = null;
  const getPage = async () => {
    if (page) return page;
    const chromePath = findChrome();
    log(`启动 Chrome（${HEADLESS ? "无头" : "有头"}）：${chromePath}`);
    const profileDir = path.join(ROOT, "logs", "chrome-profile");
    fs.mkdirSync(profileDir, { recursive: true });
    clearStaleProfileLock(profileDir);

    // Linux 上以 root 运行时 Chrome 强制要求 --no-sandbox（服务器部署常见 root）；
    // 容器里以普通用户运行但没有用户命名空间权限时，用 CHROME_NO_SANDBOX=1 关闭沙箱
    const isRoot = typeof process.getuid === "function" && process.getuid() === 0;
    const noSandbox = isRoot || process.env.CHROME_NO_SANDBOX === "1";
    browser = await puppeteer.launch({
      executablePath: chromePath,
      headless: HEADLESS ? "new" : false,
      userDataDir: profileDir,
      args: [
        "--window-size=1100,760",
        "--no-first-run",
        "--no-default-browser-check",
        "--disable-blink-features=AutomationControlled",
        ...(noSandbox ? ["--no-sandbox"] : []),
      ],
      defaultViewport: null,
      // 等浏览器起来：默认只给 30 秒，机器负载高时（比如同时在编 APK、CPU 被占满）会超时直接启动失败。
      // 放宽到 90 秒；真起不来照样报错，下一轮再试。
      timeout: 90000,
    });
    const page_ = (await browser.pages())[0] || (await browser.newPage());
    await page_.goto(SITE_URL, { waitUntil: "domcontentloaded", timeout: 30000 });
    page = page_;
    return page;
  };
  const closeBrowser = async () => {
    const b = browser;
    browser = null;
    page = null;
    if (b) await b.close().catch(() => undefined);
  };

  let running = false;
  const tick = async () => {
    if (running) return;
    running = true;
    try {
      const r = await syncOnce(getPage);
      if (r.reason) log(`本轮未同步：${r.reason}`);
      return !r.ok ? false : true;
    } catch (e) {
      log(`⚠️ 同步出错：${e instanceof Error ? e.message : String(e)}（下轮重试）`);
      return false;
    } finally {
      running = false;
    }
  };

  // 单轮模式（--once）：同步一轮后退出——给 cron/调度器用
  if (ONCE) {
    const ok = await tick();
    await closeBrowser();
    process.exit(ok ? 0 : 1);
  }

  log(`同步机器人启动：每 ${INTERVAL_MIN} 分钟同步一次（${SITE_COOKIE ? "优先 cookie 方式" : "浏览器方式"}；Ctrl+C 退出）`);
  await tick(); // 启动即同步一轮
  const timer = setInterval(() => void tick(), INTERVAL_MIN * 60_000);
  timer.unref?.();

  // 优雅退出（systemd stop / Ctrl+C / 容器停止）：关浏览器释放 profile 锁。
  // 注意容器里要让 node 直接接到停止信号（入口脚本不能套 xvfb-run 那样的壳，否则信号到不了这里）；
  // 真没接到的情形（强杀、崩溃）由启动时的 clearStaleProfileLock 兜底。
  const shutdown = async () => {
    if (browser) log("收到退出信号，关闭浏览器…");
    await closeBrowser();
    process.exit(0);
  };
  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);
}

main().catch((e) => {
  log("启动失败:", e.message);
  // 启动失败时 puppeteer 可能已经拉起了 Chrome：不等它的话它跟着容器一起被强杀，profile 会留下锁。
  // 这里直接退出即可——真正的兜底是下次启动时的 clearStaleProfileLock。
  process.exit(1);
});
