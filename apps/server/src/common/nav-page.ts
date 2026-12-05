import { createHash } from "crypto";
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
 */

const SITE_NAME = "大西瓜直播";
/** 无操作自动跳转：默认秒数 / 上限（1 小时） */
const DEFAULT_REDIRECT_SECONDS = 60;
const MAX_REDIRECT_SECONDS = 3600;
/** 导航页数据的缓存时长：后台改完配置最多这么久后反映到页面上 */
const MODEL_TTL_MS = 10_000;
const MODEL_CACHE_KEY = "nav_page_model";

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

/** 汇总导航页要展示的地址：首用 = 站点对外地址，备用 / 收藏 = 后台配置；导航域名与重复项剔除 */
export async function buildNavModel(): Promise<NavModel> {
  const navHosts = parseNavHosts(config.navDomain);
  // 导航域名自己不能出现在列表里：从它进导航页，再跳回它就死循环了
  const isNav = (url: string) => navHosts.includes(hostOf(url));

  // 读库失败（数据库瞬断等）不影响出页面：列表留空，首用域名退回环境变量里的站点地址
  const cfg = await getBizConfig().catch<Record<string, string>>(() => ({}));
  const primary = originOf(await getAppBaseUrl().catch(() => config.appBaseUrl));

  const backups = parseBackupDomains(cfg.backup_domains).filter((u) => u !== primary && !isNav(u));
  const seen = new Set(backups);
  const favorites: string[] = [];
  for (const u of parseBackupDomains(cfg.favorite_domains)) {
    // 与首用 / 备用重复的只留一处（备用列表里已经有了）
    if (u === primary || isNav(u) || seen.has(u)) continue;
    seen.add(u);
    favorites.push(u);
  }
  // 首用域名上不出导航页（见 navPageGuard），所以它总是有效的跳转目标；没配首用域名时退到第一个备用
  const redirectTarget = primary || backups[0] || "";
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

function listItem(url: string): string {
  const href = escapeHtml(url);
  return `<li><a class="item" href="${href}"><span class="host">${escapeHtml(hostLabel(url))}</span><span class="url">${escapeHtml(url)}</span><span class="arrow" aria-hidden="true">›</span></a></li>`;
}

function section(title: string, hint: string, urls: string[]): string {
  if (urls.length === 0) return "";
  return `<section>
  <h2>${escapeHtml(title)}${hint ? `<span class="hint">${escapeHtml(hint)}</span>` : ""}</h2>
  <ul class="list">${urls.map(listItem).join("")}</ul>
</section>`;
}

/** 渲染导航页 HTML；navHost 是用户当前访问所用的导航域名（提示收藏用） */
export function renderNavPage(model: NavModel, navHost: string): string {
  const primaryBlock = model.primary
    ? `<section>
  <div class="label">首用域名</div>
  <a class="big" href="${escapeHtml(model.primary)}"><span class="host">${escapeHtml(hostLabel(model.primary))}</span><span class="url">${escapeHtml(model.primary)}</span></a>
</section>`
    : "";
  // 「立即进入」始终有；只有配了倒计时（秒数 > 0 且有跳转目标）才带自动跳转
  const enterBlock = !model.redirectTarget
    ? ""
    : model.redirectSeconds > 0
      ? `<div class="auto" id="auto" data-href="${escapeHtml(model.redirectTarget)}" data-seconds="${model.redirectSeconds}">
  <span class="auto-label" id="auto-label">${model.redirectSeconds} 秒后自动进入…</span>
  <a class="go" href="${escapeHtml(model.redirectTarget)}">立即进入</a>
</div>`
      : `<div class="enter">
  <a class="go" href="${escapeHtml(model.redirectTarget)}">立即进入</a>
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
${section("备用域名", "首用域名打不开时依次尝试", model.backups)}
${section("收藏域名", "更多可用地址", model.favorites)}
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
        const html = renderNavPage(model, requestHost(req));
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
