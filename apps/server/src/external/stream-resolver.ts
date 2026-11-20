import crypto from "node:crypto";
import vm from "node:vm";
import { BizException } from "../common/errors";
import { ErrorCode } from "@starlive/shared";
import { normalizeSourceUrl as normalizeBiliSourceUrl } from "./bili-resolver";

/**
 * 多平台直播流解析器（虎牙 / 斗鱼 / 抖音）——Node 原生 fetch，无 Electron/webview/cookie 依赖。
 *
 * 移植自 yourown-live/src/main/stream-extractor.ts 的 extractHuya / extractDouyu / extractDouyin，
 * 去掉 Electron BrowserWindow / Session（斗鱼签名改用 node:vm 纯 JS 执行，抖音 ttwid 用原生 fetch 取）。
 * 输出与 bili-resolver 一致的 {sourceUrl, platform, roomId}，供 external.service 接入。
 *
 * 平台差异（无登录态下的可行性）：
 * - 虎牙：纯 fetch + 服务端反推 wsSecret 签名，无需 cookie，可行。
 * - 斗鱼：homeH5Enc 拿到的混淆脚本在 node:vm 里跑 ub98484234 签名，无需 cookie
 *   （dy_did 用固定兜底值，部分房间可能要求真实 did → 见注释），基本可行。
 * - 抖音：web/enter 接口需匿名 ttwid cookie（HEAD live.douyin.com 可取），纯 fetch 可行；
 *   但抖音风控严格（ticket-guard WAF），无浏览器 TLS/完整 cookie 时可能返回空体 →
 *   此时返回明确 error，调用方可重试或提示用户改直链。
 */

export type ExtPlatform = "huya" | "douyu" | "douyin";
export type SourcePlatform = "bilibili" | ExtPlatform;

export interface StreamOptionItem {
  id: string;
  label: string;
  active: boolean;
  locked?: boolean;
}

export interface DirectStreamResult {
  ok: boolean;
  platform: SourcePlatform;
  roomId: string;
  status: "live" | "offline" | "error";
  title?: string;
  anchorName?: string;
  flvUrl?: string;
  hlsUrl?: string;
  referer: string;
  qualities: StreamOptionItem[];
  lines: StreamOptionItem[];
  error?: string;
}

const DESKTOP_UA =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/136.0.0.0 Safari/537.36 Edg/136.0.0.0";
const MOBILE_UA =
  "Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Mobile/15E148 Safari/604.1";

const HUYA_CDN_LABELS: Record<string, string> = {
  AL: "阿里主线",
  TX: "腾讯主线",
  HW: "华为线路",
  HS: "火山主线",
  WS: "网宿线路",
  AL13: "阿里备线",
  TX15: "腾讯备线",
  HS24: "火山备线",
  HY: "虎牙自建",
};

const DOUYIN_QUALITY_LABELS: Record<string, string> = {
  origin: "原画",
  ORIGIN: "原画",
  uhd: "蓝光超清",
  FULL_HD1: "蓝光",
  hd: "超清",
  HD1: "超清",
  sd: "高清",
  SD1: "高清",
  ld: "标清",
  SD2: "标清",
  md: "流畅",
  ao: "仅音频",
};

const DOUYIN_QUALITY_ORDER = [
  "origin",
  "ORIGIN",
  "FULL_HD1",
  "uhd",
  "HD1",
  "hd",
  "SD1",
  "sd",
  "SD2",
  "ld",
  "md",
];

let cachedDouyinTtwid: { value: string; expiresAt: number } | null = null;
const huyaRidCache = new Map<string, string>();
const douyuRidCache = new Map<string, string>();

/* ---------------- 通用 fetch（带超时） ---------------- */

async function fetchWithTimeout(
  url: string,
  init: RequestInit = {},
  timeoutMs = 7000,
): Promise<Response> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await fetch(url, { ...init, signal: controller.signal });
  } finally {
    clearTimeout(timer);
  }
}

function md5(input: string): string {
  return crypto.createHash("md5").update(String(input)).digest("hex");
}

/* ---------------- 虎牙 ---------------- */

