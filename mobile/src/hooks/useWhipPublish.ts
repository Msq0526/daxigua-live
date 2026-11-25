import { useEffect, useRef, useState } from "react";
import type { MediaStreamTrack } from "react-native-webrtc";
import { startWhipPublish, type WhipPublisherHandle } from "../webrtc/whip-publish";

/**
 * 给一个 WHIP 地址就推流；地址变了 / 没了 / 组件卸载就停（并释放这次采集的摄像头）。
 * 连麦上麦、私密通话发起者、私密通话主播三个场景共用。
 * @param whipUrl 已带推流令牌、已修正主机名的推流地址；undefined = 不推
 * @param tracks 复用已在采集的轨道（主播直播中接私密通话）；不传则自己开摄像头
 * @returns 错误文案（空串 = 正常）
 */
export function useWhipPublish(whipUrl: string | undefined, tracks?: MediaStreamTrack[]): string {
  const handleRef = useRef<WhipPublisherHandle | null>(null);
  const [error, setError] = useState("");
  // 轨道数组每次渲染都是新引用：用 ref 读，不让它触发重连
  const tracksRef = useRef(tracks);
  tracksRef.current = tracks;

  useEffect(() => {
    if (!whipUrl) return;
    let cancelled = false;
    setError("");
    void (async () => {
      try {
        const h = await startWhipPublish(
          whipUrl,
          tracksRef.current?.length ? { tracks: tracksRef.current } : {},
        );
        // 等待建连期间地址已经变了：这路连接没人要了，立刻收掉
        if (cancelled) {
          h.stop();
          return;
        }
        handleRef.current = h;
      } catch (e) {
        if (!cancelled) setError((e as Error).message);
      }
    })();
    return () => {
      cancelled = true;
      handleRef.current?.stop();
      handleRef.current = null;
    };
  }, [whipUrl]);

  return error;
}
