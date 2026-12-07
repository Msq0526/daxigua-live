import { useEffect, useMemo, useState } from "react";

/** 从 Mux 播放地址推导实时截帧封面（image.mux.com，直播中返回最近画面） */
function muxCover(playbackUrl?: string): string | null {
  const m = playbackUrl?.match(/^https:\/\/stream\.mux\.com\/([^./]+)\.m3u8/);
  return m ? `https://image.mux.com/${m[1]}/thumbnail.webp?width=640` : null;
}

/** 加载失败后的重试间隔：封面可能还没截好（开播几秒内） */
const RETRY_MS = [1500, 4000, 8000, 15000, 30000];

/**
 * 直播卡片封面：Mux 房间用官方实时截帧，自建房间走服务端的封面接口。
 * 一场直播的封面服务端只截一两张、之后不变，所以地址不带时间戳——浏览器缓存得住，
 * 不用每轮列表轮询都重新下载。没截好（404）会隔几秒再试，试完还不行回退占位图。
 */
export default function LiveThumb({
  roomId,
  playbackUrl,
  live = true,
}: {
  roomId?: string;
  playbackUrl?: string;
  live?: boolean;
}) {
  // 0 = 还没失败过；之后每失败一次加 1，用来换个地址绕开失败缓存
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    setAttempt(0);
  }, [roomId]);

  const failed = attempt > RETRY_MS.length;
  const cover = useMemo(() => {
    if (!live) return null;
    const mux = muxCover(playbackUrl);
    if (mux) return mux;
    if (!roomId) return null;
    const retry = attempt > 0 ? `&r=${attempt}` : "";
    return `/api/room/thumbnail?roomId=${encodeURIComponent(roomId)}${retry}`;
  }, [roomId, playbackUrl, live, attempt]);

  useEffect(() => {
    if (attempt === 0 || failed) return;
    const t = setTimeout(() => setAttempt((n) => n + 1), RETRY_MS[attempt - 1]);
    return () => clearTimeout(t);
  }, [attempt, failed]);

  return (
    <div className="live-thumb">
      {cover && !failed ? (
        <img src={cover} alt="" loading="lazy" onError={() => setAttempt((n) => n + 1)} />
      ) : (
        <span style={{ fontSize: 34 }}>{live ? "🎥" : "📺"}</span>
      )}
    </div>
  );
}
