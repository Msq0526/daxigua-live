import "reflect-metadata";
import { NestFactory } from "@nestjs/core";
import type { NestExpressApplication } from "@nestjs/platform-express";
import compression from "compression";
import type { NextFunction, Request, Response } from "express";
import * as fs from "fs";
import * as http from "http";
import * as https from "https";
import * as path from "path";
import { AppModule } from "./app.module";
import { AllExceptionsFilter } from "./common/filters";
import { TransformInterceptor } from "./common/interceptor";
import { maintenanceGuard } from "./common/maintenance";
import { firstVisitNavGuard, navPageGuard } from "./common/nav-page";
import { WEB_DIST_DIR } from "./common/web-dist";
import { config } from "./config/config";
import { buildCorsOptions } from "./config/cors";
import { authorizeStreamPath, streamPathOf } from "./common/play-session";
import {
  HLS_SEGMENT_CACHE_SECONDS,
  injectHlsAuth,
  verifyHlsSharedToken,
} from "./common/hls-cdn";
import { EnvHttpProxyAgent, setGlobalDispatcher } from "undici";
import { Logger } from "@nestjs/common";

/**
 * 进程级兜底：异步资源（流 / 定时器 / 没接住的 Promise）抛出的错误如果没有处理者，
 * Node 的默认行为是让整个进程退出——一个观众网络卡顿、一次第三方接口超时，都能把整站打挂。
 * - 没 await 到的 Promise 拒绝：记日志，继续运行
 * - 未捕获异常：网络 / 流这类 I/O 错误记日志后继续；其它未知异常说明状态可能已不一致，
 *   记录完整堆栈后退出，交给 systemd / 容器编排拉起一个干净的进程
 */
const processLog = new Logger("ProcessGuard");
const BENIGN_IO_CODES = new Set([
  "ECONNRESET",
  "EPIPE",
  "ECONNREFUSED",
  "ETIMEDOUT",
  "EAI_AGAIN",
  "ENOTFOUND",
  "EHOSTUNREACH",
  "ENETUNREACH",
  "ABORT_ERR",
  "ERR_STREAM_PREMATURE_CLOSE",
  "ERR_HTTP_CONTENT_LENGTH_MISMATCH",
]);
function isBenignIoError(e: NodeJS.ErrnoException): boolean {
  return BENIGN_IO_CODES.has(String(e?.code ?? "")) || e?.name === "AbortError" || e?.name === "TimeoutError";
}
process.on("unhandledRejection", (reason) => {
  processLog.error(`未处理的 Promise 拒绝（已忽略，进程继续）: ${reason instanceof Error ? reason.stack ?? reason.message : String(reason)}`);
});
process.on("uncaughtExceptionMonitor", (e) => {
  processLog.error(`未捕获异常: ${e.stack ?? e.message}`);
});
process.on("uncaughtException", (e: NodeJS.ErrnoException) => {
  if (isBenignIoError(e)) return; // monitor 已记录；这类 I/O 错误不代表进程状态损坏
  processLog.error(`未知异常，进程退出以便重启: ${e.stack ?? e.message}`);
  process.exit(1);
});

// 出站代理（可选）：设置 HTTP_PROXY / HTTPS_PROXY 环境变量后，服务端全部出站 fetch
// （订阅拉取、探活、平台遍历/解析）自动走代理；NO_PROXY 用于排除回环/内网地址。
// 未配置代理变量时 EnvHttpProxyAgent 行为等同直连，不影响默认部署。
// 注意：必须放在 config 模块求值之后——.env 由 config.ts 顶部的 dotenv/config 灌入。
// 诊断实验：临时禁用全局 undici dispatcher，验证 http.request 挂起是否与它相关
// setGlobalDispatcher(new EnvHttpProxyAgent());

