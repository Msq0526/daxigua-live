import { createHash } from "crypto";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { NextFunction, Request, Response } from "express";
import { invalidateCache } from "./cache";

/**
 * 域名导航页（common/nav-page.ts）单测：
 *   - 解析：导航域名（协议 / 端口 / 大小写 / 分隔符）、自动跳转秒数、首用域名规范化
 *   - 匹配：只有「导航域名的 GET/HEAD /」出导航页，其余请求（别的域名 / 非首页 / POST）一律放行
 *   - 数据：首用排第一、导航域名与重复项剔除、首用域名配成导航域名时的兜底、读库失败仍能出页面
 *   - 渲染：区块顺序、收藏为空不显示、秒数为 0 不倒计时、动态内容全部转义、CSP 哈希与内联脚本 / 样式对得上
 *   - 中间件：命中返回 200 + no-store + CSP，且不调 next；未命中调 next
 * mock ../config/config、./config-store（只替换读库，parseBackupDomains 用真实实现）、./runtime-config。
 */
const mocks = vi.hoisted(() => ({
  config: { navDomain: "", appBaseUrl: "https://env.example.com" },
  getBizConfig: vi.fn(),
  getAppBaseUrl: vi.fn(),
}));

vi.mock("../config/config", () => ({ config: mocks.config }));

vi.mock("./config-store", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./config-store")>();
  return { ...actual, getBizConfig: mocks.getBizConfig };
});

vi.mock("./runtime-config", () => ({ getAppBaseUrl: mocks.getAppBaseUrl }));

import {
  buildNavModel,
  firstVisitNavGuard,
  isFirstVisitLandingRequest,
  isNavHomeRequest,
  navPageGuard,
  originOf,
  parseNavHosts,
  parseRedirectSeconds,
  renderNavPage,
  type NavModel,
} from "./nav-page";

const fetchMock = vi.fn();
vi.stubGlobal("fetch", fetchMock);

function healthyResponse(): { ok: boolean; json: () => Promise<{ code: number; data: { status: string } }> } {
  return { ok: true, json: async () => ({ code: 0, data: { status: "ok" } }) };
}

beforeEach(() => {
  fetchMock.mockReset();
  fetchMock.mockImplementation(async () => healthyResponse());
});

function setConfig(cfg: Partial<Record<string, string>> = {}, base = "https://live.example.com"): void {
  mocks.getBizConfig.mockResolvedValue(cfg);
  mocks.getAppBaseUrl.mockResolvedValue(base);
}

function reqOf(
  method: string,
  path: string,
  host: string,
  extra: { accept?: string; cookie?: string; originalUrl?: string } = {},
): Request {
  const headers: Record<string, string> = { host };
  if (extra.accept) headers.accept = extra.accept;
  if (extra.cookie) headers.cookie = extra.cookie;
  return { method, path, originalUrl: extra.originalUrl ?? path, headers } as unknown as Request;
}

interface GuardResult {
  status: number;
  headers: Record<string, string>;
  body: string;
  passed: boolean; // 是否放行给了下一个中间件（调了 next）
  location?: string;
}

function runGuard(req: Request, mw: ReturnType<typeof navPageGuard> = navPageGuard()): Promise<GuardResult> {
  const out: GuardResult = { status: 0, headers: {}, body: "", passed: false };
  let finish: () => void = () => {};
  const done = () => finish();
  const res = {
    type() {
      return this;
    },
    setHeader(k: string, v: string) {
      out.headers[k.toLowerCase()] = v;
      return this;
    },
    status(code: number) {
      out.status = code;
      return this;
    },
    redirect(code: number, location: string) {
      out.status = code;
      out.location = location;
      done();
      return this;
    },
    end(body?: string | Buffer) {
      out.body = body ? String(body) : "";
      done();
    },
  } as unknown as Response;
  const next = ((): void => {
    out.passed = true;
    done();
  }) as NextFunction;
  return new Promise((resolve) => {
    finish = () => resolve(out);
    mw(req, res, next);
  });
}

/** 从导航页 HTML 里取出 <script> / <style> 的正文，算出 CSP 里应出现的哈希 */
function contentHashOf(html: string, tag: "script" | "style"): string {
  const m = new RegExp(`<${tag}>([\\s\\S]*?)</${tag}>`).exec(html);
  if (!m) throw new Error(`页面里没有 <${tag}>`);
  return createHash("sha256").update(m[1]!).digest("base64");
}

