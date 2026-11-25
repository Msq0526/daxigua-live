/**
 * WHIP 推流（react-native-webrtc）：RTCPeerConnection → POST SDP 到 WHIP 端点。
 * 连麦申请人上麦、私密通话双方使用。
 *
 * 通话过程中可以随时开关麦克风 / 摄像头，不需要重新协商：
 * 建连时就放好音频、视频两条 sendonly 轨道，开关只是把轨道换上去 / 换成空
 * （RTCRtpSender.replaceTrack）。自己采集的设备关掉时真正释放；
 * 复用直播轨道的主播则只影响通话这一路，公开直播的画面和声音不受影响。
 *
 * 推流地址必须带服务端签发的推流令牌（流服务器的鉴权钩子校验）——麦位 / 通话的路径名对别人不是秘密，
 * 没有令牌的话谁都能往别人的麦位推自己的画面。
 */
import {
  MediaStream,
  // 包里的轨道类型（与全局的 MediaStreamTrack 不同名空间，replaceTrack 只认这个）
  MediaStreamTrack,
  RTCIceCandidate,
  RTCPeerConnection,
  RTCRtpSender,
  RTCRtpTransceiver,
  mediaDevices,
} from "react-native-webrtc";

export type WhipState = "connecting" | "live" | "error";

export interface WhipPublisherHandle {
  stop: () => void;
  micOn: () => boolean;
  cameraOn: () => boolean;
  setMicEnabled: (on: boolean) => Promise<void>;
  setCameraEnabled: (on: boolean) => Promise<void>;
  /** 自己画面的本地预览流（给 RTCView 的 streamURL）；摄像头关闭时为 null */
  previewUrl: () => string | null;
}

export interface WhipPublishOptions {
  frontCamera?: boolean;
  /**
   * 复用已经在采集的轨道（主播直播中接私密通话：同一个摄像头不能再开一次，
   * 把直播那一轨同时送进另一条连接）。传了就不自己采集，开关只换这一条连接上的轨道，
   * 关掉时不停止这些共享轨道——公开直播还要用。
   */
  tracks?: MediaStreamTrack[];
  /** 建连时麦克风是否打开（默认开） */
  mic?: boolean;
  /** 建连时摄像头是否打开（默认开） */
  camera?: boolean;
  /** 推流连接状态变化 */
  onState?: (state: WhipState) => void;
}

/** ICE 收集最长等待：WHEP / WHIP 用的是完整 offer（非 trickle），等不到 complete 就用已收集到的 */
const ICE_WAIT_MS = 2000;

/** 把 WHIP 失败翻译成用户能看懂的话 */
function describeFailure(status: number): string {
  if (status === 401 || status === 403) return "推流被拒绝：推流凭据无效或已过期，请重新进入后再试";
  if (status === 404) return "推流地址不存在：通话 / 连麦可能已经结束";
  return `推流失败（HTTP ${status}）`;
}

/**
 * 视频编码偏好 H264：MediaMTX 的 HLS 分片对 VP8 不出视频轨（HLS 兜底播放会只剩声音）。
 * 协商不到就算了（最坏情况退回默认编码）。
 */
export function preferH264(pc: RTCPeerConnection): void {
  try {
    // RTCRtpCodecCapability（含 _mimeType 私有字段）从包内直接引用会破坏类型，
    // 这里取运行时真实类（require 绕过类型层），按其 constructor 形状构造
    const RTCRtpCodecCapabilityImpl = require("react-native-webrtc/lib/module/RTCRtpCodecCapability.js")
      .default as new (init: { mimeType: string }) => unknown;
    const caps = RTCRtpSender.getCapabilities("video");
    const h264 = (caps?.codecs ?? [])
      .map((c) => c.mimeType)
      .filter((m) => m.toLowerCase() === "video/h264")
      .map((m) => new RTCRtpCodecCapabilityImpl({ mimeType: m }));
    if (!h264.length) return;
    pc.getTransceivers().forEach((t) => {
      const kind = (t as unknown as { receiver?: { track?: { kind?: string } } }).receiver?.track?.kind;
      if (kind === "video") t.setCodecPreferences(h264 as never);
    });
  } catch {
    /* 编码协商失败不阻断推流 */
  }
}

