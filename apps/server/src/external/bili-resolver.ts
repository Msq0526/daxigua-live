import { BizException } from "../common/errors";
import { ErrorCode } from "@starlive/shared";

/**
 * B站直播流解析器（Node 原生，无 Python 依赖）。
 * 输入：B站直播间号 / live.bilibili.com/{rid} / b23.tv 短链 / room 链接
 * 输出：可播 m3u8（B站官方 playUrl API，实测 2026-11 仍有效）
 */

const BILI_ROOM_RE = /^(\d{1,10})$/;
const BILI_LIVE_RE = /live\.bilibili\.com\/(?:h5\/)?(\d{1,10})/;
const BILI_SHORT_RE = /b23\.tv\/[\w\-]+/i;

function isBiliLike(input: string): boolean {
  return (
    BILI_ROOM_RE.test(input.trim()) ||
    BILI_LIVE_RE.test(input) ||
    BILI_SHORT_RE.test(input)
  );
}

/** 短链重定向 → 长链，取 room id */
async function expandShort(url: string): Promise<string> {
  const r = await fetch(url, {
    method: "HEAD",
    redirect: "follow",
    headers: { "User-Agent": "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7)" },
  });
  return r.url || url;
}

/** 取 B站 m3u8（playUrl API，quality=4 最高画质）；返回 {playbackUrl, roomId, title} */
export async function resolveBili(input: string): Promise<{
  playbackUrl: string;
  roomId: string;
  title?: string;
}> {
  let raw = input.trim();
  let roomId = "";

  const mShort = raw.match(BILI_SHORT_RE);
  if (mShort) {
    const long = await expandShort(mShort[0]);
    const m = long.match(BILI_LIVE_RE);
    if (!m) throw new BizException(ErrorCode.INVALID_AMOUNT, "B站短链未能解析出房间号");
    roomId = m[1];
  } else {
    const mNum = raw.match(BILI_ROOM_RE);
    const mLive = raw.match(BILI_LIVE_RE);
    roomId = (mNum?.[1] ?? mLive?.[1]) ?? "";
  }

  if (!roomId) {
    throw new BizException(ErrorCode.INVALID_AMOUNT, "无法识别 B站直播间（支持房间号或 live.bilibili.com/{rid} 链接）");
  }

  // 带签名/Referer 的官方 playUrl API（实测有效）
  const api = `https://api.live.bilibili.com/room/v1/Room/playUrl?cid=${roomId}&platform=h5&otype=json&quality=4`;
  let r: Response;
  try {
    r = await fetch(api, {
      headers: {
        "User-Agent":
          "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Safari/537.36",
        Referer: "https://live.bilibili.com",
        Accept: "application/json",
      },
    });
  } catch {
    throw new BizException(ErrorCode.INVALID_AMOUNT, "B站接口请求失败（网络异常）");
  }
  if (!r.ok) throw new BizException(ErrorCode.INVALID_AMOUNT, `B站接口返回 HTTP ${r.status}`);

  let j: { code?: number; message?: string; data?: { durl?: Array<{ url?: string; length?: number }>; title?: string } };
  try {
    j = (await r.json()) as typeof j;
  } catch {
    throw new BizException(ErrorCode.INVALID_AMOUNT, "B站接口返回非 JSON");
  }

  if (j.code !== 0) {
    throw new BizException(
      ErrorCode.INVALID_AMOUNT,
      j.code === 19002000 ? "该直播间不存在或已失效" : `B站接口错误：${j.message ?? j.code}`,
    );
  }
  const url = j.data?.durl?.find((d) => d.url)?.url;
  if (!url) {
    throw new BizException(ErrorCode.INVALID_AMOUNT, "该直播间当前未开播或无可播流");
  }
  return { playbackUrl: url, roomId, title: j.data?.title };
}

/** 判断输入是否 B站类（供 create/update 复用） */
export function isBiliInput(input: string): boolean {
  return isBiliLike(input);
}

/**
 * 统一的源地址预处理：
 * 输入可能是普通 m3u8/flv/rtmp，也可能是 B站房间号/链接。
 * 若为 B站输入 → 解析成真实 m3u8 返回；否则原样返回。
 */
export async function normalizeSourceUrl(sourceUrl: string): Promise<{
  sourceUrl: string;
  platform?: "bilibili";
  roomId?: string;
}> {
  const trimmed = sourceUrl.trim();
  if (/^(https?|rtmps?):\/\//i.test(trimmed)) {
    // 已是 URL：若为 B站直播间链接 → 解析成 m3u8；否则原样
    if (BILI_LIVE_RE.test(trimmed) || BILI_SHORT_RE.test(trimmed)) {
      const { playbackUrl, roomId } = await resolveBili(trimmed);
      return { sourceUrl: playbackUrl, platform: "bilibili", roomId };
    }
    return { sourceUrl: trimmed };
  }
  // 纯数字房间号（B站房间号）
  if (BILI_ROOM_RE.test(trimmed)) {
    const { playbackUrl, roomId } = await resolveBili(trimmed);
    return { sourceUrl: playbackUrl, platform: "bilibili", roomId };
  }
  return { sourceUrl: trimmed };
}
