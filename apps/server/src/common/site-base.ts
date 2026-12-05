import type { Request } from "express";
import { getAppBaseUrl } from "./runtime-config";

/**
 * 站内资源（上传的视频、封面）的完整地址该用哪个「站点地址」：
 *   协议沿用后台配置的「站点对外地址」；用户不是从配置的那个主机名进来的（备用域名 / IP），主机换成他这次实际访问的。
 *
 * 为什么不直接用配置的地址：用户可能是通过备用域名 / IP 进来的（主域名打不开时 App 会自动切到备用域名），
 * 按主域名生成的播放地址和封面图在他那里就加载不了。网页播放器和 App 拿到的必须是完整地址
 * （App 直接把接口返回的地址交给播放器 / 图片组件），所以只能在服务端按「他这次访问用的主机」拼。
 * - 主机只认 Host 头（与站点其余部分取地址的方式一致，不读 X-Forwarded-Host）：Caddy / nginx 都会透传。
 * - 请求的主机名和配置的是同一个（只是端口写法不同，比如 nginx 的 $host 不带端口）：沿用配置的地址。
 * - 请求的主机是 localhost / 回环 / 容器之间的内部名字时（代理没透传，或者本机内部调用）：沿用配置的站点地址。
 * - 配置的站点地址不是合法的 http(s) 地址：原样返回，由调用方兜底。
 */
export async function siteBaseForRequest(req: Pick<Request, "headers">): Promise<string> {
  return withRequestHost(await getAppBaseUrl(), req.headers.host);
}

/** 把站点地址的主机换成请求的主机；不该换（同一个主机名、主机不像用户会用的地址）就原样返回 */
export function withRequestHost(base: string, hostHeader: unknown): string {
  const origin = String(base ?? "").trim().replace(/\/+$/, "");
  const host = String(hostHeader ?? "").trim().toLowerCase();
  if (!isClientHost(host) || hostNameOf(host) === originHostName(origin)) return origin;
  return origin.replace(/^(https?:\/\/)[^/?#]+/i, `$1${host}`);
}

/** 站点地址里的主机名（https://a.b:8443 → a.b）；地址不合法返回空串 */
function originHostName(origin: string): string {
  const m = /^https?:\/\/([^/?#]+)/i.exec(origin);
  return m ? hostNameOf(m[1].toLowerCase()) : "";
}

/**
 * 主机名（去掉端口）：域名 / IPv4 是 name[:port]，IPv6 字面量是 [addr][:port]（浏览器发出的 Host 头一定带方括号）。
 * 认不出返回空串（没带方括号的 IPv6、空的、带其它符号的）。
 */
function hostNameOf(host: string): string {
  const m = /^\[([^\]]+)\](?::\d{1,5})?$/.exec(host) ?? /^([a-z0-9.\-]+)(?::\d{1,5})?$/.exec(host);
  return m?.[1] ?? "";
}

/**
 * 请求的主机是不是「用户地址栏里会出现的地址」：域名（带点）、公网或局域网 IP、IPv6，都可以带端口。
 * 排除：空的 / 带非法字符的、localhost、回环、0.0.0.0、*.internal，以及只有一段的内部名字（app / mysql / caddy）。
 */
function isClientHost(host: string): boolean {
  if (!host || host.length > 255 || !/^[a-z0-9.\-:\[\]]+$/.test(host)) return false;
  const name = hostNameOf(host);
  if (!name) return false;
  if (
    name === "localhost" ||
    name.endsWith(".localhost") ||
    name.endsWith(".internal") ||
    name === "0.0.0.0" ||
    name === "::" ||
    name === "::1" ||
    /^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(name)
  ) {
    return false;
  }
  return name.includes(".") || name.includes(":");
}