describe("域名导航页：解析", () => {
  it("导航域名：去协议 / 端口 / 路径，统一小写，中英文逗号与空格分隔，重复的只算一次", () => {
    expect(parseNavHosts("nav.example.com")).toEqual(["nav.example.com"]);
    expect(
      parseNavHosts("https://Nav.Example.com:8443/path， NAV.example.com nav2.example.com,https://nav3.example.com"),
    ).toEqual(["nav.example.com", "nav2.example.com", "nav3.example.com"]);
  });

  it("导航域名：没配 / 全是非法条目 → 空列表（功能关闭）", () => {
    expect(parseNavHosts("")).toEqual([]);
    expect(parseNavHosts(undefined)).toEqual([]);
    expect(parseNavHosts(" , ，https://  ")).toEqual([]);
  });

  it("自动跳转秒数：留空 / 非数字按 60；负数按 0；超过上限按 3600；小数四舍五入", () => {
    expect(parseRedirectSeconds(undefined)).toBe(60);
    expect(parseRedirectSeconds("")).toBe(60);
    expect(parseRedirectSeconds("abc")).toBe(60);
    expect(parseRedirectSeconds("30")).toBe(30);
    expect(parseRedirectSeconds("0")).toBe(0);
    expect(parseRedirectSeconds("-5")).toBe(0);
    expect(parseRedirectSeconds("99999")).toBe(3600);
    expect(parseRedirectSeconds("45.6")).toBe(46);
  });

  it("首用域名规范化：只留协议 + 主机 + 端口，主机小写；非 http(s) / 非法地址返回空串", () => {
    expect(originOf("https://Live.Example.com:8443/some/path?x=1")).toBe("https://live.example.com:8443");
    expect(originOf("http://localhost:3000")).toBe("http://localhost:3000");
    expect(originOf("javascript:alert(1)")).toBe("");
    expect(originOf("not a domain")).toBe("");
    expect(originOf("")).toBe("");
  });
});

describe("域名导航页：哪些请求出导航页", () => {
  const nav = ["nav.example.com"];

  it("导航域名的 GET / 与 HEAD / → 出导航页（Host 带端口、大小写不同也算）", () => {
    expect(isNavHomeRequest(reqOf("GET", "/", "nav.example.com"), nav)).toBe(true);
    expect(isNavHomeRequest(reqOf("GET", "/", "Nav.Example.com:18443"), nav)).toBe(true);
    expect(isNavHomeRequest(reqOf("HEAD", "/", "nav.example.com"), nav)).toBe(true);
  });

  it("导航域名的其它路径、POST、别的域名 → 不拦", () => {
    expect(isNavHomeRequest(reqOf("GET", "/login", "nav.example.com"), nav)).toBe(false);
    expect(isNavHomeRequest(reqOf("GET", "/room/abc", "nav.example.com"), nav)).toBe(false);
    expect(isNavHomeRequest(reqOf("GET", "/api/health", "nav.example.com"), nav)).toBe(false);
    expect(isNavHomeRequest(reqOf("POST", "/", "nav.example.com"), nav)).toBe(false);
    expect(isNavHomeRequest(reqOf("GET", "/", "live.example.com"), nav)).toBe(false);
    expect(isNavHomeRequest(reqOf("GET", "/", ""), nav)).toBe(false);
  });

  it("没配导航域名 → 任何请求都不拦", () => {
    expect(isNavHomeRequest(reqOf("GET", "/", "nav.example.com"), [])).toBe(false);
  });
});

