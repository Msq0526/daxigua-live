/**
 * WHIP 推流会话——私密通话里「自己这一路」的推流。
 *
 * 通话过程中可以随时开关麦克风 / 摄像头，不需要重新协商：
 * 建连时就放好音频、视频两条 sendonly 轨道，开关只是把轨道换上去 / 换成空
 * （RTCRtpSender.replaceTrack）。关掉时把采集设备真正释放掉——浏览器地址栏的
 * 「摄像头使用中」小圆点会消失，而不是只在画面上盖一层黑。
 */
export type WhipState = "connecting" | "live" | "error";

export interface WhipOptions {
  /** 建连时是否开麦克风 */
  mic: boolean;
  /** 建连时是否开摄像头 */
  camera: boolean;
  onState?: (state: WhipState) => void;
}

export interface WhipSession {
  /** 本地预览流：开关设备时只替换其中的轨道，<video srcObject> 不用重挂 */
  preview: MediaStream;
  micOn: boolean;
  cameraOn: boolean;
  setMic(on: boolean): Promise<void>;
  setCamera(on: boolean): Promise<void>;
  stop(): void;
}

/** ICE 收集最多等多久：WHIP 用完整 offer（非 trickle），收集完就发 */
const ICE_WAIT_MS = 2000;

/** 只采集一种设备（摄像头或麦克风），用不到的轨道立刻停掉 */
async function capture(kind: "mic" | "camera"): Promise<MediaStreamTrack> {
  const stream = await navigator.mediaDevices.getUserMedia(
    kind === "mic"
      ? { audio: { echoCancellation: true, noiseSuppression: true } }
      : { video: { width: { ideal: 640 }, height: { ideal: 480 }, facingMode: "user" } },
  );
  const track = kind === "mic" ? stream.getAudioTracks()[0] : stream.getVideoTracks()[0];
  stream.getTracks().forEach((t) => {
    if (t !== track) t.stop();
  });
  if (!track) throw new Error(kind === "mic" ? "没有找到麦克风" : "没有找到摄像头");
  return track;
}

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
    setTimeout(resolve, ICE_WAIT_MS);
  });
}

export async function startWhipSession(whipUrl: string, opts: WhipOptions): Promise<WhipSession> {
  const pc = new RTCPeerConnection();
  const audioTx = pc.addTransceiver("audio", { direction: "sendonly" });
  const videoTx = pc.addTransceiver("video", { direction: "sendonly" });
  const preview = new MediaStream();
  let audioTrack: MediaStreamTrack | null = null;
  let videoTrack: MediaStreamTrack | null = null;
  let stopped = false;
  let sessionUrl = "";

  const setMic = async (on: boolean) => {
    // 先撤旧的：sender 上拿掉 + 停止采集（释放设备）
    await audioTx.sender.replaceTrack(null).catch(() => undefined);
    if (audioTrack) {
      preview.removeTrack(audioTrack);
      audioTrack.stop();
      audioTrack = null;
    }
    if (!on) return;
    const track = await capture("mic");
    if (stopped) {
      track.stop();
      return;
    }
    audioTrack = track;
    preview.addTrack(track);
    await audioTx.sender.replaceTrack(track);
  };

  const setCamera = async (on: boolean) => {
    await videoTx.sender.replaceTrack(null).catch(() => undefined);
    if (videoTrack) {
      preview.removeTrack(videoTrack);
      videoTrack.stop();
      videoTrack = null;
    }
    if (!on) return;
    const track = await capture("camera");
    if (stopped) {
      track.stop();
      return;
    }
    videoTrack = track;
    preview.addTrack(track);
    await videoTx.sender.replaceTrack(track);
  };

  const release = () => {
    stopped = true;
    [audioTrack, videoTrack].forEach((t) => t?.stop());
    audioTrack = videoTrack = null;
    pc.close();
  };

  try {
    // 先放好初始轨道再生成 offer（SDP 里带上轨道信息）
    await setMic(opts.mic);
    await setCamera(opts.camera);
    if (stopped) throw new Error("cancelled");

    pc.onconnectionstatechange = () => {
      const s = pc.connectionState;
      if (stopped) return;
      if (s === "connected") opts.onState?.("live");
      else if (s === "failed" || s === "disconnected" || s === "closed") opts.onState?.("error");
    };

    const offer = await pc.createOffer();
    await pc.setLocalDescription(offer);
    await waitIce(pc);
    const resp = await fetch(whipUrl, {
      method: "POST",
      headers: { "Content-Type": "application/sdp" },
      body: pc.localDescription?.sdp ?? offer.sdp,
    });
    if (!resp.ok) {
      const hint = resp.status === 401 || resp.status === 403 ? "推流凭据无效或通话已结束" : `流服务器返回 ${resp.status}`;
      throw new Error(`推流失败：${hint}`);
    }
    sessionUrl = resp.headers.get("Location") ?? "";
    const answer = await resp.text();
    await pc.setRemoteDescription({ type: "answer", sdp: answer });
  } catch (e) {
    release();
    throw e instanceof Error ? e : new Error(String(e));
  }

  return {
    preview,
    get micOn() {
      return !!audioTrack;
    },
    get cameraOn() {
      return !!videoTrack;
    },
    setMic,
    setCamera,
    stop: () => {
      release();
      // 结束 WHIP 会话：流服务器立刻收掉这一路（会话地址带凭据，原样带回）
      if (sessionUrl) fetch(sessionUrl, { method: "DELETE" }).catch(() => undefined);
    },
  };
}
