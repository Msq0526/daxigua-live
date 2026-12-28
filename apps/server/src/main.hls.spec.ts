import { afterEach, describe, expect, it, vi } from "vitest";
import { hlsProxy } from "./main";
import { HLS_SEGMENT_CACHE_SECONDS, hlsSharedToken } from "./common/hls-cdn";

// main.ts 入口会 import AppModule（数据库 / Redis 等重依赖）；这里只测 /hls 转发中间件
vi.mock("./app.module", () => ({ AppModule: class {} }));

interface CapturedResponse {
  status: number;
  headers: Record<string, string>;
  body?: Buffer;
  headersSent: boolean;
  writeHead(status: number, headers?: Record<string, string>): CapturedResponse;
  end(chunk?: Buffer): CapturedResponse;
}

function makeRes(): CapturedResponse {
  const res: CapturedResponse = {
    status: 0,
    headers: {},
    headersSent: false,
    writeHead(status, headers) {
      res.status = status;
      res.headers = { ...(headers ?? {}) };
      res.headersSent = true;
      return res;
    },
    end(chunk) {
      if (chunk) res.body = chunk;
      res.headersSent = true;
      return res;
    },
  };
  return res;
}

describe("hlsProxy 分片响应", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it("上游是 chunked（无 Content-Length）时，Node 侧整段读出并补上 Content-Length", async () => {
    const streamPath = "live";
    const { st, sb } = hlsSharedToken(streamPath);
    const query = `st=${encodeURIComponent(st)}&sb=${encodeURIComponent(sb)}`;
    const req = {
      // 模拟 express 挂载 /hls 后的 req：originalUrl 带挂载前缀，url 不带
      originalUrl: `/hls/${streamPath}/seg0.mp4?${query}`,
      url: `/${streamPath}/seg0.mp4?${query}`,
    };
    const res = makeRes();

    const segment = Buffer.alloc(64 * 1024, 7);
    const calledUrls: string[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string | URL) => {
        calledUrls.push(String(url));
        // 用 ReadableStream 模拟 MediaMTX 的 chunked 响应：没有 Content-Length
        const body = new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(new Uint8Array(segment.subarray(0, 1000)));
            controller.enqueue(new Uint8Array(segment.subarray(1000)));
            controller.close();
          },
        });
        return new Response(body, {
          status: 200,
          headers: { "content-type": "video/mp4" },
        });
      }),
    );

    await hlsProxy("http://upstream.test/")(req as never, res as never);

    // 凭据不往上游带
    expect(calledUrls).toEqual(["http://upstream.test/live/seg0.mp4"]);
    expect(res.status).toBe(200);
    // 关键：完整缓冲后补上长度，去掉 chunked 传输方式，CDN 才会入缓存
    expect(res.headers["content-length"]).toBe(String(segment.length));
    expect(res.headers["transfer-encoding"]).toBeUndefined();
    // 分片仍是可共享缓存
    expect(res.headers["cache-control"]).toBe(`public, max-age=${HLS_SEGMENT_CACHE_SECONDS}`);
    expect(res.headers["content-type"]).toBe("video/mp4");
    expect(res.body?.equals(segment)).toBe(true);
  });
});