/**
 * /hls 反向代理到 MediaMTX（fetch 实现 + 服务端 cookie jar）——同时是 HLS 的播放鉴权关口。
 * MediaMTX v1.21+ 的 HLS 有两级 cookie：
 *   1) 首次请求 302 + Set-Cookie: cookieCheck=…（证明客户端能存 cookie）；
 *   2) 带 cookieCheck 拉 master 时响应 Set-Cookie: hlsSession=…（真正的会话），
 *      后续子索引/分片必须带 hlsSession，否则 401 "session not found"。
 * 反代在服务端维护 cookie jar（同一 MediaMTX 的所有观众共享一个 HLS 会话，
 * 媒体流无个性化），对浏览器/hls.js/生产 HTTP 部署完全透明。
 * 会话失效（MediaMTX 超时回收）时自动重走 302 流程刷新。
 *
 * 鉴权：播放列表（.m3u8）必须带个人 ?tok=<播放会话>，且这路流在该会话的授权范围内；
 * 分片 / 初始化段接受播放列表注入的流级共享短时凭据 ?st=&sb=（同一路流所有观众 URL 相同，
 * 才能让 CDN 跨观众缓存分片；细节见 common/hls-cdn.ts）或旧的个人 tok。
 */
let hlsJar = ""; // cookie jar（服务端统一会话；进程级缓存）
let hlsJarAt = 0;

/** 连上游 + 拿到响应头的最长时间 */
const HLS_UPSTREAM_TIMEOUT_MS = 10_000;

/**
 * 只约束「连上 + 拿到响应头」的超时，拿到响应头就撤掉。
 * 不能用 AbortSignal.timeout()：它的计时覆盖整个响应体，客户端只要把一个分片拖慢到超时之后
 * （暂停的播放器、弱网），响应体流就会被中止并抛出 error 事件。
 */
function headerTimeout(ms: number) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), ms);
  return { signal: ctrl.signal, clear: () => clearTimeout(timer) };
}

// 返回类型推断为 undici 的 fetch Response（不显式标注——`Response` 名字在本模块
// 被 express 的 type import 遮蔽，标注会错误绑定到 express Response）
async function upstreamHlsFetch(url: string) {
  const headers: Record<string, string> = { accept: "*/*" };
  if (hlsJar) headers.cookie = hlsJar;
  const t = headerTimeout(HLS_UPSTREAM_TIMEOUT_MS);
  let resp = await fetch(url, {
    method: "GET",
    redirect: "manual",
    headers,
    signal: t.signal,
  });
  // 跟随 cookieCheck 302（最多 3 跳），沿途收集全部 Set-Cookie
  for (let hop = 0; resp.status === 302 && hop < 3; hop++) {
    const sc = resp.headers.get("set-cookie");
    const loc = resp.headers.get("location");
    if (sc) hlsJar = sc.split(/,(?=[^;]+=)/).map((c) => c.split(";")[0]).join("; ");
    // 302 的响应体没人读：主动取消，释放这条连接
    await resp.body?.cancel().catch(() => undefined);
    if (!loc) break;
    resp = await fetch(new URL(loc, url).toString(), {
      method: "GET",
      redirect: "manual",
      headers: { accept: "*/*", ...(hlsJar ? { cookie: hlsJar } : {}) },
      signal: t.signal,
    });
  }
  // 响应头已到手：之后的响应体由调用方按客户端的速度转发，不再计时
  t.clear();
  // 200 响应也可能下发 hlsSession（刷新 jar）
  const finalSc = resp.headers.get("set-cookie");
  if (finalSc) hlsJar = finalSc.split(/,(?=[^;]+=)/).map((c) => c.split(";")[0]).join("; ");
  hlsJarAt = Date.now();
  return resp;
}

const hlsLog = new Logger("HlsProxy");

/** 把上游的响应体转发给客户端。上游中断 / 客户端提前断开都只影响这一条响应，绝不冒到进程级。 */
async function pipeBody(resp: Awaited<ReturnType<typeof fetch>>, res: Response): Promise<void> {
  if (!resp.body) {
    res.end();
    return;
  }
  const { Readable } = await import("stream");
  const upstream = Readable.fromWeb(resp.body as Parameters<typeof Readable.fromWeb>[0]);
  upstream.on("error", (e: NodeJS.ErrnoException) => {
    // 没人监听的 error 事件会让 Node 直接退出进程——曾因此被一个卡住的播放器把整站打挂
    if (e?.name !== "AbortError") {
      hlsLog.warn(`上游流中断 ${res.req?.originalUrl ?? ""}: ${e?.code ?? ""} ${e?.message ?? e}`);
    }
    // 响应头可能已经发出去了：只能截断这条响应，不能改写成错误码
    if (!res.destroyed) res.destroy();
  });
  // 客户端先断开：取消上游读取，别让这条转发一直挂着占资源
  res.on("close", () => {
    if (!res.writableEnded) upstream.destroy();
  });
  await new Promise<void>((resolve) => {
    upstream.on("end", resolve);
    upstream.on("close", resolve);
    upstream.on("error", resolve);
    upstream.pipe(res);
  });
}

