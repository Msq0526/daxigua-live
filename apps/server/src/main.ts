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
setGlobalDispatcher(new EnvHttpProxyAgent());

/** /hls 反向代理到 MediaMTX（单端口部署，路径原样透传，与 Vite 代理行为一致） */
function hlsProxy(target: string) {
  const base = new URL(target);
  const isHttps = base.protocol === "https:";
  const client = isHttps ? https : http;
  // 长连接复用：HLS 每几秒拉一次分片，避免每个分片都重新 TCP 握手
  const agent = isHttps
    ? new https.Agent({ keepAlive: true, maxSockets: 128 })
    : new http.Agent({ keepAlive: true, maxSockets: 128 });
  return (req: Request, res: Response): void => {
    const proxyReq = client.request(
      {
        agent,
        hostname: base.hostname,
        port: base.port || (isHttps ? 443 : 80),
        // P0 修复：这里必须用 req.url（已剥掉 app.use("/hls") 挂载前缀）。
        // 用 originalUrl 会把 /hls 原样转发给 MediaMTX，导致它去找名为 "hls/<key>" 的路径 -> 404
        path: req.url,
        method: req.method,
        headers: { ...req.headers, host: base.host },
      },
      (proxyRes) => {
        // MediaMTX v1.21+ 的 HLS cookieCheck：首次请求 302 + Set-Cookie(cookieCheck=…)，
        // 要求客户端带 cookie 重试才返回 m3u8/分片。浏览器在 http://localhost 下可自动处理
        // （Secure cookie 豁免），但 HTTP 非本机部署与程序化探测会 302 循环失败。
        // 反代在服务端消化：检测到 302+Set-Cookie 时自动带 cookie 重试一次，最终响应透传，
        // 对所有客户端（浏览器/hls.js/健康探测/生产 HTTP 部署）透明。
        const setCookies = proxyRes.headers["set-cookie"];
        if (proxyRes.statusCode === 302 && setCookies?.length) {
          const cookie = setCookies.map((c) => c.split(";")[0]).join("; ");
          const loc = proxyRes.headers.location;
          const retryPath = loc && !/^https?:\/\//i.test(loc) ? loc : undefined;
          if (retryPath) {
            const retryReq = client.request(
              {
                agent,
                hostname: base.hostname,
                port: base.port || (isHttps ? 443 : 80),
                path: retryPath,
                method: req.method,
                headers: { ...req.headers, host: base.host, cookie },
              },
              (retryRes) => {
                res.writeHead(retryRes.statusCode ?? 502, retryRes.headers);
                retryRes.pipe(res);
              },
            );
            retryReq.on("error", () => {
              if (!res.headersSent) res.status(502);
              res.end("hls upstream unavailable");
            });
            return;
          }
        }
        res.writeHead(proxyRes.statusCode ?? 502, proxyRes.headers);
        proxyRes.pipe(res);
      },
    );
    proxyReq.on("error", () => {
      if (!res.headersSent) res.status(502);
      res.end("hls upstream unavailable");
    });
    req.pipe(proxyReq);
  };
}

async function bootstrap(): Promise<void> {
  // rawBody: Stripe 等 Webhook 签名校验需要原始请求体
  const app = await NestFactory.create<NestExpressApplication>(AppModule, { rawBody: true });
  app.setGlobalPrefix("api");

  // ── M1：CORS 白名单（决策逻辑在 config/cors.ts，此处组装）──
  app.enableCors(buildCorsOptions());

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

  // 单端口一体化：/hls 转发到 MediaMTX
  app.use("/hls", hlsProxy(config.hlsProxyTarget));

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
