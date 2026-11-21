/**
 * TVBox 订阅内容解析：自动探测 TXT「名称,url」/ M3U #EXTINF / config.json 三种格式。
 * 容错约定：单条解析失败跳过不阻断；整体解析不出任何频道才算失败。
 * 全部纯函数（无 IO），单测直接喂样例文本。
 */

export interface ParsedChannel {
  name: string;
  url: string;
}

/** 频道名清洗：换行压空格、逗号替换（与出站 buildTxt 的 sanitizeChannelName 同口径） */
function cleanName(name: string): string {
  const cleaned = (name ?? "")
    .replace(/[\r\n]+/g, " ")
    .trim();
  return cleaned || "";
}

/** 是否像合法直播流/点播地址 */
function looksLikeUrl(u: string): boolean {
  return /^(https?|rtmps?|rsp|udp)?:\/\//i.test(u) || /^[a-z][a-z0-9+.-]*:\/\//i.test(u);
}

/** 抓取通用浏览器头：不少订阅源校验 Referer/UA，缺失直接 403/空响应 */
export function browserHeaders(): Record<string, string> {
  return {
    "User-Agent":
      "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Safari/537.36",
    Referer: "https://www.google.com/",
    Accept: "*/*",
  };
}

/** 带浏览器头抓取订阅文本（60s 超时；走 main.ts 注册的全局代理调度器，配置 HTTPS_PROXY 后自动生效；非 2xx 抛错由调用方转业务错误） */
export async function fetchSubscriptionText(subUrl: string): Promise<string> {
  const res = await fetch(subUrl, {
    headers: browserHeaders(),
    signal: AbortSignal.timeout(60_000),
    redirect: "follow",
  });
  if (!res.ok) {
    throw new Error(`订阅地址返回 HTTP ${res.status}`);
  }
  const text = await res.text();
  if (!text || !text.trim()) {
    throw new Error("订阅地址返回空内容");
  }
  return text;
}

/** TXT 格式：`分组名,#genre#` 分组行 + `频道名,频道名备选#url` 或 `频道名,url` 数据行 */
export function parseTxt(text: string): ParsedChannel[] {
  const out: ParsedChannel[] = [];
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#") || /,#genre#$/i.test(line)) continue;
    const idx = line.indexOf(",");
    if (idx <= 0) continue;
    const name = cleanName(line.slice(0, idx));
    const rest = line.slice(idx + 1).trim();
    if (!name || !rest) continue;
    // 「名称,别名1#http://…#别名2#http://…」多候选：取第一个 url
    const urlMatch = rest.match(/((?:https?|rtmps?|rsp|udp):\/\/[^\s#,]+)/i);
    const url = urlMatch?.[1];
    if (!url || !looksLikeUrl(url)) continue;
    out.push({ name, url });
  }
  return out;
}

/** M3U 格式：#EXTINF 行带频道名，其后的第一行非 # 行是地址 */
export function parseM3u(text: string): ParsedChannel[] {
  const out: ParsedChannel[] = [];
  const lines = text.split(/\r?\n/);
  let pendingName: string | null = null;
  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line) continue;
    if (line.toUpperCase().startsWith("#EXTINF")) {
      // 名称 = 最后一个逗号之后的内容：属性段（tvg-name/logo 等）可能含逗号，
      // 且部分源写作「#EXTINF:-1,tvg-id=...」(逗号紧跟 -1)，取首个逗号会把属性当名称
      const commaIdx = line.lastIndexOf(",");
      pendingName = commaIdx >= 0 ? cleanName(line.slice(commaIdx + 1)) : "";
      continue;
    }
    if (line.startsWith("#")) continue;
    if (pendingName !== null) {
      if (looksLikeUrl(line)) {
        out.push({ name: pendingName || "未命名频道", url: line });
      }
      pendingName = null;
    }
  }
  return out;
}

/** config.json 格式：{lives:[{name,url|urls[]|channels[]}]}，channels 可嵌套 {name,urls[]}，条目可内联「名称,url」 */
export function parseConfigJson(text: string): ParsedChannel[] {
  let cfg: unknown;
  try {
    cfg = JSON.parse(text);
  } catch {
    return [];
  }
  if (!cfg || typeof cfg !== "object") return [];
  const obj = cfg as Record<string, unknown>;

  const groups: unknown[] = Array.isArray(obj.lives)
    ? obj.lives
    : Array.isArray(obj.live)
      ? obj.live
      : Array.isArray(obj.urls)
        ? obj.urls
        : [];
  const out: ParsedChannel[] = [];

  /** 单条地址入库：内联「名称,url」拆名；纯 url 用组名兜底命名 */
  const pushEntry = (groupName: string, raw: string): void => {
    const url = raw.trim();
    if (!url) return;
    const commaIdx = url.indexOf(",");
    if (commaIdx > 0 && looksLikeUrl(url.slice(commaIdx + 1).trim())) {
      const name = cleanName(url.slice(0, commaIdx));
      if (name) out.push({ name, url: url.slice(commaIdx + 1).trim() });
    } else if (looksLikeUrl(url)) {
      out.push({ name: groupName || "未命名频道", url });
    }
  };

  for (const g of groups) {
    if (!g || typeof g !== "object") continue;
    const gg = g as Record<string, unknown>;
    const groupName = typeof gg.name === "string" ? gg.name : "";
    const entries: unknown[] = Array.isArray(gg.urls)
      ? gg.urls
      : Array.isArray(gg.channels)
        ? gg.channels
        : typeof gg.url === "string"
          ? [gg.url]
          : [];
    for (const u of entries) {
      if (typeof u === "string") {
        pushEntry(groupName, u);
      } else if (u && typeof u === "object") {
        // 嵌套频道对象：{name, urls:[…]}
        const uu = u as Record<string, unknown>;
        const subName = typeof uu.name === "string" ? uu.name : groupName;
        const subUrls: unknown[] = Array.isArray(uu.urls)
          ? uu.urls
          : typeof uu.url === "string"
            ? [uu.url]
            : [];
        for (const su of subUrls) {
          if (typeof su === "string") pushEntry(subName, su);
        }
      }
    }
  }
  return out;
}

/**
 * 自动探测并解析订阅文本：优先级 config.json（JSON 语法）> TXT > M3U。
 * 三种都试，取频道数最多且 >0 的结果（格式探测容错）。
 */
export function parseSubscription(text: string): { format: "txt" | "m3u" | "config_json"; channels: ParsedChannel[] } {
  const candidates: Array<{ format: "txt" | "m3u" | "config_json"; channels: ParsedChannel[] }> = [];

  const trimmed = text.trim();
  if (trimmed.startsWith("{") || trimmed.startsWith("[")) {
    candidates.push({ format: "config_json", channels: parseConfigJson(text) });
  }
  if (/^\s*#EXTM3U/im.test(text) || /#EXTINF/i.test(text)) {
    candidates.push({ format: "m3u", channels: parseM3u(text) });
  }
  candidates.push({ format: "txt", channels: parseTxt(text) });

  let best: { format: "txt" | "m3u" | "config_json"; channels: ParsedChannel[] } = {
    format: "txt",
    channels: [],
  };
  for (const c of candidates) {
    if (c.channels.length > best.channels.length) {
      best = { format: c.format, channels: c.channels };
    }
  }
  return best;
}