describe("域名导航页：展示数据", () => {
  beforeEach(() => {
    invalidateCache();
    mocks.config.navDomain = "nav.example.com";
    setConfig();
  });

  it("首用 = 站点对外地址；备用 / 收藏来自后台；倒计时秒数取后台配置", async () => {
    setConfig(
      {
        backup_domains: "https://backup1.example.com, backup2.example.com",
        favorite_domains: "https://fav.example.com",
        nav_redirect_seconds: "45",
      },
      "https://live.example.com/",
    );
    expect(await buildNavModel()).toEqual({
      primary: "https://live.example.com",
      backups: ["https://backup1.example.com", "https://backup2.example.com"],
      favorites: ["https://fav.example.com"],
      redirectSeconds: 45,
      redirectTarget: "https://live.example.com",
    });
  });

  it("导航域名、首用域名、与备用重复的收藏项都不进列表", async () => {
    setConfig({
      backup_domains: "https://live.example.com, https://nav.example.com, https://backup1.example.com",
      favorite_domains: "https://backup1.example.com, https://nav.example.com:8443, https://fav.example.com",
      nav_redirect_seconds: "",
    });
    const m = await buildNavModel();
    expect(m.backups).toEqual(["https://backup1.example.com"]);
    expect(m.favorites).toEqual(["https://fav.example.com"]);
    // 秒数留空 = 默认 60
    expect(m.redirectSeconds).toBe(60);
  });

  it("没配首用域名：自动跳转退到第一个备用域名；连备用都没有就不跳", async () => {
    setConfig({ backup_domains: "https://backup1.example.com,https://backup2.example.com" }, "");
    let m = await buildNavModel();
    expect(m.primary).toBe("");
    expect(m.redirectTarget).toBe("https://backup1.example.com");
    expect(m.redirectSeconds).toBe(60);

    invalidateCache();
    setConfig({}, "");
    m = await buildNavModel();
    expect(m.redirectTarget).toBe("");
    expect(m.redirectSeconds).toBe(0);
  });

  it("秒数填 0：不自动跳转", async () => {
    setConfig({ nav_redirect_seconds: "0" });
    const m = await buildNavModel();
    expect(m.redirectSeconds).toBe(0);
    expect(m.redirectTarget).toBe("https://live.example.com");
  });

  it("读库失败：列表留空、首用域名退回环境变量里的站点地址，不抛错", async () => {
    mocks.getBizConfig.mockRejectedValue(new Error("db down"));
    mocks.getAppBaseUrl.mockRejectedValue(new Error("redis down"));
    await expect(buildNavModel()).resolves.toEqual({
      primary: "https://env.example.com",
      backups: [],
      favorites: [],
      redirectSeconds: 60,
      redirectTarget: "https://env.example.com",
    });
  });

  it("健康检查：打不开的域名自动过滤掉，自动跳转退到第一个可用域名", async () => {
    setConfig(
      {
        backup_domains: "https://backup1.example.com,https://backup2.example.com",
        favorite_domains: "https://fav.example.com",
      },
      "https://live.example.com",
    );
    fetchMock.mockImplementation(async (url: unknown) => {
      const u = String(url);
      if (u.startsWith("https://backup1.example.com/")) return healthyResponse();
      if (u.startsWith("https://fav.example.com/")) return healthyResponse();
      return { ok: false, json: async () => ({}) };
    });
    const m = await buildNavModel();
    expect(m.primary).toBe("");
    expect(m.backups).toEqual(["https://backup1.example.com"]);
    expect(m.favorites).toEqual(["https://fav.example.com"]);
    expect(m.redirectTarget).toBe("https://backup1.example.com");
  });

  it("健康检查：接口异常 / 非健康响应都算打不开；全部打不开时列表为空、不自动跳转", async () => {
    setConfig({ backup_domains: "https://backup1.example.com" }, "https://live.example.com");
    fetchMock.mockImplementation(async (url: unknown) => {
      if (String(url).startsWith("https://backup1.example.com/")) {
        return { ok: true, json: async () => ({ code: 500, data: {} }) };
      }
      throw new Error("timeout");
    });
    const m = await buildNavModel();
    expect(m.primary).toBe("");
    expect(m.backups).toEqual([]);
    expect(m.redirectTarget).toBe("");
    expect(m.redirectSeconds).toBe(0);
  });
});