function buildHuyaAntiCode(
  streamName: string,
  rawAntiCode: string,
  ratioBitrate?: string,
): string {
  const params = new URLSearchParams(rawAntiCode.replace(/&amp;/g, "&"));
  const fmRaw = params.get("fm");
  const wsTime = Math.floor(Date.now() / 1000 + 21600).toString(16);
  const uid = String(1460000000000 + Math.floor(Math.random() * 99999999));
  const seqid = String(Number(uid) + Date.now());
  const ctype = params.get("ctype") || "huya_live";
  const t = params.get("t") || "100";
  const fs = params.get("fs") || "bgct";

  let wsSecret = params.get("wsSecret") || "";
  if (fmRaw) {
    let fmDecoded = fmRaw;
    try {
      fmDecoded = decodeURIComponent(fmRaw);
    } catch {
      fmDecoded = fmRaw;
    }
    const fm = Buffer.from(fmDecoded, "base64").toString("utf-8");
    const prefix = fm.split("_")[0];
    const ss = md5(`${seqid}|${ctype}|${t}`);
    wsSecret = md5(`${prefix}_${uid}_${streamName}_${ss}_${wsTime}`);
  }

  const out = new URLSearchParams({
    wsSecret,
    wsTime,
    seqid,
    ctype,
    ver: "1",
    fs,
    u: uid,
    t,
    sv: "2401090219",
    sdk_sid: String(Date.now()),
    codec: "264",
  });
  if (ratioBitrate && ratioBitrate !== "0") {
    out.set("ratio", ratioBitrate);
  }
  return out.toString();
}

