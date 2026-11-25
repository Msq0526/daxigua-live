/**
 * WHEP 拉流（私密通话里「对方这一路」的画面）。
 *
 * 刚接通的那几秒对方可能还没推上来（WHEP 返回 404）——这不是失败，
 * 隔两秒重试，直到对方上线；凭据失效（通话已结束 / 被挂断，401/403）才停。
 */
export type WhepState = "connecting" | "live" | "error";

export interface WhepOptions {
  onState?: (state: WhepState) => void;
  /** 最多重试几次（每次间隔 2 秒）；默认 15 次 ≈ 30 秒 */
  maxRetries?: number;
}

/** ICE 收集最多等 1.5 秒 */
function waitIce(pc: RTCPeerConnection): Promise<void> {
  return new Promise((resolve) => {
    if (pc.iceGatheringState === "complete") return resolve();
    const done = () => {
      if (pc.iceGatheringState === "complete") {
        pc.removeEventListener("icegatheringstatechange", done);
        resolve();
      }
    };
    pc.addEventListener("icegatheringstatechange", done);
    setTimeout(resolve, 1500);
  });
}

/**
 * 开始拉流，返回停止函数（组件卸载 / 通话结束时调用）。
 * 地址由服务端下发，已带播放凭据（只修正 localhost 主机名）。
 */
export function startWhepView(url: string, video: HTMLVideoElement, opts: WhepOptions = {}): () => void {
  const maxRetries = opts.maxRetries ?? 15;
  let cancelled = false;
  let pc: RTCPeerConnection | null = null;
  let sessionUrl = "";
  let retryTimer: ReturnType<typeof setTimeout> | null = null;
  const set = (s: WhepState) => {
    if (!cancelled) opts.onState?.(s);
  };

  const attempt = async (left: number): Promise<void> => {
    if (cancelled) return;
    const conn = new RTCPeerConnection();
    pc = conn;
    conn.addTransceiver("video", { direction: "recvonly" });
    conn.addTransceiver("audio", { direction: "recvonly" });
    // ontrack 要在发 offer 之前挂好：远端轨道可能在 answer 设置完成之前就到
    conn.ontrack = (ev) => {
      if (cancelled || pc !== conn) return;
      const stream = ev.streams[0] ?? new MediaStream([ev.track]);
      video.srcObject = stream;
      void video.play().catch(() => undefined);
      set("live");
    };
    conn.onconnectionstatechange = () => {
      if (cancelled || pc !== conn) return;
      if (conn.connectionState === "failed" || conn.connectionState === "closed") set("error");
    };
    try {
      const offer = await conn.createOffer();
      await conn.setLocalDescription(offer);
      await waitIce(conn);
      if (cancelled) return;
      const resp = await fetch(url, {
        method: "POST",
        headers: { "Content-Type": "application/sdp" },
        body: conn.localDescription?.sdp ?? offer.sdp,
      });
      if (resp.status === 404 || resp.status === 503 || resp.status >= 500) {
        // 对方还没推上来：稍后再试
        conn.close();
        if (pc === conn) pc = null;
        if (left > 0) retryTimer = setTimeout(() => void attempt(left - 1), 2000);
        else set("error");
        return;
      }
      if (!resp.ok) {
        // 401 / 403：凭据失效——通话已结束或被挂断
        conn.close();
        if (pc === conn) pc = null;
        set("error");
        return;
      }
      sessionUrl = resp.headers.get("Location") ?? "";
      const answer = await resp.text();
      if (cancelled) return;
      await conn.setRemoteDescription({ type: "answer", sdp: answer });
    } catch {
      if (cancelled) return;
      conn.close();
      if (pc === conn) pc = null;
      if (left > 0) retryTimer = setTimeout(() => void attempt(left - 1), 2000);
      else set("error");
    }
  };

  set("connecting");
  void attempt(maxRetries);

  return () => {
    cancelled = true;
    if (retryTimer) clearTimeout(retryTimer);
    pc?.close();
    pc = null;
    video.srcObject = null;
    if (sessionUrl) fetch(sessionUrl, { method: "DELETE" }).catch(() => undefined);
  };
}