describe("域名导航页：页面渲染", () => {
  const base: NavModel = {
    primary: "https://live.example.com",
    backups: ["https://backup1.example.com"],
    favorites: ["https://fav.example.com"],
    redirectSeconds: 60,
    redirectTarget: "https://live.example.com",
  };

  it("顺序：首用域名在最前，然后是备用、收藏；倒计时指向首用域名", () => {
    const html = renderNavPage(base, "nav.example.com");
    const primaryAt = html.indexOf('class="big"');
    const backupAt = html.indexOf("备用域名");
    const favoriteAt = html.indexOf("收藏域名");
    expect(primaryAt).toBeGreaterThan(-1);
    expect(backupAt).toBeGreaterThan(primaryAt);
    expect(favoriteAt).toBeGreaterThan(backupAt);
    expect(html).toContain('id="auto" data-href="https://live.example.com/?dxgnav=1" data-seconds="60"');
    expect(html).toContain("60 秒后自动进入…");
    expect(html).toContain("请收藏本页地址 <b>nav.example.com</b>");
  });

  it("收藏 / 备用为空的区块不显示；秒数为 0 没有倒计时，但保留「立即进入」", () => {
    const html = renderNavPage({ ...base, backups: [], favorites: [], redirectSeconds: 0 }, "nav.example.com");
    expect(html).not.toContain("备用域名");
    expect(html).not.toContain("收藏域名");
    // 没有倒计时区块，入口是首用域名的大按钮 + 一个「立即进入」
    expect(html).not.toContain('id="auto"');
    expect(html).not.toContain('class="auto-label"');
    expect(html).toContain('class="big" href="https://live.example.com/?dxgnav=1"');
    expect(html).toContain('class="enter"');
    expect(html.match(/class="go"/g)).toHaveLength(1);
  });

  it("没有首用域名也没有备用域名（什么都没配）：不出入口区块，页面仍可渲染", () => {
    const html = renderNavPage({ primary: "", backups: [], favorites: [], redirectSeconds: 0, redirectTarget: "" }, "nav.example.com");
    expect(html).not.toContain('class="big"');
    expect(html).not.toContain('class="go"');
    expect(html).not.toContain('id="auto"');
    expect(html).toContain("请收藏本页地址");
  });

  it("动态内容全部转义：域名里带 HTML 也只会当文字显示", () => {
    const evil = 'https://x.example.com/"><script>alert(1)</script>';
    const html = renderNavPage(
      { primary: evil, backups: [evil], favorites: [evil], redirectSeconds: 5, redirectTarget: evil },
      '<img src=x onerror=alert(1)>',
    );
    expect(html).toContain("&lt;script&gt;alert(1)&lt;/script&gt;");
    expect(html).not.toContain("<script>alert(1)</script>");
    expect(html).not.toContain("<img src=x");
    expect(html).toContain("&lt;img src=x onerror=alert(1)&gt;");
    // 页面上唯一的 <script> 是自己的倒计时脚本
    expect(html.match(/<script/g)).toHaveLength(1);
  });

  it("带 next 站内路径：所有域名入口都保留原路径并带上 dxgnav=1 标记", () => {
    const html = renderNavPage(base, "nav.example.com", "/room/abc?x=1");
    expect(html).toContain('class="big" href="https://live.example.com/room/abc?x=1&amp;dxgnav=1"');
    expect(html).toContain('href="https://backup1.example.com/room/abc?x=1&amp;dxgnav=1"');
    expect(html).toContain('data-href="https://live.example.com/room/abc?x=1&amp;dxgnav=1"');
  });

  it("外部地址 / 协议相对地址的 next 被忽略，只带 dxgnav=1", () => {
    const html = renderNavPage(base, "nav.example.com", "//evil.example.com/x");
    expect(html).toContain('class="big" href="https://live.example.com/?dxgnav=1"');
    expect(html).not.toContain("evil.example.com");
  });

  it("内联脚本 / 样式的哈希与页面内容对得上（CSP 只按哈希放行它们）", async () => {
    setConfig();
    const r = await runGuard(reqOf("GET", "/", "nav.example.com"));
    const csp = r.headers["content-security-policy"] ?? "";
    expect(csp).toContain("default-src 'none'");
    expect(csp).toContain(`script-src 'sha256-${contentHashOf(r.body, "script")}'`);
    expect(csp).toContain(`style-src 'sha256-${contentHashOf(r.body, "style")}'`);
    expect(csp).not.toContain("unsafe-inline");
  });
});

