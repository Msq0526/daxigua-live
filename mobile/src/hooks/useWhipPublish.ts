import { useCallback, useEffect, useRef, useState } from "react";
import type { MediaStreamTrack } from "react-native-webrtc";
import { startWhipPublish, type WhipPublisherHandle, type WhipState } from "../webrtc/whip-publish";

export interface WhipPublishControls {
  /** 错误文案（空串 = 正常） */
  error: string;
  /** 推流连接状态 */
  state: WhipState;
  micOn: boolean;
  cameraOn: boolean;
  /** 自己画面的本地预览流（摄像头关闭时为 null） */
  previewUrl: string | null;
  toggleMic: () => Promise<void>;
  toggleCamera: () => Promise<void>;
}

/**
 * 给一个 WHIP 地址就推流；地址变了 / 没了 / 组件卸载就停（并释放这次采集的摄像头）。
 * 连麦上麦、私密通话发起者、私密通话主播三个场景共用。
 * @param whipUrl 已带推流令牌、已修正主机名的推流地址；undefined = 不推
 * @param tracks 复用已在采集的轨道（主播直播中接私密通话）；不传则自己开摄像头
 * @param initial 建连时的设备开关（私密通话：发起者在下单时选的）；默认都开
 */
export function useWhipPublish(
  whipUrl: string | undefined,
  tracks?: MediaStreamTrack[],
  initial?: { mic: boolean; camera: boolean },
): WhipPublishControls {
  const handleRef = useRef<WhipPublisherHandle | null>(null);
  const [error, setError] = useState("");
  const [state, setState] = useState<WhipState>("connecting");
  const [micOn, setMicOn] = useState(false);
  const [cameraOn, setCameraOn] = useState(false);
  const [previewUrl, setPreviewUrl] = useState<string | null>(null);
  // 轨道数组每次渲染都是新引用：用 ref 读，不让它触发重连
  const tracksRef = useRef(tracks);
  tracksRef.current = tracks;
  const initialRef = useRef(initial);
  initialRef.current = initial;

  useEffect(() => {
    if (!whipUrl) return;
    let cancelled = false;
    setError("");
    setState("connecting");
    void (async () => {
      try {
        const h = await startWhipPublish(whipUrl, {
          tracks: tracksRef.current?.length ? tracksRef.current : undefined,
          mic: initialRef.current?.mic ?? true,
          camera: initialRef.current?.camera ?? true,
          onState: (s) => {
            if (!cancelled) setState(s);
          },
        });
        // 等待建连期间地址已经变了：这路连接没人要了，立刻收掉
        if (cancelled) {
          h.stop();
          return;
        }
        handleRef.current = h;
        setMicOn(h.micOn());
        setCameraOn(h.cameraOn());
        setPreviewUrl(h.previewUrl());
      } catch (e) {
        if (!cancelled) setError((e as Error).message);
      }
    })();
    return () => {
      cancelled = true;
      handleRef.current?.stop();
      handleRef.current = null;
      setPreviewUrl(null);
    };
  }, [whipUrl]);

  const toggleMic = useCallback(async () => {
    const h = handleRef.current;
    if (!h) return;
    const next = !h.micOn();
    try {
      await h.setMicEnabled(next);
      setMicOn(next);
      setPreviewUrl(h.previewUrl());
    } catch {
      setError(next ? "无法打开麦克风，请检查系统权限" : "麦克风关闭失败");
    }
  }, []);

  const toggleCamera = useCallback(async () => {
    const h = handleRef.current;
    if (!h) return;
    const next = !h.cameraOn();
    try {
      await h.setCameraEnabled(next);
      setCameraOn(next);
      setPreviewUrl(h.previewUrl());
    } catch {
      setError(next ? "无法打开摄像头，请检查系统权限" : "摄像头关闭失败");
    }
  }, []);

  return { error, state, micOn, cameraOn, previewUrl, toggleMic, toggleCamera };
}
