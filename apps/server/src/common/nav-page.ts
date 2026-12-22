import { createHash } from "crypto";
import path from "path";
import type { NextFunction, Request, Response } from "express";
import { cached } from "./cache";
import { getBizConfig, parseBackupDomains } from "./config-store";
import { getAppBaseUrl } from "./runtime-config";
import { config } from "../config/config";

/**
 * 域名导航页
 *
 * 部署时用 --nav-domain 指定一个导航域名（环境变量 NAV_DOMAIN）。用它的「首页」访问时不再返回业务单页，
 * 而是返回一张轻量的导航页：首用域名排第一，下面是备用域名、收藏域名，用户点哪个进哪个；
 * 不操作则等 nav_redirect_seconds 秒（默认 60）自动进首用域名，页面上有任何操作就取消自动跳转。
 *
 * 只拦导航域名的 GET/HEAD /——同一域名下的 /login、/api/* 等照常进业务，其余域名完全不受影响。
 * 首用域名上永远不出导航页（导航域名配成了首用域名 = 配置错了，按业务处理）。
 * 页面由服务端直接输出（样式、脚本内联，不依赖前端构建产物），数据库 / Redis 读不到时列表留空、照常出页面。
 *
 * 首次访问业务域名：浏览器还没有 7 天有效的 Cookie（dxg_nav_seen）时先 302 到导航页；
 * 从导航页点某个域名进来会带 dxgnav=1，服务端写 Cookie、清掉参数后放行。换浏览器 / 清缓存会再出现。
 * 导航页列出的域名会先经 /api/health 健康检查（结果缓存 30 秒），打不开的自动过滤掉。
 */

const SITE_NAME = "大西瓜直播";
/** 无操作自动跳转：默认秒数 / 上限（1 小时） */
const DEFAULT_REDIRECT_SECONDS = 60;
const MAX_REDIRECT_SECONDS = 3600;
/** 导航页数据的缓存时长：后台改完配置最多这么久后反映到页面上 */
const MODEL_TTL_MS = 10_000;
const MODEL_CACHE_KEY = "nav_page_model";
/** 首次访问业务域名先看导航页：Cookie 记 7 天，换浏览器 / 清缓存会重新出现 */
const NAV_SEEN_COOKIE = "dxg_nav_seen";
const NAV_SEEN_TTL_S = 7 * 24 * 3600;
/** 从导航页进入业务域名的标记参数：带了它写 Cookie 后跳回干净地址 */
const NAV_MARK_PARAM = "dxgnav";
/** 带要去的站内路径（保持短链/收藏的深层链接不丢） */
const NAV_NEXT_PARAM = "next";
/** 域名健康检查：结果缓存 30 秒，单次超时 2 秒（/api/health） */
const NAV_HEALTH_TTL_MS = 30_000;
const NAV_HEALTH_TIMEOUT_MS = 2_000;

/** 导航页展示用的一组地址 */
export interface NavModel {
  /** 首用域名（站点对外地址）；没配置时为空串 */
  primary: string;
  /** 备用域名：与后台「App 备用域名」是同一份数据 */
  backups: string[];
  /** 收藏域名：只在导航页展示 */
  favorites: string[];
  /** 无操作多少秒后自动跳转；0 = 不自动跳转 */
  redirectSeconds: number;
  /** 自动跳转的目标：首用域名；没配首用域名时退到第一个备用域名，都没有就不跳 */
  redirectTarget: string;
}

/** 主机名统一写法：小写、不带端口、IPv6 字面量不带方括号 */
function normalizeHost(host: string): string {
  return host.trim().replace(/:\d+$/, "").replace(/^\[|\]$/g, "").toLowerCase();
}

/**
 * 解析导航域名（NAV_DOMAIN）：逗号 / 中文逗号 / 空格分隔，可带协议 / 端口 / 路径。
 * 匹配只看主机名——同一个域名换个端口访问（如 https://nav.example.com:8443）也算导航域名。
 */