function hlsProxy(target: string) {
  const base = target.replace(/\/+$/, "");
  return async (req: Request, res: Response): Promise<void> => {
    try {
      // 用完整路径（带 /hls 前缀）解析流路径名；上游地址仍用去掉挂载前缀后的 req.url
      const full = new URL(req.originalUrl, "http://local");
      const url = new URL(req.url, "http://local");
      const tok = full.searchParams.get("tok");
      const st = full.searchParams.get("st");
      const sb = full.searchParams.get("sb");
      // 凭据不往上游带（上游是本机 MediaMTX，不需要）
      url.searchParams.delete("tok");
      url.searchParams.delete("st");
      url.searchParams.delete("sb");
      const streamPath = streamPathOf(full.pathname);
      const isPlaylistReq = /\.m3u8$/i.test(full.pathname) || /\.m3u8$/i.test(url.pathname);
      let allowed = false;
      if (streamPath && isPlaylistReq) {
        // 播放列表必须用个人播放会话鉴权（CDN 不缓存，试看 / 付费拦截实时生效）
        allowed = !!tok && (await authorizeStreamPath(streamPath, tok));
      } else if (streamPath) {
        if (tok && (await authorizeStreamPath(streamPath, tok))) allowed = true;
        else if (verifyHlsSharedToken(streamPath, st, sb)) allowed = true;
      }
      if (!streamPath || !allowed) {
        if (!res.headersSent) {
          res.writeHead(403, { "content-type": "text/plain", "cache-control": "no-store" });
        }
        res.end("forbidden");
        return;
      }
      let resp = await upstreamHlsFetch(base + url.pathname + (url.search ? url.search : ""));
      // 会话失效（MediaMTX 回收后 cookie 过期）：清 jar 重走一遍
      if (resp.status === 401 && hlsJar) {
        hlsJar = "";
        resp = await upstreamHlsFetch(base + url.pathname + (url.search ? url.search : ""));
      }
      const out: Record<string, string> = {};
      resp.headers.forEach((v, k) => {
        // 逐跳头/压缩头/set-cookie 不透传（会话由服务端 jar 统一管理）
        if (["content-length", "content-encoding", "transfer-encoding", "connection", "set-cookie"].includes(k)) return;
        out[k] = v;
      });
      const contentType = resp.headers.get("content-type") ?? "";
      const isPlaylist =
        contentType.includes("mpegurl") || /\.m3u8$/i.test(url.pathname);
      if (isPlaylist) {
        // 播放列表：个人 tok 鉴权、不缓存；子播放列表继续带 tok，分片换成流级共享短时凭据
        out["cache-control"] = "no-store";
        const manifest = await resp.text();
        res.writeHead(resp.status, out);
        res.end(
          resp.ok && tok && streamPath
            ? injectHlsAuth(manifest, tok, streamPath)
            : manifest,
        );
        return;
      }
      // 分片 / 初始化段：URL 对同一路流的所有观众一致，允许 CDN 共享缓存（短 TTL）
      out["cache-control"] = resp.ok
        ? `public, max-age=${HLS_SEGMENT_CACHE_SECONDS}`
        : "no-store";
      res.writeHead(resp.status, out);
      await pipeBody(resp, res);
    } catch {
      if (!res.headersSent) res.writeHead(502, { "content-type": "text/plain" });
      res.end("hls upstream unavailable");
    }
  };
}

