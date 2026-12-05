/**
 * 播放凭据（playSid）：流地址鉴权用，对应服务端 common/play-session.ts。
 *
 * 观众进房（/room/get）或观看心跳（/watch/heartbeat）时拿到 playSid，
 * 之后每个拉流地址都要带上 ?tok=<playSid>：/hls 反代与 MediaMTX 的 WHEP 鉴权都校验它。
 * 服务端拒绝续期（试看到期 / 余额不足 / 房间被封）后，同一个地址会在几秒内失效。
 *
 * 只给「平台自己的流」带凭据：
 *   - /hls/…（经 Node 反代；相对路径、同源、或主机名是服务端眼里的自己 localhost / 127.0.0.1）
 *   - 指向流服务器的 WHEP 地址（/<streamKey>/whep）——跨端口的，或经反向代理与站点同域的（HTTPS 部署）
 *   - 语义上确定是平台的地址（开播房的主画面、按需转推的输出）→ 用 platformStreamUrl
 * 第三方直链（导入频道的 flv / m3u8 原始地址）不带——凭据不能泄露给外部服务器，它们也不认。
 * 已带凭据的地址（服务端下发的推流地址带推流令牌）原样返回。
 *
 * 平台 HLS 的绝对地址一律改成当前页面的同源路径再请求：服务端是按后台「站点地址」拼的，
 * 主机名未必和用户实际访问用的一致（域名 vs IP、http vs https）。直接请求那个地址不仅可能跨域，
 * 还会因为它「看起来不是同源」而被当成第三方直链、不带凭据 → 403 黑屏。
 */
const PAGE_SELF = /^(localhost|127\.0\.0\.1)$/;

/** 服务端自管的 HLS 流（/hls/ 之后的前缀）：外部源转推、按需转推、混流。出现在任何主机名下都是平台自己的流 */
const SERVER_MANAGED_HLS = /^\/hls\/(ext_|od_|mix_)/;

/** 流服务器的 WebRTC 信令路径形态：/<流路径>/whep（看）、/<流路径>/whip（推） */
const STREAM_SIGNAL_PATH = /^\/[^/]+\/(whep|whip)$/;

function isPlatformStreamUrl(url: string): boolean {
  if (url.startsWith("/hls/") || url === "/hls") return true;
  try {
    const u = new URL(url, window.location.origin);
    // 同源：/hls/，以及经反向代理与站点同域的 WebRTC 信令（HTTPS 部署下 WEBRTC_BASE_URL 就是站点地址，
    // 形如 https://域名/<流路径>/whep）。只认 /hls/ 的话，同域的 WHEP 不带凭据 → 被拒 → 播放器静默回落 HLS。
    if (u.origin === window.location.origin) {
      return u.pathname.startsWith("/hls/") || STREAM_SIGNAL_PATH.test(u.pathname);
    }
    if (u.pathname.startsWith("/hls/") && (PAGE_SELF.test(u.hostname) || SERVER_MANAGED_HLS.test(u.pathname))) {
      return true;
    }
    // 跨端口指向流服务器：WHEP 路径形态
    return STREAM_SIGNAL_PATH.test(u.pathname);
  } catch {
    return false;
  }
}

/** 跨源的平台 HLS 绝对地址 → 当前页面的同源路径（查询串保留）；相对路径、同源地址、非 HLS 地址原样 */
function sameOriginHls(url: string): string {
  if (url.startsWith("/") || !url.includes("/hls/")) return url;
  try {
    const u = new URL(url, window.location.origin);
    if (u.origin === window.location.origin || !u.pathname.startsWith("/hls/")) return url;
    return `${u.pathname}${u.search}`;
  } catch {
    return url;
  }
}

export function withPlayToken(url: string | undefined | null, sid: string | undefined | null): string | undefined {
  if (!url || !sid) return url ?? undefined;
  if (!isPlatformStreamUrl(url)) return url;
  if (/[?&]tok=/.test(url)) return url;
  const target = sameOriginHls(url);
  return `${target}${target.includes("?") ? "&" : "?"}tok=${encodeURIComponent(sid)}`;
}

/**
 * 语义上确定是平台自己的流地址（开播房的主画面、按需转推的输出、麦位、私密通话）：
 * 不管服务端把它拼成什么主机名，都按当前页面的同源 /hls 路径带凭据请求。
 * 调用方必须确定这不是第三方直链——第三方的 m3u8 完全可能也带 /hls/ 路径。
 */
export function platformStreamUrl(url: string | undefined | null, sid: string | undefined | null): string | undefined {
  if (!url) return url ?? undefined;
  const target = sameOriginHls(url);
  // 改写后是同源的 /hls/ 路径才按「平台地址」带凭据；其它（第三方 flv / m3u8）走通用规则，不会带凭据
  return withPlayToken(target.startsWith("/hls/") ? target : url, sid);
}

/**
 * 流服务器的地址里写的是 localhost / 127.0.0.1（服务端配置的默认值）：
 * 从别的设备（手机 / 局域网另一台电脑）打开网页时连不上，换成当前页面的主机名（端口保留）。
 */
export function normalizeStreamHost(url: string | undefined | null): string | undefined {
  if (!url) return undefined;
  try {
    const u = new URL(url, window.location.origin);
    if ((u.hostname === "localhost" || u.hostname === "127.0.0.1") && window.location.hostname !== u.hostname) {
      return `${u.protocol}//${window.location.hostname}${u.port ? `:${u.port}` : ""}${u.pathname}${u.search}`;
    }
    return url;
  } catch {
    return url;
  }
}

/** 观众端 WHEP 地址：修正主机名 + 带播放凭据 */
export function whepUrlFor(url: string | undefined | null, sid: string | undefined | null): string | undefined {
  return withPlayToken(normalizeStreamHost(url), sid);
}