export function parseNavHosts(raw: string | undefined | null): string[] {
  const out: string[] = [];
  for (const piece of String(raw ?? "").split(/[,，\s]+/)) {
    const s = piece.trim();
    if (!s) continue;
    try {
      const host = normalizeHost(new URL(/^https?:\/\//i.test(s) ? s : `https://${s}`).host);
      if (host && !out.includes(host)) out.push(host);
    } catch {
      /* 非法条目跳过 */
    }
  }
  return out;
}

/** 请求的主机名：只认 Host 头（与站点其余部分取地址的方式一致，不读 X-Forwarded-Host） */
function requestHost(req: Request): string {
  return normalizeHost(String(req.headers.host ?? ""));
}

/** 请求的完整路径 + 查询串（没有 originalUrl 的测试桩退回 path） */
function requestUrl(req: Request): string {
  return String(req.originalUrl ?? req.url ?? req.path ?? "/");
}

/** 是不是「导航域名的首页」：只有这种请求才返回导航页 */
export function isNavHomeRequest(req: Request, navHosts: string[]): boolean {
  if (navHosts.length === 0) return false;
  if (req.method !== "GET" && req.method !== "HEAD") return false;
  return req.path === "/" && navHosts.includes(requestHost(req));
}

/** 把地址规范成「协议 + 主机 + 端口」（主机小写）；不是合法的 http(s) 地址返回空串 */
export function originOf(raw: string | undefined | null): string {
  const s = String(raw ?? "").trim();
  if (!s) return "";
  try {
    const u = new URL(/^https?:\/\//i.test(s) ? s : `https://${s}`);
    if (u.protocol !== "http:" && u.protocol !== "https:") return "";
    return u.hostname ? `${u.protocol}//${u.host.toLowerCase()}` : "";
  } catch {
    return "";
  }
}

/** 自动跳转秒数：留空 / 非数字按默认 60；负数按 0（不自动跳转）；超过上限按上限 */
export function parseRedirectSeconds(raw: string | undefined | null): number {
  const s = String(raw ?? "").trim();
  if (s === "") return DEFAULT_REDIRECT_SECONDS;
  const n = Number(s);
  if (!Number.isFinite(n)) return DEFAULT_REDIRECT_SECONDS;
  return Math.min(MAX_REDIRECT_SECONDS, Math.max(0, Math.round(n)));
}

/** 地址对应的主机名（统一写法，与 parseNavHosts / 请求的主机名可比对） */
function hostOf(url: string): string {
  try {
    return normalizeHost(new URL(url).host);
  } catch {
    return "";
  }
}

/** 探测一个域名是否可用：请求它的 /api/health，2xx 且响应是健康 JSON 才算可用；结果缓存 30 秒 */
async function domainHealthy(origin: string): Promise<boolean> {
  return cached(`nav_health:${origin}`, NAV_HEALTH_TTL_MS, async () => {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), NAV_HEALTH_TIMEOUT_MS);
    try {
      const res = await fetch(`${origin}/api/health`, {
        method: "GET",
        redirect: "follow",
        signal: ctrl.signal,
        headers: { accept: "application/json" },
      });
      if (!res.ok) return false;
      const data = (await res.json().catch(() => null)) as
        | { code?: unknown; status?: unknown; data?: { status?: unknown } }
        | null;
      if (!data || typeof data !== "object") return false;
      if (data.code !== undefined) return data.code === 0 || data.code === "0";
      return data.status === "ok" || data.data?.status === "ok";
    } catch {
      return false;
    } finally {
      clearTimeout(timer);
    }
  });
}

/** 并行探测一组地址，返回仍然可用的（保持原顺序） */
async function filterHealthy(urls: string[]): Promise<string[]> {
  if (urls.length === 0) return [];
  const results = await Promise.all(urls.map((u) => domainHealthy(u).catch(() => false)));
  return urls.filter((_, i) => results[i]);
}

/** 汇总导航页要展示的地址：首用 = 站点对外地址，备用 / 收藏 = 后台配置；导航域名与重复项剔除，再按健康检查过滤 */
export async function buildNavModel(): Promise<NavModel> {
  const navHosts = parseNavHosts(config.navDomain);
  // 导航域名自己不能出现在列表里：从它进导航页，再跳回它就死循环了
  const isNav = (url: string) => navHosts.includes(hostOf(url));

  // 读库失败（数据库瞬断等）不影响出页面：列表留空，首用域名退回环境变量里的站点地址
  const cfg = await getBizConfig().catch<Record<string, string>>(() => ({}));
  const primaryRaw = originOf(await getAppBaseUrl().catch(() => config.appBaseUrl));

  const backupsRaw = parseBackupDomains(cfg.backup_domains).filter((u) => u !== primaryRaw && !isNav(u));
  const seen = new Set(backupsRaw);
  const favoritesRaw: string[] = [];
  for (const u of parseBackupDomains(cfg.favorite_domains)) {
    // 与首用 / 备用重复的只留一处（备用列表里已经有了）
    if (u === primaryRaw || isNav(u) || seen.has(u)) continue;
    seen.add(u);
    favoritesRaw.push(u);
  }

  // 健康检查：打不开的域名不展示（首用 / 备用 / 收藏都过一遍）
  const healthy = new Set(await filterHealthy([primaryRaw, ...backupsRaw, ...favoritesRaw].filter(Boolean)));
  const primary = primaryRaw && healthy.has(primaryRaw) ? primaryRaw : "";
  const backups = backupsRaw.filter((u) => healthy.has(u));
  const favorites = favoritesRaw.filter((u) => healthy.has(u));
  // 自动跳转目标：健康的第一个可用地址（首用 → 备用 → 收藏）；一个都没有就不跳
  const redirectTarget = primary || backups[0] || favorites[0] || "";
  return {
    primary,
    backups,
    favorites,
    redirectSeconds: redirectTarget ? parseRedirectSeconds(cfg.nav_redirect_seconds) : 0,
    redirectTarget,
  };
}

// ── 页面（纯静态，动态内容全部经 escapeHtml 转义后拼入）────────────────────────

/** 顶部小图标与网页图标（一瓣西瓜）：SVG 内联 / data URI，不依赖系统的 emoji 字体 */
const NAV_LOGO_SVG =
  '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64"><path d="M4 36a28 28 0 0 0 56 0z" fill="#2f9e44"/><path d="M9 36a23 23 0 0 0 46 0z" fill="#f1f3f5"/><path d="M13 36a19 19 0 0 0 38 0z" fill="#e5484d"/><ellipse cx="24" cy="44" rx="2" ry="3" fill="#1c1f2b" transform="rotate(-25 24 44)"/><ellipse cx="32" cy="49" rx="2" ry="3" fill="#1c1f2b"/><ellipse cx="40" cy="44" rx="2" ry="3" fill="#1c1f2b" transform="rotate(25 40 44)"/></svg>';

const NAV_STYLE = `
:root{color-scheme:light dark;--bg:#f5f6fa;--card:#fff;--text:#1c1f2b;--muted:#6b7280;--line:#e5e7eb;--brand:#e5484d;--brand-ink:#fff}
@media (prefers-color-scheme:dark){:root{--bg:#0f1117;--card:#181b24;--text:#e7e9ee;--muted:#9aa1b1;--line:#272b37}}
*{box-sizing:border-box}
html,body{margin:0}
body{background:var(--bg);color:var(--text);font:16px/1.5 -apple-system,BlinkMacSystemFont,"Segoe UI","PingFang SC","Microsoft YaHei",sans-serif;-webkit-text-size-adjust:100%}
.page{max-width:520px;margin:0 auto;padding:40px 20px 32px}
.head{text-align:center;margin-bottom:20px}
.logo{line-height:0}
.logo svg{width:56px;height:56px}
.head h1{margin:10px 0 2px;font-size:22px}
.head .sub{margin:0;color:var(--muted);font-size:14px}
.tip{margin:0 0 16px;padding:10px 14px;border-radius:10px;background:var(--card);border:1px solid var(--line);font-size:14px;color:var(--muted);word-break:break-all}
.tip b{color:var(--text)}
section{margin:0 0 18px}
.label,h2{margin:0 0 8px;font-size:14px;font-weight:600;color:var(--muted)}
h2 .hint{margin-left:8px;font-weight:400;font-size:12px}
a{color:inherit;text-decoration:none}
.big{display:block;padding:18px 16px;border-radius:14px;background:var(--brand);color:var(--brand-ink);box-shadow:0 8px 24px rgba(229,72,77,.28)}
.big .host{display:block;font-size:20px;font-weight:700;word-break:break-all}
.big .url{display:block;margin-top:4px;font-size:13px;opacity:.85;word-break:break-all}
.auto{display:flex;align-items:center;justify-content:space-between;gap:12px;margin:12px 0 22px;font-size:14px;color:var(--muted)}
.auto.stopped .auto-label{color:var(--text)}
.enter{margin:12px 0 22px;text-align:right}
.go{flex:none;padding:8px 14px;border-radius:999px;border:1px solid var(--brand);color:var(--brand);font-weight:600}
.list{margin:0;padding:0;list-style:none;border:1px solid var(--line);border-radius:14px;background:var(--card);overflow:hidden}
.list li+li{border-top:1px solid var(--line)}
.item{display:flex;align-items:center;gap:10px;padding:14px 16px}
.item .host{font-weight:600;word-break:break-all}
.item .url{flex:1;min-width:0;font-size:12px;color:var(--muted);overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.item .arrow{color:var(--muted);font-size:20px}
.item:hover,.item:focus-visible{background:rgba(229,72,77,.08)}
.foot{margin-top:28px;font-size:12px;color:var(--muted);text-align:center}
`;

const NAV_SCRIPT = `
(function () {
  var auto = document.getElementById("auto");
  if (!auto) return;
  // 不让浏览器恢复上次的滚动位置：恢复动作会触发 scroll 事件，被当成用户操作而取消倒计时
  if ("scrollRestoration" in history) history.scrollRestoration = "manual";
  var label = document.getElementById("auto-label");
  var href = auto.getAttribute("data-href");
  var left = parseInt(auto.getAttribute("data-seconds"), 10) || 0;
  if (!left) return; // 不自动跳转（秒数配成 0）：只留「立即进入」
  var timer = null;
  var stopped = false;
  function stop() {
    if (stopped) return;
    stopped = true;
    clearTimeout(timer);
    auto.className += " stopped";
    label.textContent = "已取消自动跳转，点上面的地址进入";
  }
  function tick() {
    if (left <= 0) {
      location.href = href;
      return;
    }
    label.textContent = left + " 秒后自动进入…";
    left -= 1;
    timer = setTimeout(tick, 1000);
  }
  // 页面上有任何操作（点击 / 触摸滑动 / 滚动 / 按键）都不再自动跳转，由用户自己选
  ["pointerdown", "keydown", "wheel", "touchmove", "scroll"].forEach(function (name) {
    window.addEventListener(name, stop, { passive: true, capture: true });
  });
  tick();
})();
`;

function sha256(text: string): string {
  return createHash("sha256").update(text).digest("base64");
}

/** 导航页不加载任何外部资源：内联脚本 / 样式按内容哈希放行，其余一律禁止 */
function navCsp(): string {
  return [
    "default-src 'none'",
    `script-src 'sha256-${sha256(NAV_SCRIPT)}'`,
    `style-src 'sha256-${sha256(NAV_STYLE)}'`,
    "img-src data:",
    "base-uri 'none'",
    "form-action 'none'",
    "frame-ancestors 'none'",
  ].join("; ");
}

function escapeHtml(s: string): string {
  return s
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

/** 展示用的主机名（含端口）：https://live.example.com:8443 → live.example.com:8443 */
function hostLabel(url: string): string {
  try {
    return new URL(url).host;
  } catch {
    return url;
  }
}

/** 站内路径（只接受 / 开头的相对路径，拒绝 //host 和协议地址；控制字符直接丢） */
function normalizeNextPath(raw: string | null | undefined): string {
  const s = String(raw ?? "").trim();
  if (!s.startsWith("/") || s.startsWith("//")) return "";
  if (/[\u0000-\u001f]/.test(s)) return "";
  return s;
}

/**
 * 导航页上每个域名入口的链接：带上 dxgnav=1（点进来写 7 天 Cookie）并保留 next 站内路径。
 * 例：https://vip.dxg1.lol + /room/abc?x=1 → https://vip.dxg1.lol/room/abc?x=1&dxgnav=1
 */
export function navEntryUrl(origin: string, nextPath = ""): string {
  try {
    const u = new URL(origin);
    const next = normalizeNextPath(nextPath);
    if (next) {
      const n = new URL(next, "http://local.invalid");
      u.pathname = n.pathname;
      u.search = n.search;
      u.hash = n.hash;
    }
    u.searchParams.set(NAV_MARK_PARAM, "1");
    return u.toString();
  } catch {
    return origin;
  }
}

function listItem(url: string, nextPath: string): string {
  const href = escapeHtml(navEntryUrl(url, nextPath));
  return `<li><a class="item" href="${href}"><span class="host">${escapeHtml(hostLabel(url))}</span><span class="url">${escapeHtml(url)}</span><span class="arrow" aria-hidden="true">›</span></a></li>`;
}

function section(title: string, hint: string, urls: string[], nextPath: string): string {
  if (urls.length === 0) return "";
  return `<section>
  <h2>${escapeHtml(title)}${hint ? `<span class="hint">${escapeHtml(hint)}</span>` : ""}</h2>
  <ul class="list">${urls.map((u) => listItem(u, nextPath)).join("")}</ul>
</section>`;
}

/** 渲染导航页 HTML；navHost 是用户当前访问所用的导航域名（提示收藏用）；nextPath 是首次跳转前的站内路径 */
export function renderNavPage(model: NavModel, navHost: string, nextPath = ""): string {
  const primaryHref = escapeHtml(navEntryUrl(model.primary, nextPath));
  const targetHref = escapeHtml(navEntryUrl(model.redirectTarget, nextPath));
  const primaryBlock = model.primary
    ? `<section>
  <div class="label">首用域名</div>
  <a class="big" href="${primaryHref}"><span class="host">${escapeHtml(hostLabel(model.primary))}</span><span class="url">${escapeHtml(model.primary)}</span></a>
</section>`
    : "";
  // 「立即进入」始终有；只有配了倒计时（秒数 > 0 且有跳转目标）才带自动跳转
  const enterBlock = !model.redirectTarget
    ? ""
    : model.redirectSeconds > 0
      ? `<div class="auto" id="auto" data-href="${targetHref}" data-seconds="${model.redirectSeconds}">
  <span class="auto-label" id="auto-label">${model.redirectSeconds} 秒后自动进入…</span>
  <a class="go" href="${targetHref}">立即进入</a>
</div>`
      : `<div class="enter">
  <a class="go" href="${targetHref}">立即进入</a>
</div>`;
  return `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex, nofollow">
<meta name="referrer" content="no-referrer">
<title>${SITE_NAME} · 域名导航</title>
<link rel="icon" type="image/svg+xml" href="data:image/svg+xml,${encodeURIComponent(NAV_LOGO_SVG)}">
<style>${NAV_STYLE}</style>
</head>
<body>
<main class="page">
  <header class="head">
    <div class="logo" aria-hidden="true">${NAV_LOGO_SVG}</div>
    <h1>${SITE_NAME}</h1>
    <p class="sub">域名导航</p>
  </header>
  <p class="tip">请收藏本页地址 <b>${escapeHtml(navHost)}</b>：首用域名打不开时，从这里选一个地址进入。</p>
${primaryBlock}
${enterBlock}
${section("备用域名", "首用域名打不开时依次尝试", model.backups, nextPath)}
${section("收藏域名", "更多可用地址", model.favorites, nextPath)}
  <footer class="foot">本页只做域名导航；各地址能否打开取决于你所在的网络环境。</footer>
</main>
<script>${NAV_SCRIPT}</script>
</body>
</html>
`;
}

/**
 * 全局中间件：导航域名的首页请求返回导航页，其余请求原样放行。
 * 挂在维护模式门禁之后（维护中仍以维护页为准）、静态资源之前。
 */
export function navPageGuard(): (req: Request, res: Response, next: NextFunction) => void {
  // 导航域名在进程运行期间不变，解析一次即可
  const navHosts = parseNavHosts(config.navDomain);
  return (req: Request, res: Response, next: NextFunction): void => {
    if (!isNavHomeRequest(req, navHosts)) {
      next();
      return;
    }
    void (async () => {
      try {
        const model = await cached(MODEL_CACHE_KEY, MODEL_TTL_MS, buildNavModel);
        // 首用域名上永远不出导航页：导航域名被配成了首用域名（配置错了）时按业务处理，
        // 否则页面上的「首用域名」入口会指回自己，用户点了又回到这一页
        if (model.primary && requestHost(req) === hostOf(model.primary)) {
          next();
          return;
        }
        const nextPath = normalizeNextPath(new URL(requestUrl(req), "http://local.invalid").searchParams.get(NAV_NEXT_PARAM));
        const html = renderNavPage(model, requestHost(req), nextPath);
        res.type("html");
        // 后台改完配置要立刻反映到页面上，任何一层都不要缓存
        res.setHeader("Cache-Control", "no-store");
        res.setHeader("Content-Security-Policy", navCsp());
        res.setHeader("X-Robots-Tag", "noindex, nofollow");
        res.status(200).end(req.method === "HEAD" ? undefined : html);
      } catch (e) {
        // 导航页自身出问题不拦着用户进站：放行到业务页面
        // eslint-disable-next-line no-console
        console.error("[nav-page]", e instanceof Error ? e.message : e);
        next();
      }
    })();
  };
}

/* ---------------- 首次访问业务域名：先到导航页（Cookie 记 7 天） ---------------- */

/** 浏览器页面导航请求（要求 HTML 的 GET/HEAD；接口 / 静态资源 / 下载 / curl 探测不拦） */
function wantsHtml(req: Request): boolean {
  if (req.method !== "GET" && req.method !== "HEAD") return false;
  const accept = String(req.headers.accept ?? "");
  return accept.includes("text/html");
}

/** 不进「首次先看导航页」的路径前缀（接口 / 管理后台 / 静态资源 / 下载 / 流 / 探测） */
function isNonLandingPath(p: string): boolean {
  return (
    p.startsWith("/api") ||
    p === "/admin" ||
    p.startsWith("/admin/") ||
    p.startsWith("/hls") ||
    p.startsWith("/socket.io") ||
    p.startsWith("/downloads") ||
    p.startsWith("/uploads") ||
    p.startsWith("/assets") ||
    p.startsWith("/.well-known") ||
    p.startsWith("/favicon")
  );
}

/** 是不是需要「首次先到导航页」的请求：业务域名上的浏览器页面（导航域名本身除外） */
export function isFirstVisitLandingRequest(req: Request, navHosts: string[]): boolean {
  if (navHosts.length === 0) return false;
  if (!wantsHtml(req)) return false;
  const host = requestHost(req);
  if (!host || navHosts.includes(host)) return false;
  const p = req.path || "/";
  if (isNonLandingPath(p)) return false;
  if (path.extname(p) !== "") return false;
  return true;
}

function cookieValue(req: Request, name: string): string {
  for (const part of String(req.headers.cookie ?? "").split(";")) {
    const i = part.indexOf("=");
    if (i < 0) continue;
    if (part.slice(0, i).trim() === name) return part.slice(i + 1).trim();
  }
  return "";
}

function navSeenCookieHeader(req: Request): string {
  let secure = "";
  try {
    const base = new URL(config.appBaseUrl);
    if (base.protocol === "https:" || (req as Request & { secure?: boolean }).secure) secure = "; Secure";
  } catch {
    /* 配置异常时不加 Secure */
  }
  return `${NAV_SEEN_COOKIE}=1; Max-Age=${NAV_SEEN_TTL_S}; Path=/; HttpOnly; SameSite=Lax${secure}`;
}

/** 导航页首页地址：协议 / 端口沿用站点对外地址，主机换成导航域名 */
function navHomeUrl(): string {
  const navHosts = parseNavHosts(config.navDomain);
  if (navHosts.length === 0) return "";
  try {
    const base = new URL(config.appBaseUrl);
    const port = base.port ? `:${base.port}` : "";
    return `${base.protocol}//${navHosts[0]}${port}/`;
  } catch {
    return "";
  }
}

function stripQueryParam(rawUrl: string, name: string): string {
  try {
    const u = new URL(rawUrl, "http://local.invalid");
    u.searchParams.delete(name);
    return `${u.pathname || "/"}${u.search}`;
  } catch {
    return "/";
  }
}

/**
 * 首次访问业务域名先到导航页的中间件：
 *   - 浏览器 GET/HEAD HTML 请求，业务域名、无 dxg_nav_seen=1 Cookie → 302 到导航页（可带 next=原站内路径）；
 *   - 从导航页点进来带 dxgnav=1 → 写 7 天 Cookie（HttpOnly / SameSite=Lax / HTTPS 时 Secure），
 *     302 回不带该参数的干净地址，再按正常页面放行；
 *   - 已有 Cookie、导航域名自身、接口 / 静态资源 / 下载 / 管理后台一律放行。
 * 挂在 navPageGuard 之后、静态资源中间件之前。
 */
export function firstVisitNavGuard(): (req: Request, res: Response, next: NextFunction) => void {
  const navHosts = parseNavHosts(config.navDomain);
  return (req: Request, res: Response, next: NextFunction): void => {
    if (!isFirstVisitLandingRequest(req, navHosts)) {
      next();
      return;
    }
    const rawUrl = requestUrl(req);
    let marker: string | null = null;
    try {
      marker = new URL(rawUrl, "http://local.invalid").searchParams.get(NAV_MARK_PARAM);
    } catch {
      marker = null;
    }
    if (marker === "1") {
      res.setHeader("Set-Cookie", navSeenCookieHeader(req));
      res.setHeader("Cache-Control", "no-store");
      res.redirect(302, stripQueryParam(rawUrl, NAV_MARK_PARAM));
      return;
    }
    if (cookieValue(req, NAV_SEEN_COOKIE) === "1") {
      next();
      return;
    }
    const navUrl = navHomeUrl();
    if (!navUrl) {
      next();
      return;
    }
    const nextPath = rawUrl && rawUrl !== "/" ? rawUrl : "";
    const target = nextPath ? `${navUrl}?${NAV_NEXT_PARAM}=${encodeURIComponent(nextPath)}` : navUrl;
    res.setHeader("Cache-Control", "no-store");
    res.redirect(302, target);
  };
}
