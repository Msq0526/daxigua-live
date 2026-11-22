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
import { config } from "./config/config";
import { buildCorsOptions } from "./config/cors";
import { EnvHttpProxyAgent, setGlobalDispatcher } from "undici";

// 出站代理（可选）：设置 HTTP_PROXY / HTTPS_PROXY 环境变量后，服务端全部出站 fetch
// （订阅拉取、探活、平台遍历/解析）自动走代理；NO_PROXY 用于排除回环/内网地址。
// 未配置代理变量时 EnvHttpProxyAgent 行为等同直连，不影响默认部署。
// 注意：必须放在 config 模块求值之后——.env 由 config.ts 顶部的 dotenv/config 灌入。
// 诊断实验：临时禁用全局 undici dispatcher，验证 http.request 挂起是否与它相关
// setGlobalDispatcher(new EnvHttpProxyAgent());

/**
 * /hls 反向代理到 MediaMTX（fetch 实现）。
 * 挂起史：node:http 版本在本进程内对 MediaMTX 的请求「连接建立但应用层无响应」
 * （独立进程同请求 5ms 正常；dispatcher/agent/IPv4 均已排除）——换 undici fetch
 * （同进程 fetch 实测正常）后问题消失。
 * MediaMTX v1.21+ 的 HLS cookieCheck（302+Set-Cookie）在服务端消化（最多跟 3 跳），
 * 对浏览器/hls.js/健康探测/生产 HTTP 部署全部透明。
 */
/**
 * /hls 反向代理到 MediaMTX（fetch 实现 + 服务端 cookie jar）。
 * MediaMTX v1.21+ 的 HLS 有两级 cookie：
 *   1) 首次请求 302 + Set-Cookie: cookieCheck=…（证明客户端能存 cookie）；
 *   2) 带 cookieCheck 拉 master 时响应 Set-Cookie: hlsSession=…（真正的会话），
 *      后续子索引/分片必须带 hlsSession，否则 401 "session not found"。
 * 反代在服务端维护 cookie jar（同一 MediaMTX 的所有观众共享一个 HLS 会话，
 * 媒体流无个性化），对浏览器/hls.js/健康探测/生产 HTTP 部署完全透明。
 * 会话失效（MediaMTX 超时回收）时自动重走 302 流程刷新。
 */
let hlsJar = ""; // cookie jar（服务端统一会话；进程级缓存）
let hlsJarAt = 0;

// 返回类型推断为 undici 的 fetch Response（不显式标注——`Response` 名字在本模块
// 被 express 的 type import 遮蔽，标注会错误绑定到 express Response）
async function upstreamHlsFetch(url: string) {
  const headers: Record<string, string> = { accept: "*/*" };
  if (hlsJar) headers.cookie = hlsJar;
  let resp = await fetch(url, {
    method: "GET",
    redirect: "manual",
    headers,
    signal: AbortSignal.timeout(30000),
  });
  // 跟随 cookieCheck 302（最多 3 跳），沿途收集全部 Set-Cookie
  for (let hop = 0; resp.status === 302 && hop < 3; hop++) {
    const sc = resp.headers.get("set-cookie");
    const loc = resp.headers.get("location");
    if (sc) hlsJar = sc.split(/,(?=[^;]+=)/).map((c) => c.split(";")[0]).join("; ");
    if (!loc) break;
    resp = await fetch(new URL(loc, url).toString(), {
      method: "GET",
      redirect: "manual",
      headers: { accept: "*/*", ...(hlsJar ? { cookie: hlsJar } : {}) },
      signal: AbortSignal.timeout(30000),
    });
  }
  // 200 响应也可能下发 hlsSession（刷新 jar）
  const finalSc = resp.headers.get("set-cookie");
  if (finalSc) hlsJar = finalSc.split(/,(?=[^;]+=)/).map((c) => c.split(";")[0]).join("; ");
  hlsJarAt = Date.now();
  return resp;
}

function hlsProxy(target: string) {
  const base = target.replace(/\/+$/, "");
  return async (req: Request, res: Response): Promise<void> => {
    const upstream = base + req.url;
    try {
      let resp = await upstreamHlsFetch(upstream);
      // 会话失效（MediaMTX 回收后 cookie 过期）：清 jar 重走一遍
      if (resp.status === 401 && hlsJar) {
        hlsJar = "";
        resp = await upstreamHlsFetch(upstream);
      }
      const out: Record<string, string> = {};
      resp.headers.forEach((v, k) => {
        // 逐跳头/压缩头/set-cookie 不透传（会话由服务端 jar 统一管理）
        if (["content-length", "content-encoding", "transfer-encoding", "connection", "set-cookie"].includes(k)) return;
        out[k] = v;
      });
      res.writeHead(resp.status, out);
      if (resp.body) {
        const { Readable } = await import("stream");
        Readable.fromWeb(resp.body as Parameters<typeof Readable.fromWeb>[0]).pipe(res);
      } else {
        res.end();
      }
    } catch (e) {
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

  // 收款码图片目录：后台上传的支付二维码（/qr/current 302 到这里）
  const qrDir = path.resolve(process.cwd(), "apps/server/uploads/qr");
  fs.mkdirSync(qrDir, { recursive: true });
  app.useStaticAssets(qrDir, { prefix: "/uploads-qr" });

  // 单端口一体化：托管前端构建产物 + SPA 回退
  const webDist = config.webDist || path.resolve(__dirname, "../../web/dist");
  const hasWeb = fs.existsSync(path.join(webDist, "index.html"));
  if (hasWeb) {
    app.useStaticAssets(webDist, {
      index: "index.html",
      setHeaders: (res: Response, filePath: string) => {
        // Vite 产物带内容哈希可永久缓存；index.html 实时校验以感知新版本
        if (filePath.includes(`${path.sep}assets${path.sep}`)) {
          res.setHeader("Cache-Control", "public, max-age=31536000, immutable");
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