async function bootstrap(): Promise<void> {
  // rawBody: Stripe 等 Webhook 签名校验需要原始请求体
  const app = await NestFactory.create<NestExpressApplication>(AppModule, { rawBody: true });
  app.setGlobalPrefix("api");

  // ── M1：CORS 白名单（决策逻辑在 config/cors.ts，此处组装）──
  app.enableCors(buildCorsOptions());

  // 单端口一体化：/hls 反代（fetch 版）。挂载一次即可——
  // 重复挂载会让两个实例并发处理同一请求（响应竞争/覆盖，实测子索引 401 混乱）
  app.use("/hls", hlsProxy(config.hlsProxyTarget));

  // ── H4：维护模式全局门禁（放行登录/注册/健康/公开配置；超管放行）──
  app.use(maintenanceGuard());

  app.useGlobalFilters(new AllExceptionsFilter());
  app.useGlobalInterceptors(new TransformInterceptor());

  // gzip 压缩：JS/CSS/JSON 体积缩小 3-4 倍（HLS 媒体流已压缩，跳过）
  app.use(
    compression({
      filter: (req: Request, res: Response) =>
        !req.path.startsWith("/hls") && compression.filter(req, res),
    }),
  );

  // ── 域名导航页：导航域名（NAV_DOMAIN）的首页返回「首用 / 备用 / 收藏域名」，其余请求不受影响 ──
  app.use(navPageGuard());
  // 首次访问业务域名（浏览器还没有 7 天 Cookie）先 302 到导航页；从导航页带 dxgnav=1 点回来写 Cookie 放行
  app.use(firstVisitNavGuard());

  // 收款码图片目录：后台上传的支付二维码（/qr/current 302 到这里）
  const qrDir = path.resolve(process.cwd(), "apps/server/uploads/qr");
  fs.mkdirSync(qrDir, { recursive: true });
  app.useStaticAssets(qrDir, { prefix: "/uploads-qr" });

  // 瓜友圈配图：用户上传后由人工审核，通过后只有帖子接口返回地址（文件名随机不可枚举）
  const momentsDir = path.resolve(process.cwd(), "apps/server/uploads/moments");
  fs.mkdirSync(momentsDir, { recursive: true });
  app.useStaticAssets(momentsDir, {
    prefix: "/uploads-moments",
    setHeaders: (res: Response) => {
      res.setHeader("Cache-Control", "public, max-age=31536000, immutable");
      res.setHeader("X-Content-Type-Options", "nosniff");
    },
  });

  // 付款截图目录：用户提交收款码订单时上传的转账凭证。
  // 不公开静态托管（截图里有转账信息），后台通过 /api/admin/claim-shot/<文件名> 鉴权读取
  const claimShotDir = path.resolve(process.cwd(), "apps/server/uploads/claims");
  fs.mkdirSync(claimShotDir, { recursive: true });

  // 单端口一体化：托管前端构建产物 + SPA 回退（目录与「最新安装包」接口共用同一个常量）
  const webDist = WEB_DIST_DIR;
  const hasWeb = fs.existsSync(path.join(webDist, "index.html"));
  if (hasWeb) {
    app.useStaticAssets(webDist, {
      index: "index.html",
      setHeaders: (res: Response, filePath: string) => {
        // Vite 产物带内容哈希可永久缓存；index.html 实时校验以感知新版本
        if (filePath.includes(`${path.sep}assets${path.sep}`)) {
          res.setHeader("Cache-Control", "public, max-age=31536000, immutable");
        } else if (filePath.includes(`${path.sep}downloads${path.sep}`)) {
          // APK 文件名带版本号：允许浏览器 / CDN 缓存，否则 CDN 遵从 no-cache 每次都回源，
          // 大文件下载会被源站带宽卡死（同名重编后最多一天生效，急用可在 CDN 控制台刷新）
          res.setHeader("Cache-Control", "public, max-age=86400");
        } else {
          res.setHeader("Cache-Control", "no-cache");
        }
      },
    });
    app.use((req: Request, res: Response, next: NextFunction) => {
      const p = req.path;
      if (
        req.method !== "GET" ||
        p.startsWith("/api") ||
        p.startsWith("/socket.io") ||
        p.startsWith("/hls") ||
        path.extname(p) !== ""
      ) {
        next();
        return;
      }
      res.sendFile(path.join(webDist, "index.html"));
    });
  }

  // 优雅退出：容器停机时先停止接收新连接，让在途请求/WS 平滑收尾
  app.enableShutdownHooks();
  for (const sig of ["SIGTERM", "SIGINT"] as const) {
    process.on(sig, () => {
      // eslint-disable-next-line no-console
      console.log(`[server] ${sig} 收到，正在关闭…`);
      void app.close().then(() => process.exit(0));
    });
  }

  await app.listen(config.port, config.host);
  // eslint-disable-next-line no-console
  console.log(
    `大西瓜直播 server listening on http://${config.host}:${config.port}` +
      (hasWeb ? " (web + api)" : "/api (web dist not found, api only)"),
  );
}

void bootstrap();
