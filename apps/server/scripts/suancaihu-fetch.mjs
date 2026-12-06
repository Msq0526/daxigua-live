/**
 * 聚合站清单抓取（cookie 方式）：带着「人登录后拿到的 cookie」直接调站点接口，服务器上不用起浏览器。
 *
 * 聚合站登录页有人机验证，验证本来就是给人做的；这个文件只负责「已经登录之后」的事：
 *   /api/platforms 列出平台 → 逐平台分页拉主播 → 按流地址去重（多个「平台」是同一批流的马甲）。
 * 口径和 suancaihu-sync.mjs 里在浏览器内抓取的那段一致，两种方式得到的清单可以互换。
 *
 * 这里不做任何伪装：请求只带 cookie、accept 和 referer（站点自己的页面发请求时带的头），
 * 不复制浏览器的 User-Agent。其中 referer 是必须的——实测站点接口没有它一律 403。
 * 站点不认这个 cookie（没登录、过期）就如实报出来，由调用方提示重新登录。
 */

import { EnvHttpProxyAgent } from "undici";

/** 与浏览器内抓取保持一致 */
const PAGE_SIZE = 30;
const MAX_PAGES = 50;
const CONCURRENCY = 3;
/** 允许拉不到数据的平台占比：站点的「平台」大多是同一批流的马甲，少数几个拉不到不影响清单完整 */
const TOLERATED_FAIL_RATIO = 0.1;

const HINT_RELOGIN = "请在自己电脑的浏览器里重新登录聚合站，把新的 cookie 更新到 .env 的 SUANCAIHU_COOKIE，再重启同步机器人。这一轮改用浏览器方式…";
const HINT_NETWORK = "和 cookie 无关：先确认这台机器能访问聚合站（需要的话在 .env 配 HTTPS_PROXY 换一个出口）。这一轮改用浏览器方式…";