describe("域名导航页：中间件", () => {
  beforeEach(() => {
    invalidateCache();
    mocks.config.navDomain = "nav.example.com";
    setConfig({ backup_domains: "https://backup1.example.com" });
  });

  it("导航域名的首页：200 返回页面，带 no-store / CSP / noindex，不交给后面的中间件", async () => {
    const r = await runGuard(reqOf("GET", "/", "nav.example.com"));
    expect(r.status).toBe(200);
    expect(r.passed).toBe(false);
    expect(r.headers["cache-control"]).toBe("no-store");
    expect(r.headers["content-security-policy"]).toContain("frame-ancestors 'none'");
    expect(r.headers["x-robots-tag"]).toBe("noindex, nofollow");
    expect(r.body).toContain("首用域名");
    expect(r.body).toContain("https://backup1.example.com");
    expect(r.body).not.toContain("收藏域名");
  });

  it("HEAD /：只有响应头，没有正文", async () => {
    const r = await runGuard(reqOf("HEAD", "/", "nav.example.com"));
    expect(r.status).toBe(200);
    expect(r.body).toBe("");
    expect(r.headers["cache-control"]).toBe("no-store");
  });

  it("别的域名、非首页路径、POST：原样放行", async () => {
    for (const [method, path, host] of [
      ["GET", "/", "live.example.com"],
      ["GET", "/login", "nav.example.com"],
      ["POST", "/", "nav.example.com"],
    ]) {
      const r = await runGuard(reqOf(method, path, host));
      expect(r.passed, `${method} ${host}${path}`).toBe(true);
      expect(r.status, `${method} ${host}${path}`).toBe(0);
    }
  });

  it("没配 NAV_DOMAIN：导航域名也照常进业务", async () => {
    mocks.config.navDomain = "";
    const r = await runGuard(reqOf("GET", "/", "nav.example.com"));
    expect(r.passed).toBe(true);
  });

  it("导航域名被配成了首用域名（配置错了）：首用域名上不出导航页（Host 带端口、大小写不同也算），照常进业务", async () => {
    mocks.config.navDomain = "live.example.com,nav.example.com";
    setConfig({ backup_domains: "https://backup1.example.com" }, "https://live.example.com:18443/");
    const r = await runGuard(reqOf("GET", "/", "Live.Example.com:18443"));
    expect(r.passed).toBe(true);

    // 配了多个导航域名时：其它导航域名上照常出导航页，入口 / 自动跳转指向首用域名
    const r2 = await runGuard(reqOf("GET", "/", "nav.example.com"));
    expect(r2.status).toBe(200);
    expect(r2.body).toContain('class="big" href="https://live.example.com:18443/?dxgnav=1"');
    expect(r2.body).toContain('id="auto" data-href="https://live.example.com:18443/?dxgnav=1" data-seconds="60"');
  });

  it("读库失败：页面照常返回（只有首用域名）", async () => {
    mocks.getBizConfig.mockRejectedValue(new Error("db down"));
    const r = await runGuard(reqOf("GET", "/", "nav.example.com"));
    expect(r.status).toBe(200);
    expect(r.body).toContain("https://live.example.com");
    expect(r.body).not.toContain("备用域名");
  });

  it("导航页链接保留 next 站内路径（从首次访问跳转过来时深层链接不丢）", async () => {
    const r = await runGuard(reqOf("GET", "/", "nav.example.com", { originalUrl: "/?next=%2Froom%2Fabc%3Fx%3D1" }));
    expect(r.status).toBe(200);
    expect(r.body).toContain('class="big" href="https://live.example.com/room/abc?x=1&amp;dxgnav=1"');
  });

  it("后台改完配置：10 秒内缓存到期后反映到页面上", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      let r = await runGuard(reqOf("GET", "/", "nav.example.com"));
      expect(r.body).toContain("60 秒后自动进入…");

      setConfig({ nav_redirect_seconds: "5" });
      r = await runGuard(reqOf("GET", "/", "nav.example.com"));
      expect(r.body).toContain("60 秒后自动进入…"); // 还在缓存期内

      vi.setSystemTime(Date.now() + 10_001);
      r = await runGuard(reqOf("GET", "/", "nav.example.com"));
      expect(r.body).toContain("5 秒后自动进入…");
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("域名导航页：首次访问业务域名先跳导航页（Cookie 7 天）", () => {
  const nav = ["nav.example.com"];
  const html = { accept: "text/html,application/xhtml+xml" };

  beforeEach(() => {
    invalidateCache();
    mocks.config.navDomain = "nav.example.com";
    mocks.config.appBaseUrl = "https://env.example.com";
    setConfig({ backup_domains: "https://backup1.example.com" });
  });

  it("哪些请求算：业务域名上的浏览器页面；导航域名 / 接口 / 后台 / 静态资源 / 下载 / 非 HTML GET 都不算", () => {
    expect(isFirstVisitLandingRequest(reqOf("GET", "/", "vip.example.com", html), nav)).toBe(true);
    expect(isFirstVisitLandingRequest(reqOf("GET", "/room/abc", "vip.example.com", html), nav)).toBe(true);
    expect(isFirstVisitLandingRequest(reqOf("HEAD", "/", "vip.example.com", html), nav)).toBe(true);
    for (const [m, p, host, extra] of [
      ["GET", "/", "nav.example.com", html],
      ["GET", "/api/health", "vip.example.com", { accept: "application/json" }],
      ["GET", "/api/rooms", "vip.example.com", html],
      ["GET", "/admin", "vip.example.com", html],
      ["GET", "/admin/users", "vip.example.com", html],
      ["GET", "/hls/a/b.m3u8", "vip.example.com", html],
      ["GET", "/downloads/dxg_v1.6.3.apk", "vip.example.com", html],
      ["GET", "/assets/index-abc.js", "vip.example.com", html],
      ["GET", "/favicon.ico", "vip.example.com", html],
      ["GET", "/room/abc", "vip.example.com", { accept: "*/*" }],
      ["POST", "/", "vip.example.com", html],
    ] as const) {
      expect(isFirstVisitLandingRequest(reqOf(m, p, host, extra), nav), `${m} ${host}${p}`).toBe(false);
    }
    expect(isFirstVisitLandingRequest(reqOf("GET", "/", "vip.example.com", html), [])).toBe(false);
  });

  it("没有 Cookie：302 到导航页；带站内路径时放在 next 参数里", async () => {
    const r1 = await runGuard(reqOf("GET", "/", "vip.example.com", html), firstVisitNavGuard());
    expect(r1.passed).toBe(false);
    expect(r1.status).toBe(302);
    expect(r1.location).toBe("https://nav.example.com/");

    const r2 = await runGuard(
      reqOf("GET", "/room/abc", "vip.example.com", { ...html, originalUrl: "/room/abc?x=1" }),
      firstVisitNavGuard(),
    );
    expect(r2.status).toBe(302);
    expect(r2.location).toBe("https://nav.example.com/?next=%2Froom%2Fabc%3Fx%3D1");
    expect(r2.headers["cache-control"]).toBe("no-store");
  });

  it("Cookie 在有效期内：直接放行", async () => {
    const r = await runGuard(
      reqOf("GET", "/", "vip.example.com", { ...html, cookie: "a=1; dxg_nav_seen=1; b=2" }),
      firstVisitNavGuard(),
    );
    expect(r.passed).toBe(true);
    expect(r.status).toBe(0);
  });

  it("从导航页点回来（dxgnav=1）：写 7 天 HttpOnly Cookie，再 302 回不带参数的干净地址", async () => {
    const r = await runGuard(
      reqOf("GET", "/room/abc", "vip.example.com", { ...html, originalUrl: "/room/abc?x=1&dxgnav=1" }),
      firstVisitNavGuard(),
    );
    expect(r.passed).toBe(false);
    expect(r.status).toBe(302);
    expect(r.location).toBe("/room/abc?x=1");
    const cookie = r.headers["set-cookie"] ?? "";
    expect(cookie).toContain("dxg_nav_seen=1");
    expect(cookie).toContain("Max-Age=604800");
    expect(cookie).toContain("Path=/");
    expect(cookie).toContain("HttpOnly");
    expect(cookie).toContain("SameSite=Lax");
    expect(cookie).toContain("Secure");
  });

  it("导航域名自己、非 HTML、静态资源一律放行（交给 navPageGuard / 后续中间件）", async () => {
    for (const req of [
      reqOf("GET", "/", "nav.example.com", html),
      reqOf("GET", "/api/health", "vip.example.com", { accept: "application/json" }),
      reqOf("GET", "/assets/x.js", "vip.example.com", html),
    ]) {
      const r = await runGuard(req, firstVisitNavGuard());
      expect(r.passed).toBe(true);
    }
  });
});
