import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
// 脚本目录下的纯 JS 模块（同步机器人「cookie 方式」的抓取逻辑），不依赖数据库 / Redis / 浏览器
import {
  describeCookieFailure,
  fetchChannelsWithCookie,
  normalizeChannelName,
  proxyDispatcherFromEnv,
} from "../../scripts/suancaihu-fetch.mjs";

/**
 * 聚合站清单抓取（cookie 方式）：
 *   - 请求只带 cookie、accept、referer（站点自己的页面发请求时带的头），不复制浏览器的 User-Agent
 *   - 平台列表 / 主播列表的分页、去重、名称清洗与浏览器内抓取口径一致
 *   - 站点不认 cookie（403、Forbidden、返回 HTML、连不上）时如实报原因，不抛错
 *   - 单个平台失败跳过；失败的平台太多不算成功（残缺的清单会误删还在播的频道）
 *   - 配了出站代理时走代理
 */
const SITE = "https://live.example.test";

/** 按 URL 路由的假 fetch：记录调用，返回预设响应 */
function fakeFetch(
  routes: Record<string, unknown>,
  opts: { status?: number; raw?: boolean; headers?: Record<string, string> } = {},
) {
  const calls: { url: string; headers: Record<string, string> }[] = [];
  const fn = vi.fn(async (url: string | URL, init?: RequestInit) => {
    const u = String(url);
    calls.push({ url: u, headers: (init?.headers ?? {}) as Record<string, string> });
    const hit = Object.entries(routes).find(([k]) => u.includes(k));
    const status = opts.status ?? 200;
    if (opts.raw) return new Response(String(hit?.[1] ?? ""), { status, headers: opts.headers });
    return new Response(JSON.stringify(hit?.[1] ?? {}), { status, headers: opts.headers });
  });
  return { fn, calls };
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** 造 n 个平台，其中前 bad 个的平台接口不认 cookie */
function platformsWithFailures(total: number, bad: number) {
  const codes = Array.from({ length: total }, (_, i) => `p${i + 1}`);
  const fn = vi.fn(async (url: string) => {
    if (!url.includes("/api/streamers/")) {
      return new Response(JSON.stringify({ data: codes.map((c) => ({ code: c, name: `平台${c}` })) }), { status: 200 });
    }
    const code = url.match(/\/api\/streamers\/([^?]+)/)?.[1] ?? "";
    if (codes.indexOf(code) < bad) return new Response(JSON.stringify({ success: false, error: "Forbidden" }), { status: 200 });
    return new Response(JSON.stringify({ data: [{ title: "甲", address: `https://cdn/${code}.flv` }] }), { status: 200 });
  });
  return fn;
}

describe("suancaihu-fetch：cookie 方式抓取聚合站清单", () => {
  // 出站代理读的是环境变量：测试里不能被跑测试的机器影响
  beforeEach(() => {
    for (const k of ["HTTPS_PROXY", "HTTP_PROXY", "https_proxy", "http_proxy"]) vi.stubEnv(k, "");
  });
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it("名称里的逗号 / 换行 / # 换成空格，截到 60 字，空名称兜底", () => {
    expect(normalizeChannelName("a,b\nc#d")).toBe("a b c d");
    expect(normalizeChannelName("x".repeat(80))).toHaveLength(60);
    expect(normalizeChannelName("  ")).toBe("未命名");
    expect(normalizeChannelName(undefined)).toBe("未命名");
  });

  it("没配 cookie：直接报 no-cookie，不发请求", async () => {
    const { fn, calls } = fakeFetch({});
    const r = await fetchChannelsWithCookie({ siteUrl: SITE, cookie: "  ", fetchImpl: fn as never });
    expect(r).toMatchObject({ ok: false, reason: "no-cookie" });
    expect(calls).toHaveLength(0);
  });

  it("平台列表分页拉主播，按流地址去重；请求头只有 cookie、accept、referer", async () => {
    // 路由按「先匹配到的为准」：第二页的规则要写在前面
    const { fn, calls } = fakeFetch({
      "/api/platforms": { data: [{ code: "p1", name: "平台一" }, { code: "p2", name: "平台二" }] },
      "/api/streamers/p1?page=2": {
        data: [{ title: "乙,直播", address: "https://cdn/b.flv" }],
        pagination: { hasNext: false },
      },
      "/api/streamers/p1?": {
        data: [{ title: "甲", address: "https://cdn/a.flv", img: "x" }],
        pagination: { hasNext: true },
      },
      "/api/streamers/p2?": {
        // 与平台一重复的地址：同一个流换了张皮
        data: [{ title: "甲", address: "https://cdn/a.flv" }],
        pagination: { hasNext: false },
      },
    });
    const r = await fetchChannelsWithCookie({ siteUrl: SITE + "/", cookie: "sid=abc", fetchImpl: fn as never });
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.platforms).toBe(2);
    expect(r.failedPlatforms).toBe(0);
    // 顺序 = 平台顺序 → 页码顺序；重复地址只留第一次出现的
    expect(r.channels).toEqual([
      { name: "平台一-甲", url: "https://cdn/a.flv", platform: "平台一" },
      { name: "平台一-乙 直播", url: "https://cdn/b.flv", platform: "平台一" },
    ]);
    // 分页参数与浏览器内抓取一致（几个平台是并发拉的，平台之间先后不固定，只比集合）
    expect(
      calls
        .map((c) => c.url.replace(SITE, ""))
        .sort(),
    ).toEqual([
      "/api/platforms",
      "/api/streamers/p1?page=1&pageSize=30",
      "/api/streamers/p1?page=2&pageSize=30",
      "/api/streamers/p2?page=1&pageSize=30",
    ]);
    for (const c of calls) {
      // 站点接口必须带站内 referer，缺了一律 403；不带 User-Agent
      expect(c.headers).toEqual({ cookie: "sid=abc", accept: "application/json", referer: `${SITE}/` });
    }
  });

  it("排在后面的平台先返回：重复的流仍固定用排在前面那个平台的名字（每轮一致，不会反复改名）", async () => {
    const fn = vi.fn(async (url: string) => {
      if (url.endsWith("/api/platforms")) {
        return new Response(JSON.stringify({ data: [{ code: "p1", name: "平台一" }, { code: "p2", name: "平台二" }] }));
      }
      const code = url.match(/\/api\/streamers\/([^?]+)/)?.[1];
      await sleep(code === "p1" ? 40 : 0);
      return new Response(JSON.stringify({ data: [{ title: code === "p1" ? "甲" : "乙", address: "https://cdn/a.flv" }] }));
    });
    const r = await fetchChannelsWithCookie({ siteUrl: SITE, cookie: "sid=abc", fetchImpl: fn as never });
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.channels).toEqual([{ name: "平台一-甲", url: "https://cdn/a.flv", platform: "平台一" }]);
  });

  it("平台列表返回 403（空响应）：报 http + 状态码", async () => {
    const { fn } = fakeFetch({}, { status: 403, raw: true });
    const r = await fetchChannelsWithCookie({ siteUrl: SITE, cookie: "sid=abc", fetchImpl: fn as never });
    expect(r).toMatchObject({ ok: false, reason: "http", status: 403, where: "platforms" });
  });

  it("平台列表返回 200 但没有数据（Forbidden）：报 forbidden", async () => {
    const { fn } = fakeFetch({ "/api/platforms": { success: false, error: "Forbidden" } });
    const r = await fetchChannelsWithCookie({ siteUrl: SITE, cookie: "sid=abc", fetchImpl: fn as never });
    expect(r).toMatchObject({ ok: false, reason: "forbidden", status: 200, where: "platforms" });
  });

  it("cookie 填错了（平台列表返回 401）：同样报 forbidden，提示重新复制 cookie", async () => {
    const { fn } = fakeFetch({ "/api/platforms": { success: false, error: "Unauthorized" } }, { status: 401 });
    const r = await fetchChannelsWithCookie({ siteUrl: SITE, cookie: "sid=abc", fetchImpl: fn as never });
    expect(r).toMatchObject({ ok: false, reason: "forbidden", status: 401, where: "platforms" });
    expect(describeCookieFailure(r).reason).toBe("平台列表接口不认这个 cookie（HTTP 401）：没登录、cookie 复制错了或者已过期");
  });

  it("被跳到登录页（返回 HTML）：报 not-json，不当作空清单", async () => {
    const { fn } = fakeFetch({ "/api/platforms": "<!doctype html><title>登录</title>" }, { status: 200, raw: true });
    const r = await fetchChannelsWithCookie({ siteUrl: SITE, cookie: "sid=abc", fetchImpl: fn as never });
    expect(r).toMatchObject({ ok: false, reason: "not-json", status: 200, where: "platforms" });
  });

  it("被站点前面的 Cloudflare 验证页拦下（cf-mitigated）：报 mitigated，和 cookie 失效区分开", async () => {
    const { fn } = fakeFetch(
      { "/api/platforms": "<!doctype html><title>Just a moment...</title>" },
      { status: 403, raw: true, headers: { "cf-mitigated": "challenge", "content-type": "text/html" } },
    );
    const r = await fetchChannelsWithCookie({ siteUrl: SITE, cookie: "sid=abc", fetchImpl: fn as never });
    expect(r).toMatchObject({ ok: false, reason: "mitigated", status: 403, where: "platforms" });
  });

  it("平台列表返回 200 但数据结构不认识：报 unexpected，不当作空清单", async () => {
    const { fn } = fakeFetch({ "/api/platforms": { message: "维护中" } });
    const r = await fetchChannelsWithCookie({ siteUrl: SITE, cookie: "sid=abc", fetchImpl: fn as never });
    expect(r).toMatchObject({ ok: false, reason: "unexpected", status: 200, where: "platforms" });
  });

  it("连不上 / 超时：报 network，不抛错", async () => {
    const fn = vi.fn(async () => {
      throw new Error("connect ETIMEDOUT");
    });
    const r = await fetchChannelsWithCookie({ siteUrl: SITE, cookie: "sid=abc", fetchImpl: fn as never, timeoutMs: 50 });
    expect(r).toMatchObject({ ok: false, reason: "network", status: 0, where: "platforms" });
  });

  it("单个平台拉不到数据：跳过它，其余照常，并记下失败数", async () => {
    const { fn } = fakeFetch({
      "/api/platforms": { data: [{ code: "ok", name: "好平台" }, { code: "bad", name: "坏平台" }] },
      "/api/streamers/ok?": { data: [{ title: "甲", address: "https://cdn/a.flv" }], pagination: { hasNext: false } },
      "/api/streamers/bad?": { success: false, error: "Forbidden" },
    });
    const r = await fetchChannelsWithCookie({ siteUrl: SITE, cookie: "sid=abc", fetchImpl: fn as never });
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.failedPlatforms).toBe(1);
    expect(r.channels.map((c) => c.url)).toEqual(["https://cdn/a.flv"]);
  });

  it("所有平台都没拉到数据：不算成功（多半是 cookie 一开始就不行）", async () => {
    const fn = vi.fn(async (url: string) => {
      if (url.includes("/api/streamers/")) return new Response("", { status: 403 });
      return new Response(JSON.stringify({ data: [{ code: "p1", name: "一" }] }), { status: 200 });
    });
    const r = await fetchChannelsWithCookie({ siteUrl: SITE, cookie: "sid=abc", fetchImpl: fn as never });
    expect(r).toMatchObject({ ok: false, reason: "partial", where: "streamers", cause: "http", status: 403, platforms: 1, failed: 1 });
  });

  it("10 个平台坏 1 个照常同步；坏 2 个就算这轮失败，不拿残缺清单去换掉频道", async () => {
    const one = await fetchChannelsWithCookie({ siteUrl: SITE, cookie: "sid=abc", fetchImpl: platformsWithFailures(10, 1) as never });
    expect(one).toMatchObject({ ok: true, platforms: 10, failedPlatforms: 1 });

    const two = await fetchChannelsWithCookie({ siteUrl: SITE, cookie: "sid=abc", fetchImpl: platformsWithFailures(10, 2) as never });
    expect(two).toMatchObject({ ok: false, reason: "partial", where: "streamers", cause: "forbidden", platforms: 10, failed: 2 });
  });

  it("站点自己报某个平台的上游挂了（HTTP 500 + HTTP 520）：当成这个平台没人播，不算抓取失败", async () => {
    // 站点那边常有三五个平台的上游是坏的；它们再多也不能挡住同步——那不是 cookie 的问题
    const codes = Array.from({ length: 40 }, (_, i) => `p${i + 1}`);
    const fn = vi.fn(async (url: string) => {
      if (!url.includes("/api/streamers/")) {
        return new Response(JSON.stringify({ data: codes.map((c) => ({ code: c, name: c })) }), { status: 200 });
      }
      const code = url.match(/\/api\/streamers\/([^?]+)/)?.[1] ?? "";
      if (codes.indexOf(code) < 30) {
        return new Response(JSON.stringify({ success: false, error: "HTTP 520" }), { status: 500 });
      }
      return new Response(JSON.stringify({ data: [{ title: "甲", address: `https://cdn/${code}.flv` }] }), { status: 200 });
    });
    const r = await fetchChannelsWithCookie({ siteUrl: SITE, cookie: "sid=abc", fetchImpl: fn as never });
    expect(r).toMatchObject({ ok: true, platforms: 40, failedPlatforms: 0, unavailablePlatforms: 30 });
    expect(r.ok ? r.channels.length : 0).toBe(10);
  });

  it("出站代理：配了 HTTPS_PROXY / HTTP_PROXY 才建走代理的调度器，没配就不建", async () => {
    expect(proxyDispatcherFromEnv({})).toBeUndefined();
    expect(proxyDispatcherFromEnv({ HTTP_PROXY: "  " })).toBeUndefined();
    const d = proxyDispatcherFromEnv({ HTTPS_PROXY: "http://10.0.0.1:7897", NO_PROXY: "app,localhost" });
    expect(d).toBeTruthy();
    await d?.close();
  });

  it("失败说明：说清是哪一步、为什么；cookie 失效提示重新登录，连不上 / 被验证页拦下提示查出口", () => {
    const lost = describeCookieFailure({ ok: false, reason: "forbidden", status: 403, where: "platforms" });
    expect(lost.reason).toBe("平台列表接口不认这个 cookie（HTTP 403）：没登录、cookie 复制错了或者已过期");
    expect(lost.hint).toContain("重新登录");
    expect(lost.hint).not.toContain("HTTPS_PROXY");

    const partial = describeCookieFailure({
      ok: false,
      reason: "partial",
      where: "streamers",
      cause: "forbidden",
      status: 200,
      platforms: 122,
      failed: 80,
    });
    expect(partial.reason).toBe("122 个平台里有 80 个没拉到数据（主播列表接口不认这个 cookie（HTTP 200）：没登录、cookie 复制错了或者已过期），这一轮不同步");
    expect(partial.hint).toBe(lost.hint);

    const down = describeCookieFailure({ ok: false, reason: "network", status: 0, where: "platforms" });
    expect(down.reason).toBe("平台列表接口连不上或超时");
    expect(down.hint).toContain("HTTPS_PROXY");
    expect(down.hint).not.toContain("重新登录");

    const blocked = describeCookieFailure({ ok: false, reason: "mitigated", status: 403, where: "platforms" });
    expect(blocked.reason).toBe("平台列表接口被站点前面的 Cloudflare 验证页拦住了（HTTP 403）");
    expect(blocked.hint).toBe(down.hint);
  });
});