/** 名称里的逗号 / 换行 / # 会破坏后面 TXT 导入的格式，换成空格并截到 60 字 */
export function normalizeChannelName(raw) {
  return String(raw ?? "").replace(/[,\r\n#]/g, " ").trim().slice(0, 60) || "未命名";
}

/**
 * 出站代理：环境里配了 HTTPS_PROXY / HTTP_PROXY（NO_PROXY 照常生效）时返回一个走代理的调度器。
 * 浏览器方式里 Chromium 自己会读这几个变量；cookie 方式没有浏览器，要在这里跟上。
 * 用完要 close()（释放连接）。
 * @returns {import("undici").Dispatcher | undefined}
 */
export function proxyDispatcherFromEnv(env = process.env) {
  const configured = Object.keys(env).some((k) => /^(https?_proxy)$/i.test(k) && String(env[k] || "").trim());
  return configured ? new EnvHttpProxyAgent() : undefined;
}

/**
 * 带 cookie 拉一条接口。永不抛错：网络失败 / 超时 / 返回的不是 JSON 都归到结果里。
 * mitigated 是响应头 cf-mitigated 的值（challenge 等）：请求被站点前面的 Cloudflare 验证页拦下时有它。
 * @returns {{status:number, json:any|null, isJson:boolean, mitigated:string|null}}
 */
async function getJson(fetchImpl, url, headers, timeoutMs, dispatcher) {
  try {
    const res = await fetchImpl(url, {
      headers,
      signal: AbortSignal.timeout(timeoutMs),
      ...(dispatcher ? { dispatcher } : {}),
    });
    const text = await res.text();
    let json = null;
    let isJson = false;
    try {
      json = JSON.parse(text);
      isJson = true;
    } catch {
      /* 空响应 / HTML：按「接口没给数据」处理 */
    }
    return { status: res.status, json, isJson, mitigated: res.headers?.get?.("cf-mitigated") ?? null };
  } catch {
    return { status: 0, json: null, isJson: false, mitigated: null };
  }
}

/** 接口没给出数据时，归一下原因 */
function rejected(res, where) {
  const j = res.isJson && res.json && typeof res.json === "object" ? res.json : null;
  // 站点不认登录态：没带 cookie 时回 403 + {success:false,error:"Forbidden"}，cookie 不对时回 401
  if (j && (j.error === "Forbidden" || res.status === 401 || res.status === 403)) {
    return { ok: false, reason: "forbidden", status: res.status, where };
  }
  if (j) return { ok: false, reason: "unexpected", status: res.status, where };
  if (res.status === 0) return { ok: false, reason: "network", status: 0, where };
  // 被站点前面的 Cloudflare 验证页拦下（机房 IP 常见）：返回的是一页 HTML，不是接口数据
  if (res.mitigated) return { ok: false, reason: "mitigated", status: res.status, where };
  // 状态正常但不是接口数据：多半被跳到了登录页 / 人机验证页
  if (res.status >= 200 && res.status < 300) return { ok: false, reason: "not-json", status: res.status, where };
  return { ok: false, reason: "http", status: res.status, where };
}

/**
 * 站点自己回的「这个平台的上游出了问题」（实测是 HTTP 500 + {success:false,error:"HTTP 520"}）。
 * 这和 cookie 无关：浏览器方式里同样当成「这个平台没人播」，不算抓取失败。
 */
function isSiteError(res) {
  const j = res.json;
  return res.isJson && !!j && typeof j === "object" && j.success === false && typeof j.error === "string" && j.error !== "Forbidden";
}

/** 抓取主体：平台列表已经拿到，逐平台分页拉主播并去重 */
async function grabPlatforms({ base, headers, platforms, fetchImpl, timeoutMs, dispatcher }) {
  // 每个平台的条目先各放各的桶，最后按平台顺序合并：并发拉取时谁先返回不确定，
  // 直接往一个数组里 push 的话，去重时「同一条流用哪个马甲的名字」每轮都可能不一样
  const buckets = platforms.map(() => []);
  let failed = 0;
  let unavailable = 0;
  let firstReject = null;
  let idx = 0;
  const worker = async () => {
    while (idx < platforms.length) {
      const i = idx;
      idx += 1;
      const p = platforms[i];
      const code = p?.code;
      if (!code) {
        failed += 1;
        continue;
      }
      let gotAny = false;
      let siteError = false;
      for (let page = 1; ; page += 1) {
        const url = `${base}/api/streamers/${encodeURIComponent(code)}?page=${page}&pageSize=${PAGE_SIZE}`;
        const r = await getJson(fetchImpl, url, headers, timeoutMs, dispatcher);
        const arr = Array.isArray(r.json?.data) ? r.json.data : null;
        if (!arr) {
          siteError = isSiteError(r);
          if (!gotAny && !siteError) firstReject ??= r;
          break;
        }
        gotAny = true;
        for (const s of arr) {
          if (s?.address) buckets[i].push({ name: `${p.name}-${s.title}`, url: s.address, platform: p.name });
        }
        if (!r.json.pagination?.hasNext || page >= MAX_PAGES) break;
      }
      // 一个平台的数据都没拿到：站点自己说上游挂了的单算，其余（不认 cookie、被拦、连不上）才算抓取失败
      if (!gotAny) {
        if (siteError) unavailable += 1;
        else failed += 1;
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(CONCURRENCY, platforms.length) }, worker));

  // 失败的平台太多不算成功：残缺的清单会把还在播的频道当成下播，宁可这一轮不同步。
  // 只有一个平台时不放过任何失败（全失败多半是 cookie 从一开始就不行；中途失效 / 被限流是一部分失败）
  const tolerated = platforms.length > 1 ? Math.max(1, Math.floor(platforms.length * TOLERATED_FAIL_RATIO)) : 0;
  if (failed > tolerated) {
    const cause = rejected(firstReject ?? { status: 0, json: null, isJson: false, mitigated: null }, "streamers");
    return { ok: false, reason: "partial", status: cause.status, where: "streamers", cause: cause.reason, platforms: platforms.length, failed };
  }

  // URL 去重（站点多个「平台」是同一批流的马甲）
  const seen = new Set();
  const channels = [];
  for (const bucket of buckets) {
    for (const c of bucket) {
      if (seen.has(c.url)) continue;
      seen.add(c.url);
      channels.push({ name: normalizeChannelName(c.name), url: c.url, platform: c.platform });
    }
  }
  return { ok: true, channels, platforms: platforms.length, failedPlatforms: failed, unavailablePlatforms: unavailable };
}

/**
 * 抓取全部在播主播。
 * @param {{siteUrl:string, cookie:string, fetchImpl?:typeof fetch, timeoutMs?:number,
 *          dispatcher?:import("undici").Dispatcher|null}} p
 *   dispatcher：undefined = 环境里配了 HTTPS_PROXY / HTTP_PROXY 就走代理；null = 明确不用代理
 * @returns {Promise<
 *   | {ok:true, channels:{name:string,url:string,platform:string}[], platforms:number, failedPlatforms:number, unavailablePlatforms:number}
 *   | {ok:false, reason:"no-cookie"|"forbidden"|"unexpected"|"http"|"not-json"|"mitigated"|"network"|"partial", status:number, where?:string,
 *      platforms?:number, failed?:number, cause?:string}
 * >}
 *   failedPlatforms   一个数据都没拿到（不认 cookie / 被拦 / 连不上）的平台数；在容忍范围内，清单照常可用
 *   unavailablePlatforms  站点自己报「上游挂了」的平台数，不算抓取失败
 *   partial = 主播列表接口失败的平台太多（cause 是头一个失败的原因）
 */
export async function fetchChannelsWithCookie({ siteUrl, cookie, fetchImpl = fetch, timeoutMs = 20_000, dispatcher }) {
  const base = String(siteUrl || "https://live.suancaihu.eu.org/").replace(/\/+$/, "");
  const cookieValue = String(cookie ?? "").trim();
  if (!cookieValue) return { ok: false, reason: "no-cookie", status: 0 };

  // 没人指定调度器时按环境变量决定走不走代理；自己建的在结束时关掉
  const ownDispatcher = dispatcher === undefined;
  if (ownDispatcher) dispatcher = proxyDispatcherFromEnv();

  try {
    // referer 是站点自己的页面地址：接口只认站内页面发来的请求，缺了它一律 403（2026-12 对真实站点实测）
    const headers = { cookie: cookieValue, accept: "application/json", referer: `${base}/` };
    const platformsRes = await getJson(fetchImpl, `${base}/api/platforms`, headers, timeoutMs, dispatcher);
    const platforms = Array.isArray(platformsRes.json?.data) ? platformsRes.json.data : null;
    if (!platforms) return rejected(platformsRes, "platforms");
    return await grabPlatforms({ base, headers, platforms, fetchImpl, timeoutMs, dispatcher });
  } finally {
    if (ownDispatcher) await dispatcher?.close().catch(() => undefined);
  }
}

/** 单个接口没给出数据的原因（短句） */
function whyRejected(reason, status) {
  if (reason === "http") return `返回 HTTP ${status}（403 / 429 多半是站点拦截或限流）`;
  if (reason === "forbidden") return `不认这个 cookie（HTTP ${status}）：没登录、cookie 复制错了或者已过期`;
  if (reason === "not-json") return `返回的不是接口数据（HTTP ${status}，多半被跳到了登录页或人机验证页）`;
  if (reason === "mitigated") return `被站点前面的 Cloudflare 验证页拦住了（HTTP ${status}）`;
  if (reason === "unexpected") return `返回的数据看不懂（HTTP ${status}）`;
  if (reason === "network") return "连不上或超时";
  return `出了未知问题（${reason ?? "未知原因"}）`;
}

/**
 * cookie 方式失败的原因和下一步（写日志用；不含 cookie 本身）。
 * 连不上 / 被 Cloudflare 验证页拦下 和 cookie 无关，提示换出口而不是重新登录。
 * @param {Awaited<ReturnType<typeof fetchChannelsWithCookie>>} r
 * @returns {{reason:string, hint:string}}
 */
export function describeCookieFailure(r) {
  const where = r.where === "streamers" ? "主播列表接口" : "平台列表接口";
  if (r.reason === "partial") {
    return {
      reason: `${r.platforms} 个平台里有 ${r.failed} 个没拉到数据（${where}${whyRejected(r.cause, r.status)}），这一轮不同步`,
      hint: r.cause === "mitigated" || r.cause === "network" ? HINT_NETWORK : HINT_RELOGIN,
    };
  }
  return {
    reason: `${where}${whyRejected(r.reason, r.status)}`,
    hint: r.reason === "mitigated" || r.reason === "network" ? HINT_NETWORK : HINT_RELOGIN,
  };
}
