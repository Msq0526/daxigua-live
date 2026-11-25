/**
 * WHIP 推流（react-native-webrtc）：摄像头+麦克风 → RTCPeerConnection → POST SDP 到 WHIP 端点。
 * 连麦申请人上麦、私密通话双方使用。
 *
 * 推流地址必须带服务端签发的推流令牌（流服务器的鉴权钩子校验）——麦位 / 通话的路径名对别人不是秘密，
 * 没有令牌的话谁都能往别人的麦位推自己的画面。
 */
import {
  MediaStream,
  // 包里的轨道类型（与全局的 MediaStreamTrack 不同名空间，addTrack 只认这个）
  MediaStreamTrack,
  RTCIceCandidate,
  RTCPeerConnection,
  RTCRtpSender,
  mediaDevices,
} from "react-native-webrtc";

export interface WhipPublisherHandle {
  stop: () => void;
}

export interface WhipPublishOptions {
  frontCamera?: boolean;
  /**
   * 复用已经在采集的轨道（主播直播中接私密通话：同一个摄像头不能再开一次，
   * 把直播那一轨同时送进另一条连接）。传了就不采集，stop() 时也只断连接、不停轨道。
   */
  tracks?: MediaStreamTrack[];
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

export async function startWhipPublish(
  whipUrl: string,
  opts: WhipPublishOptions = {},
): Promise<WhipPublisherHandle> {
  // 采集（或复用）本地轨道
  let stream: MediaStream | null = null;
  let tracks: MediaStreamTrack[];
  if (opts.tracks?.length) {
    tracks = opts.tracks;
  } else {
    stream = (await mediaDevices.getUserMedia({
      audio: true,
      video: {
        facingMode: opts.frontCamera === false ? "environment" : "user",
        width: 640,
        height: 480,
        frameRate: 24,
      },
    })) as unknown as MediaStream;
    tracks = stream.getTracks();
  }
  const ownsTracks = !!stream;

  const pc = new RTCPeerConnection({ iceServers: [] });
  // addTrack 的第二个参数在 RN 里只用于把轨道归到同一个流（对端按流渲染）
  tracks.forEach((track) => pc.addTrack(track, (stream ?? new MediaStream(tracks)) as never));
  preferH264(pc);

  const cleanup = () => {
    tracks.forEach((t) => {
      if (ownsTracks) t.stop();
    });
    pc.close();
  };

  try {
    const offer = await pc.createOffer({ offerToReceiveAudio: false, offerToReceiveVideo: false });
    await pc.setLocalDescription(offer);
    await waitIceComplete(pc);

    const resp = await fetch(whipUrl, {
      method: "POST",
      headers: { "Content-Type": "application/sdp" },
      body: pc.localDescription?.sdp ?? "",
    });
    if (!resp.ok) {
      cleanup();
      throw new Error(describeFailure(resp.status));
    }
    // WHIP 会话地址：结束时 DELETE 一下，流服务器立刻收掉这一路（不等连接超时）
    const sessionUrl = resp.headers.get("Location") ?? "";
    const answerSdp = await resp.text();
    await pc.setRemoteDescription({ type: "answer", sdp: answerSdp } as never);

    return {
      stop: () => {
        cleanup();
        if (sessionUrl) {
          fetch(sessionUrl, { method: "DELETE" }).catch(() => undefined);
        }
      },
    };
  } catch (e) {
    cleanup();
    throw e instanceof Error ? e : new Error(String(e));
  }
}

export { RTCIceCandidate };
