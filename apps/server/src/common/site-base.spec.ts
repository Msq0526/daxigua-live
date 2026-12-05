import { describe, expect, it } from "vitest";
import { withRequestHost } from "./site-base";

/**
 * 站内资源（上传的视频、封面）的完整地址按「这次请求访问的主机」拼：用户可能是走备用域名 / IP 进来的。
 * 只测纯函数 withRequestHost：协议沿用配置的站点地址，主机换成请求的 Host 头。
 */
describe("withRequestHost：站点地址的主机换成这次请求访问的主机", () => {
  const BASE = "https://live.example.com";

  it("和配置是同一个主机：原样返回（去掉结尾斜杠，大小写不敏感）", () => {
    expect(withRequestHost(BASE, "live.example.com")).toBe(BASE);
    expect(withRequestHost(`${BASE}/`, "live.example.com")).toBe(BASE);
    expect(withRequestHost(BASE, "LIVE.EXAMPLE.COM")).toBe(BASE);
    expect(withRequestHost("  https://live.example.com/  ", "live.example.com")).toBe(BASE);
    expect(withRequestHost(BASE, "live.example.com:443")).toBe(BASE);
  });

  it("主机名和配置的是同一个，只是请求里没带端口（nginx 的 $host 不带端口）：沿用配置的地址（端口以配置为准）", () => {
    expect(withRequestHost("https://live.example.com:8443", "live.example.com")).toBe("https://live.example.com:8443");
    expect(withRequestHost("http://192.168.1.10:8080/site", "192.168.1.10")).toBe("http://192.168.1.10:8080/site");
    expect(withRequestHost("https://[2001:db8::1]:8443", "[2001:db8::1]")).toBe("https://[2001:db8::1]:8443");
  });

  it("备用域名 / IP / 带端口 / IPv6：主机换掉，协议不动", () => {
    expect(withRequestHost(BASE, "backup.example.com")).toBe("https://backup.example.com");
    expect(withRequestHost(BASE, "backup.example.com:8443")).toBe("https://backup.example.com:8443");
    expect(withRequestHost("http://192.168.1.10:8080", "10.0.0.8:9000")).toBe("http://10.0.0.8:9000");
    expect(withRequestHost(BASE, "[2001:db8::1]:8443")).toBe("https://[2001:db8::1]:8443");
    expect(withRequestHost(BASE, "[2001:db8::1]")).toBe("https://[2001:db8::1]");
    expect(withRequestHost(BASE, "  backup.example.com  ")).toBe("https://backup.example.com");
  });

  it("没带方括号的 IPv6 字面量（浏览器发出的 Host 头不会这样写）：认不出，沿用配置的站点地址", () => {
    for (const host of ["2001:db8::1", "fe80::1%eth0", "2001:db8::1:8443"]) expect(withRequestHost(BASE, host), host).toBe(BASE);
  });

  it("配置的站点地址带子路径：只换主机，路径保留", () => {
    expect(withRequestHost("https://live.example.com/site/", "backup.example.com")).toBe("https://backup.example.com/site");
  });

  it("请求的主机是 localhost / 回环 / 0.0.0.0 / 容器内部名字：沿用配置的站点地址（本机内部调用、代理没透传）", () => {
    const hosts = [
      "localhost",
      "localhost:3000",
      "app.localhost",
      "127.0.0.1",
      "127.0.0.1:3000",
      "::1",
      "[::1]",
      "[::1]:3000",
      "::",
      "[::]",
      "0.0.0.0",
      "0.0.0.0:3000",
      "app",
      "app:3000",
      "caddy",
      "mysql.internal",
      "evil.internal:8080",
      "2130706433",
      ":3000",
    ];
    for (const host of hosts) expect(withRequestHost(BASE, host), host).toBe(BASE);
  });

  it("Host 头是空的 / 带非法字符的 / 超长的：沿用配置的站点地址", () => {
    const hosts = [undefined, null, "", "   ", "a b", "evil.com\r\nx", "evil.com/x", "https://evil.com", "evil.com?x", "中.com", "x".repeat(300)];
    for (const host of hosts) expect(withRequestHost(BASE, host), String(host)).toBe(BASE);
  });

  it("配置的站点地址为空 / 不是 http(s) 地址：原样返回，由调用方兜底", () => {
    expect(withRequestHost("", "backup.example.com")).toBe("");
    expect(withRequestHost(undefined, "backup.example.com")).toBe("");
    expect(withRequestHost("not-a-url", "backup.example.com")).toBe("not-a-url");
    expect(withRequestHost("ftp://live.example.com", "backup.example.com")).toBe("ftp://live.example.com");
  });
});
