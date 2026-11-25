import { describe, expect, it } from "vitest";
import { parseBackupDomains } from "../common/config-store";

/**
 * 后台「App 备用域名」的解析：客户端地址表只用 http(s) 源地址，
 * 任何非法条目都必须被丢掉（否则 App 会拿一个永远连不上的地址做故障切换）。
 */
describe("parseBackupDomains：备用域名解析", () => {
  it("英文/中文逗号、空格、换行都能分隔", () => {
    expect(parseBackupDomains("https://a.com,https://b.com，https://c.com https://d.com\nhttps://e.com")).toEqual([
      "https://a.com",
      "https://b.com",
      "https://c.com",
      "https://d.com",
      "https://e.com",
    ]);
  });

  it("省略协议默认补 https", () => {
    expect(parseBackupDomains("backup.example.com:8443")).toEqual(["https://backup.example.com:8443"]);
  });

  it("只保留协议 + 主机 + 端口（去掉路径 / 查询串 / 账号信息）", () => {
    expect(parseBackupDomains("https://user:pass@a.com:9443/path?x=1#h")).toEqual(["https://a.com:9443"]);
  });

  it("去重（同一个域名不同路径算一个）", () => {
    expect(parseBackupDomains("https://a.com/x,https://a.com/y,a.com")).toEqual(["https://a.com"]);
  });

  it("非法条目与空值被丢掉", () => {
    expect(parseBackupDomains("not a domain, https://ok.com, ://bad, ftp://files.example.com")).toEqual([
      "https://ok.com",
    ]);
    expect(parseBackupDomains("")).toEqual([]);
    expect(parseBackupDomains(undefined)).toEqual([]);
    expect(parseBackupDomains(null)).toEqual([]);
  });
});
