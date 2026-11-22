/**
 * WHIP 推流（react-native-webrtc）：摄像头+麦克风 → RTCPeerConnection → POST SDP 到 WHIP 端点。
 * 1v1 私密通话发起者端使用。stop() 释放全部本地资源。
 */
import {
  MediaStream,
  RTCIceCandidate,
  RTCPeerConnection,
  mediaDevices,
} from "react-native-webrtc";

export interface WhipPublisherHandle {
  stop: () => void;
}

export async function startWhipPublish(
  whipUrl: string,
  opts: { frontCamera?: boolean } = {},
): Promise<WhipPublisherHandle> {
  const stream = (await mediaDevices.getUserMedia({
    audio: true,
    video: {
      facingMode: opts.frontCamera === false ? "environment" : "user",
      width: 640,
      height: 480,
      frameRate: 24,
    },
  })) as unknown as MediaStream;

  const pc = new RTCPeerConnection({ iceServers: [] });
  stream.getTracks().forEach((track) => pc.addTrack(track, stream as never));

  const offer = await pc.createOffer({ offerToReceiveAudio: false, offerToReceiveVideo: false });
  await pc.setLocalDescription(offer);
  // 等 ICE 收集（RN 无 candidate 事件可靠性问题，直接延时收集）
  await new Promise<void>((r) => setTimeout(r, 2000));

  const resp = await fetch(whipUrl, {
    method: "POST",
    headers: { "Content-Type": "application/sdp" },
    body: pc.localDescription?.sdp ?? "",
  });
  if (!resp.ok) {
    stream.getTracks().forEach((t) => t.stop());
    pc.close();
    throw new Error(`WHIP HTTP ${resp.status}`);
  }
  const answerSdp = await resp.text();
  await pc.setRemoteDescription({ type: "answer", sdp: answerSdp } as never);

  return {
    stop: () => {
      stream.getTracks().forEach((t) => t.stop());
      pc.close();
    },
  };
}

export { RTCIceCandidate };