async function waitIceComplete(pc: RTCPeerConnection): Promise<void> {
  await new Promise<void>((resolve) => {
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

/** 只采集一种设备（麦克风或摄像头） */
async function capture(kind: "mic" | "camera", frontCamera: boolean): Promise<MediaStreamTrack> {
  const stream = (await mediaDevices.getUserMedia(
    kind === "mic"
      ? { audio: true }
      : {
          video: {
            facingMode: frontCamera ? "user" : "environment",
            width: 640,
            height: 480,
            frameRate: 24,
          },
        },
  )) as unknown as MediaStream;
  const track = kind === "mic" ? stream.getAudioTracks()[0] : stream.getVideoTracks()[0];
  // 用不到的轨道立刻停掉
  stream.getTracks().forEach((t) => {
    if (t !== track) t.stop();
  });
  if (!track) throw new Error(kind === "mic" ? "没有找到可用的麦克风" : "没有找到可用的摄像头");
  return track;
}

export async function startWhipPublish(
  whipUrl: string,
  opts: WhipPublishOptions = {},
): Promise<WhipPublisherHandle> {
  const shared = opts.tracks ?? [];
  const sharedAudio = shared.find((t) => t.kind === "audio") ?? null;
  const sharedVideo = shared.find((t) => t.kind === "video") ?? null;
  const reusesTracks = shared.length > 0;

  const pc = new RTCPeerConnection({ iceServers: [] });
  // 两条 sendonly 轨道从一开始就在：之后开关设备只换轨道，不重新协商
  const audioTx: RTCRtpTransceiver = pc.addTransceiver("audio", { direction: "sendonly" });
  const videoTx: RTCRtpTransceiver = pc.addTransceiver("video", { direction: "sendonly" });

  let audioTrack: MediaStreamTrack | null = null;
  let videoTrack: MediaStreamTrack | null = null;
  let stopped = false;
  let sessionUrl = "";

  const setMicEnabled = async (on: boolean) => {
    // 先撤掉这条连接上的轨道，再停掉自己采集的设备（共享轨道不停：公开直播还在用）
    await audioTx.sender.replaceTrack(null).catch(() => undefined);
    if (audioTrack) {
      audioTrack.stop();
      audioTrack = null;
    }
    if (!on) return;
    const track = reusesTracks ? sharedAudio : await capture("mic", true);
    if (!track) throw new Error("麦克风不可用");
    if (stopped) {
      if (!reusesTracks) track.stop();
      return;
    }
    audioTrack = track;
    await audioTx.sender.replaceTrack(track);
  };

  const setCameraEnabled = async (on: boolean) => {
    await videoTx.sender.replaceTrack(null).catch(() => undefined);
    if (videoTrack) {
      videoTrack.stop();
      videoTrack = null;
    }
    if (!on) return;
    const track = reusesTracks ? sharedVideo : await capture("camera", opts.frontCamera !== false);
    if (!track) throw new Error("摄像头不可用");
    if (stopped) {
      if (!reusesTracks) track.stop();
      return;
    }
    videoTrack = track;
    await videoTx.sender.replaceTrack(track);
  };

  /** 自己采集的轨道才停；共享的直播轨道留给直播本身去管 */
  const release = () => {
    stopped = true;
    [audioTrack, videoTrack].forEach((t) => t?.stop());
    audioTrack = videoTrack = null;
    pc.close();
  };

  try {
    // 先放好初始轨道再生成 offer（SDP 里带上轨道信息）
    await setMicEnabled(opts.mic !== false);
    await setCameraEnabled(opts.camera !== false);
    if (stopped) throw new Error("cancelled");
    preferH264(pc);

    pc.onconnectionstatechange = () => {
      if (stopped) return;
      const s = pc.connectionState;
      if (s === "connected") opts.onState?.("live");
      else if (s === "failed" || s === "disconnected" || s === "closed") opts.onState?.("error");
    };

    const offer = await pc.createOffer({ offerToReceiveAudio: false, offerToReceiveVideo: false });
    await pc.setLocalDescription(offer);
    await waitIceComplete(pc);

    const resp = await fetch(whipUrl, {
      method: "POST",
      headers: { "Content-Type": "application/sdp" },
      body: pc.localDescription?.sdp ?? "",
    });
    if (!resp.ok) throw new Error(describeFailure(resp.status));
    // WHIP 会话地址：结束时 DELETE 一下，流服务器立刻收掉这一路（不等连接超时）
    sessionUrl = resp.headers.get("Location") ?? "";
    const answerSdp = await resp.text();
    await pc.setRemoteDescription({ type: "answer", sdp: answerSdp } as never);
  } catch (e) {
    release();
    throw e instanceof Error ? e : new Error(String(e));
  }

  return {
    stop: () => {
      release();
      if (sessionUrl) fetch(sessionUrl, { method: "DELETE" }).catch(() => undefined);
    },
    micOn: () => !!audioTrack,
    cameraOn: () => !!videoTrack,
    setMicEnabled,
    setCameraEnabled,
    previewUrl: () => (videoTrack ? (new MediaStream([videoTrack]) as unknown as MediaStream).toURL() : null),
  };
}

export { RTCIceCandidate };