async function resolveHuyaNumericRid(roomId: string): Promise<string> {
  if (/^\d+$/.test(roomId)) return roomId;
  const cached = huyaRidCache.get(roomId);
  if (cached) return cached;

  const resp = await fetchWithTimeout(`https://m.huya.com/${encodeURIComponent(roomId)}`, {
    headers: { "User-Agent": MOBILE_UA, Referer: "https://m.huya.com/" },
  });
  const html = await resp.text();
  const match =
    html.match(/"lProfileRoom"\s*:\s*(\d+)/) ||
    html.match(/"lp"\s*:\s*(\d+)/) ||
    html.match(/lProfileRoom["']?\s*[:=]\s*["']?(\d+)/);
  if (match?.[1]) {
    huyaRidCache.set(roomId, match[1]);
    return match[1];
  }
  return roomId;
}

/** 虎牙直播流解析（纯 fetch，无 cookie） */
export async function extractHuya(roomId: string): Promise<DirectStreamResult> {
  const referer = "https://www.huya.com/";
  const numericRid = await resolveHuyaNumericRid(roomId);

  const resp = await fetchWithTimeout(
    `https://mp.huya.com/cache.php?m=Live&do=profileRoom&roomid=${encodeURIComponent(numericRid)}`,
    {
      headers: {
        "User-Agent": MOBILE_UA,
        Referer: "https://m.huya.com/",
      },
    },
  );
  const json = (await resp.json()) as {
    status?: number;
    message?: string;
    data?: {
      liveStatus?: string;
      profileInfo?: { nick?: string };
      liveData?: { introduction?: string; nick?: string };
      stream?: {
        baseSteamInfoList?: Array<{
          sCdnType: string;
          sStreamName: string;
          sFlvUrl: string;
          sFlvUrlSuffix: string;
          sFlvAntiCode: string;
          sHlsUrl?: string;
          sHlsUrlSuffix?: string;
          sHlsAntiCode?: string;
        }>;
        flv?: {
          rateArray?: Array<{ iBitRate: number; sDisplayName: string }>;
        };
      };
    };
  };

  const data = json?.data;
  const title = data?.liveData?.introduction || data?.profileInfo?.nick;
  const anchorName = data?.profileInfo?.nick || data?.liveData?.nick;

  if (!data || data.liveStatus !== "ON") {
    return {
      ok: false,
      platform: "huya",
      roomId,
      status: "offline",
      title,
      anchorName,
      referer,
      qualities: [],
      lines: [],
      error: "主播暂未开播",
    };
  }

  const cdnList = (data.stream?.baseSteamInfoList || []).filter((c) =>
    Boolean(c.sFlvUrl || c.sHlsUrl),
  );
  if (cdnList.length === 0) {
    return {
      ok: false,
      platform: "huya",
      roomId,
      status: "error",
      title,
      anchorName,
      referer,
      qualities: [],
      lines: [],
      error: "未获取到虎牙直播流地址",
    };
  }

  const rateArray = data.stream?.flv?.rateArray || [];
  const rawQualities: Array<{ id: string; label: string }> = [{ id: "0", label: "原画" }];
  for (const r of rateArray) {
    const id = String(r.iBitRate);
    if (!rawQualities.some((q) => q.id === id)) {
      rawQualities.push({ id, label: r.sDisplayName || `${r.iBitRate}K` });
    }
  }

  // 无请求级 qualityId/lineId（external 源只取最高画质默认线路）：取第一个画质 + 第一个 CDN
  const selectedQualityId = rawQualities[0].id;
  const selectedCdn = cdnList[0];

  const flvAnti = buildHuyaAntiCode(
    selectedCdn.sStreamName,
    selectedCdn.sFlvAntiCode,
    selectedQualityId,
  );
  const flvUrl = `${selectedCdn.sFlvUrl.replace(/^http:/, "https:")}/${selectedCdn.sStreamName}.${selectedCdn.sFlvUrlSuffix}?${flvAnti}`;

  let hlsUrl: string | undefined;
  if (selectedCdn.sHlsUrl && selectedCdn.sHlsUrlSuffix && selectedCdn.sHlsAntiCode) {
    const hlsAnti = buildHuyaAntiCode(
      selectedCdn.sStreamName,
      selectedCdn.sHlsAntiCode,
      selectedQualityId,
    );
    hlsUrl = `${selectedCdn.sHlsUrl.replace(/^http:/, "https:")}/${selectedCdn.sStreamName}.${selectedCdn.sHlsUrlSuffix}?${hlsAnti}`;
  }

  const qualities: StreamOptionItem[] = rawQualities.map((q) => ({
    id: q.id,
    label: q.label,
    active: q.id === selectedQualityId,
  }));

  const seenCdns = new Set<string>();
  const lines: StreamOptionItem[] = [];
  for (const c of cdnList) {
    if (seenCdns.has(c.sCdnType)) continue;
    seenCdns.add(c.sCdnType);
    lines.push({
      id: c.sCdnType,
      label: HUYA_CDN_LABELS[c.sCdnType] || c.sCdnType,
      active: c.sCdnType === selectedCdn.sCdnType,
    });
  }

  return {
    ok: true,
    platform: "huya",
    roomId,
    status: "live",
    title,
    anchorName,
    flvUrl,
    hlsUrl,
    referer,
    qualities,
    lines,
  };
}

/* ---------------- 斗鱼 ---------------- */

interface DouyuBetardRoom {
  room_id?: number;
  room_name?: string;
  nickname?: string;
  show_status?: number;
  videoLoop?: number;
}

async function fetchDouyuBetard(
  rid: string,
  extraHeaders: Record<string, string> = {},
): Promise<DouyuBetardRoom | null> {
  try {
    const resp = await fetchWithTimeout(
      `https://www.douyu.com/betard/${encodeURIComponent(rid)}`,
      {
        headers: {
          "User-Agent": DESKTOP_UA,
          Referer: `https://www.douyu.com/${rid}`,
          ...extraHeaders,
        },
      },
      5500,
    );
    const text = await resp.text();
    if (!text.trim().startsWith("{")) return null;
    const json = JSON.parse(text) as { room?: DouyuBetardRoom };
    return json?.room?.room_id ? json.room : null;
  } catch {
    return null;
  }
}

async function resolveDouyuRealRid(rawRoomId: string): Promise<{
  rid: string;
  room?: DouyuBetardRoom | null;
}> {
  const clean = rawRoomId.trim();
  const cached = douyuRidCache.get(clean);
  if (cached) {
    const room = await fetchDouyuBetard(cached);
    return { rid: cached, room };
  }

  // 1. betard 直解（标准数字房间号如 9999 / 288016）
  const directRoom = await fetchDouyuBetard(clean);
  if (directRoom?.room_id) {
    const realRid = String(directRoom.room_id);
    douyuRidCache.set(clean, realRid);
    return { rid: realRid, room: directRoom };
  }

  // 2. m.douyu.com/{id} 兜底：解析短号/别名（728→12821 等）与 slug
  try {
    const mResp = await fetchWithTimeout(
      `https://m.douyu.com/${encodeURIComponent(clean)}`,
      {
        headers: {
          "User-Agent": MOBILE_UA,
          Referer: "https://m.douyu.com/",
        },
      },
      6500,
    );
    const html = await mResp.text();
    const match =
      html.match(/"rid"\s*:\s*(\d+)/) ||
      html.match(/room_id["']?\s*[:=]\s*["']?(\d+)/);
    if (match?.[1]) {
      const realRid = match[1];
      douyuRidCache.set(clean, realRid);
      const room = await fetchDouyuBetard(realRid);
      return { rid: realRid, room };
    }
  } catch {
    // 忽略移动页失败
  }

  return { rid: clean, room: null };
}

/**
 * 在 node:vm 沙箱内执行斗鱼混淆签名脚本（ub98484234）。
 * yourown-live 原实现优先用隐藏 BrowserWindow（真实浏览器 TLS），失败回落 node:vm；
 * 此处为纯 Node 后端，直接走 node:vm（CryptoJS.MD5 由 node:crypto 提供）。
 */
function runDouyuSignInVm(jsCode: string, rid: string, did: string, tt: number): string {
  const sandbox: Record<string, unknown> = {
    CryptoJS: {
      MD5: (s: unknown) => ({ toString: () => md5(String(s)) }),
    },
  };
  sandbox.window = sandbox;
  sandbox.self = sandbox;
  const script = `${jsCode};\nString(ub98484234(${JSON.stringify(rid)}, ${JSON.stringify(did)}, ${tt}));`;
  const res = vm.runInNewContext(script, sandbox, { timeout: 1500 });
  return String(res || "");
}

/** 斗鱼直播流解析（纯 fetch + node:vm 签名，无 Electron session） */
export async function extractDouyu(roomId: string): Promise<DirectStreamResult> {
  // 无 Electron session 可取的登录 cookie；did 用固定兜底值。部分房间要求真实 dy_did，
  // 此时 getH5Play 会返回非 0 error → 返回明确错误，由调用方提示改直链（不硬编造）。
  const cookieDid = "";

  const resolved = await resolveDouyuRealRid(roomId);
  const rid = resolved.rid;
  const referer = `https://www.douyu.com/${rid}`;
  const commonHeaders: Record<string, string> = {
    "User-Agent": DESKTOP_UA,
    Referer: referer,
  };

  const roomInfo = resolved.room ?? (await fetchDouyuBetard(rid));
  const title = roomInfo?.room_name;
  const anchorName = roomInfo?.nickname;

  if (roomInfo && roomInfo.show_status !== 1) {
    return {
      ok: false,
      platform: "douyu",
      roomId,
      status: "offline",
      title,
      anchorName,
      referer,
      qualities: [],
      lines: [],
      error: "主播暂未开播",
    };
  }

  const encRes = (await fetchWithTimeout(
    `https://www.douyu.com/swf_api/homeH5Enc?rids=${encodeURIComponent(rid)}`,
    { headers: commonHeaders },
  ).then((r) => r.json())) as { data?: Record<string, string> };

  const jsCode = encRes?.data?.[`room${rid}`];
  if (!jsCode) {
    return {
      ok: false,
      platform: "douyu",
      roomId,
      status: "error",
      title,
      anchorName,
      referer,
      qualities: [],
      lines: [],
      error: "未获取到斗鱼签名脚本",
    };
  }

  const did = cookieDid || "10000000000000000000000000001501";
  const tt = Math.floor(Date.now() / 1000);
  let signQuery: string;
  try {
    signQuery = runDouyuSignInVm(jsCode, rid, did, tt);
  } catch (err) {
    return {
      ok: false,
      platform: "douyu",
      roomId,
      status: "error",
      title,
      anchorName,
      referer,
      qualities: [],
      lines: [],
      error: `斗鱼签名执行失败：${err instanceof Error ? err.message : String(err)}`,
    };
  }

  const targetRate = "0"; // 最高画质（无请求级选择，external 源取默认）
  const targetCdn = "";
  const body = `${signQuery}&cdn=${encodeURIComponent(targetCdn)}&rate=${encodeURIComponent(targetRate)}&ver=Douyu_223061205&iar=0&ive=0&hevc=0&fa=0`;

  const playRes = (await fetchWithTimeout(
    `https://www.douyu.com/lapi/live/getH5Play/${rid}`,
    {
      method: "POST",
      headers: {
        ...commonHeaders,
        "Content-Type": "application/x-www-form-urlencoded",
      },
      body,
    },
  ).then((r) => r.json())) as {
    error?: number;
    msg?: string;
    data?: {
      rtmp_url?: string;
      rtmp_live?: string;
      rtmp_cdn?: string;
      rate?: number;
      multirates?: Array<{ name: string; rate: number }>;
      cdnsWithName?: Array<{ name: string; cdn: string }>;
    };
  };

  if (playRes?.error !== 0 || !playRes.data?.rtmp_url || !playRes.data?.rtmp_live) {
    const isOffline = playRes?.error === -5;
    return {
      ok: false,
      platform: "douyu",
      roomId,
      status: isOffline ? "offline" : "error",
      title,
      anchorName,
      referer,
      qualities: [],
      lines: [],
      error: playRes?.msg || "获取斗鱼直播流失败",
    };
  }

  const d = playRes.data;
  const flvUrl = `${d.rtmp_url}/${d.rtmp_live}`;

  const qualities: StreamOptionItem[] = (d.multirates || []).map((m) => ({
    id: String(m.rate),
    label: m.name,
    active: m.rate === d.rate,
  }));
  if (qualities.length > 0 && !qualities.some((q) => q.active)) {
    qualities[0].active = true;
  }

  const lines: StreamOptionItem[] = (d.cdnsWithName || []).map((c) => ({
    id: c.cdn,
    label: c.name || c.cdn,
    active: c.cdn === d.rtmp_cdn,
  }));

  return {
    ok: true,
    platform: "douyu",
    roomId,
    status: "live",
    title,
    anchorName,
    flvUrl,
    referer,
    qualities,
    lines,
  };
}

/* ---------------- 抖音 ---------------- */

async function fetchFreshAnonymousDouyinTtwid(): Promise<string> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 4500);
  try {
    const resp = await fetch("https://live.douyin.com/", {
      method: "HEAD",
      headers: { "User-Agent": DESKTOP_UA },
      signal: controller.signal,
    });
    let setCookies = resp.headers.getSetCookie ? resp.headers.getSetCookie() : [];
    let ttwid =
      setCookies.map((c) => c.split(";")[0]).find((pair) => pair.startsWith("ttwid=")) || "";
    if (!ttwid) {
      const getResp = await fetch("https://live.douyin.com/", {
        headers: { "User-Agent": DESKTOP_UA },
        signal: controller.signal,
      });
      setCookies = getResp.headers.getSetCookie ? getResp.headers.getSetCookie() : [];
      ttwid =
        setCookies.map((c) => c.split(";")[0]).find((pair) => pair.startsWith("ttwid=")) || "";
      void getResp.body?.cancel().catch(() => {});
    }
    if (ttwid) {
      cachedDouyinTtwid = { value: ttwid, expiresAt: Date.now() + 30 * 60 * 1000 };
    }
    return ttwid;
  } catch {
    return "";
  } finally {
    clearTimeout(timer);
  }
}

async function getDouyinCookieHeader(forceRefresh = false): Promise<string> {
  // 只用匿名 ttwid + __ac_nonce（绝不发登录态 cookie，否则 ticket-guard WAF 拒绝）
  const now = Date.now();
  let ttwid =
    !forceRefresh && cachedDouyinTtwid && now < cachedDouyinTtwid.expiresAt
      ? cachedDouyinTtwid.value
      : "";
  if (!ttwid) {
    ttwid = await fetchFreshAnonymousDouyinTtwid();
  }
  return ttwid ? `${ttwid}; __ac_nonce=0123407cc00a9e438deb4` : "__ac_nonce=0123407cc00a9e438deb4";
}

/** 抖音直播流解析（纯 fetch + 匿名 ttwid；风控时返回明确 error） */
export async function extractDouyin(roomId: string): Promise<DirectStreamResult> {
  const referer = `https://live.douyin.com/${roomId}`;
  const apiUrl =
    "https://live.douyin.com/webcast/room/web/enter/?aid=6383&app_name=douyin_web&live_id=1" +
    "&device_platform=web&language=zh-CN&enter_from=web_live&cookie_enabled=true" +
    "&screen_width=1920&screen_height=1080&browser_language=zh-CN&browser_platform=Win32" +
    `&browser_name=Edge&browser_version=136.0.0.0&web_rid=${encodeURIComponent(roomId)}`;

  type DouyinEnterResponse = {
    status_code?: number;
    data?: {
      user?: { nickname?: string };
      data?: Array<{
        status?: number;
        title?: string;
        stream_url?: {
          flv_pull_url?: Record<string, string>;
          hls_pull_url_map?: Record<string, string>;
          live_core_sdk_data?: {
            pull_data?: {
              stream_data?: string;
            };
          };
        };
      }>;
    };
  };

  const fetchEnterJson = async (forceRefresh: boolean): Promise<DouyinEnterResponse | null> => {
    const cookieHeader = await getDouyinCookieHeader(forceRefresh);
    const resp = await fetchWithTimeout(apiUrl, {
      headers: {
        "User-Agent": DESKTOP_UA,
        Referer: referer,
        Cookie: cookieHeader,
      },
    });
    const raw = (await resp.text()).trim();
    if (!raw || !raw.startsWith("{")) return null;
    try {
      const parsed = JSON.parse(raw) as DouyinEnterResponse;
      return parsed && typeof parsed === "object" ? parsed : null;
    } catch {
      return null;
    }
  };

  let json = await fetchEnterJson(false);
  if (!json?.data) {
    json = await fetchEnterJson(true);
  }
  if (!json?.data) {
    return {
      ok: false,
      platform: "douyin",
      roomId,
      status: "error",
      referer,
      qualities: [],
      lines: [],
      error: "抖音接口返回空或触发风控，可重试或改用直链",
    };
  }

  const room = json?.data?.data?.[0];
  const title = room?.title;
  const anchorName = json?.data?.user?.nickname;

  if (!room || room.status !== 2) {
    return {
      ok: false,
      platform: "douyin",
      roomId,
      status: "offline",
      title,
      anchorName,
      referer,
      qualities: [],
      lines: [],
      error: "主播暂未开播",
    };
  }

  const flvMap = new Map<string, string>();
  const hlsMap = new Map<string, string>();

  const sdkRaw = room.stream_url?.live_core_sdk_data?.pull_data?.stream_data;
  if (sdkRaw) {
    try {
      const parsed = JSON.parse(sdkRaw) as {
        data?: Record<string, { main?: { flv?: string; hls?: string } }>;
      };
      for (const [key, val] of Object.entries(parsed.data || {})) {
        if (key === "ao") continue;
        if (val?.main?.flv) flvMap.set(key, val.main.flv);
        if (val?.main?.hls) hlsMap.set(key, val.main.hls);
      }
    } catch {
      // 忽略 malformed stream_data
    }
  }

  if (flvMap.size === 0 && hlsMap.size === 0) {
    for (const [k, v] of Object.entries(room.stream_url?.flv_pull_url || {})) {
      if (v) flvMap.set(k, v);
    }
    for (const [k, v] of Object.entries(room.stream_url?.hls_pull_url_map || {})) {
      if (v) hlsMap.set(k, v);
    }
  }

  const allKeys = Array.from(new Set([...flvMap.keys(), ...hlsMap.keys()])).sort((a, b) => {
    const ia = DOUYIN_QUALITY_ORDER.indexOf(a);
    const ib = DOUYIN_QUALITY_ORDER.indexOf(b);
    return (ia === -1 ? 99 : ia) - (ib === -1 ? 99 : ib);
  });

  if (allKeys.length === 0) {
    return {
      ok: false,
      platform: "douyin",
      roomId,
      status: "error",
      title,
      anchorName,
      referer,
      qualities: [],
      lines: [],
      error: "未解析到抖音可用清晰度流",
    };
  }

  const selectedKey = allKeys[0]; // 最高画质（无请求级选择）

  const rawFlv = flvMap.get(selectedKey);
  const rawHls = hlsMap.get(selectedKey);

  const qualities: StreamOptionItem[] = allKeys.map((k) => ({
    id: k,
    label: DOUYIN_QUALITY_LABELS[k] || k,
    active: k === selectedKey,
  }));

  const lines: StreamOptionItem[] = [];
  if (rawFlv) {
    lines.push({ id: "flv", label: "极速 FLV", active: true });
  }
  if (rawHls) {
    lines.push({ id: "hls", label: "稳定 HLS", active: !rawFlv });
  }

  return {
    ok: true,
    platform: "douyin",
    roomId,
    status: "live",
    title,
    anchorName,
    flvUrl: rawFlv,
    hlsUrl: rawHls,
    referer: "https://live.douyin.com/",
    qualities,
    lines,
  };
}

/* ---------------- 多平台入口 ---------------- */

/** 输入识别平台 + 提取房间号；非新平台返回 null（回落 bili-resolver 路径） */
export function detectPlatformForTest(
  input: string,
): { platform: ExtPlatform; roomId: string } | null {
  return detectPlatform(input);
}

function detectPlatform(input: string): { platform: ExtPlatform; roomId: string } | null {
  const trimmed = input.trim();
  let host = "";
  let path = "";
  try {
    const u = new URL(trimmed);
    host = u.hostname.toLowerCase();
    path = u.pathname;
  } catch {
    return null; // 非 URL（纯房间号）不在此识别，避免与 B站数字房间号冲突
  }

  if (host === "huya.com" || host.endsWith(".huya.com")) {
    const m = path.match(/(\d{1,12})/);
    return m ? { platform: "huya", roomId: m[1] } : null;
  }
  if (host === "douyu.com" || host.endsWith(".douyu.com")) {
    // 房间号可能为数字或别名；取路径首段（去掉 v/、lol/ 等前缀）
    const seg = path.split("/").filter(Boolean);
    const rid = seg[seg.length - 1] || "";
    return rid ? { platform: "douyu", roomId: rid } : null;
  }
  if (host === "douyin.com" || host.endsWith(".douyin.com")) {
    // live.douyin.com/{web_rid}（数字）；非数字（如首页/推荐）不识别
    const seg = path.split("/").filter(Boolean);
    const rid = seg[seg.length - 1] || "";
    return /^\d+$/.test(rid) ? { platform: "douyin", roomId: rid } : null;
  }
  return null;
}

/** 最终播放地址（优先 HLS 若可用，否则 FLV；供 startPull 使用） */
function pickPlaybackUrl(r: DirectStreamResult): string | undefined {
  if (r.ok) {
    return r.hlsUrl || r.flvUrl;
  }
  return undefined;
}

export const PLATFORM_REFERER: Record<ExtPlatform, string> = {
  huya: "https://www.huya.com/",
  douyu: "https://www.douyu.com/",
  douyin: "https://live.douyin.com/",
};

/** 该平台是否必须转码（带 B 帧 → MediaMTX HLS muxer 会报 DTS 重排错误） */
export function needsTranscode(platform?: SourcePlatform): boolean {
  // B站/抖音带 B 帧，必须转码；虎牙/斗鱼先试 -c copy，运行期 DTS 报错再升级转码
  return platform === "bilibili" || platform === "douyin";
}

/**
 * 统一多平台源地址解析：识别 huya/douyu/douyin 链接 → 实时解析成最终可播地址。
 * 其余（普通 URL / B站房间号/链接 / 纯数字）回落 bili-resolver（B站路径不变）。
 * 失败抛 BizException（与 bili-resolver 语义一致）。
 */
export async function normalizeSourceUrl(sourceUrl: string): Promise<{
  sourceUrl: string;
  platform?: SourcePlatform;
  roomId?: string;
  referer?: string;
}> {
  const detected = detectPlatform(sourceUrl);
  if (detected) {
    let result: DirectStreamResult;
    try {
      switch (detected.platform) {
        case "huya":
          result = await extractHuya(detected.roomId);
          break;
        case "douyu":
          result = await extractDouyu(detected.roomId);
          break;
        case "douyin":
          result = await extractDouyin(detected.roomId);
          break;
      }
    } catch (err) {
      throw new BizException(
        ErrorCode.INVALID_AMOUNT,
        `${detected.platform}解析失败：${err instanceof Error ? err.message : String(err)}`,
      );
    }
    const playback = pickPlaybackUrl(result);
    if (!result.ok || !playback) {
      throw new BizException(
        ErrorCode.INVALID_AMOUNT,
        result.error || `${detected.platform} 未获取到可用播放地址（可能未开播或风控）`,
      );
    }
    return {
      sourceUrl: playback,
      platform: detected.platform,
      roomId: detected.roomId,
      referer: PLATFORM_REFERER[detected.platform],
    };
  }
  // 回落 bili-resolver（B站房间号/链接/普通 URL 原样）
  return normalizeBiliSourceUrl(sourceUrl);
}

/** 判断输入是否 huya/douyu/douyin 平台（供 create/update 复用，不实际抓流） */
export function isExtPlatformInput(input: string): boolean {
  return detectPlatform(input) !== null;
}
