import { VideoView, useVideoPlayer } from "expo-video";
import React, { useEffect, useRef } from "react";
import { StyleSheet, Text, View } from "react-native";

interface Props {
  /** HLS(m3u8) 播放地址 */
  src?: string;
  /** 是否在播（用于显示占位；直播源暂时拉不到时自动重试） */
  live?: boolean;
  /** 暂停（付费墙拦停：缓冲里的分片不能再出声） */
  paused?: boolean;
  /**
   * 原生控制条（播放 / 进度 / 全屏）。主播放器开着；
   * 麦位 / 私密通话的小窗关掉——那颗大播放按钮在小窗里既挡画面又没有意义。
   */
  controls?: boolean;
}

/** 直播源暂时拉不到时的重试：间隔与次数（约 50 秒内每 2.5 秒一次） */
const LIVE_RETRY_MS = 2500;
const LIVE_RETRY_MAX = 20;

export default function VideoPlayer({ src, live, paused = false, controls = true }: Props) {
  const player = useVideoPlayer(src ? { uri: src } : null, (p) => {
    p.loop = false;
    p.muted = false;
    p.play();
  });
  const liveRef = useRef(live);
  liveRef.current = live;
  const srcRef = useRef(src);
  srcRef.current = src;
  const retries = useRef(0);
  const retryTimer = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => {
    retries.current = 0;
    if (retryTimer.current) clearTimeout(retryTimer.current);
    if (src) {
      player.replace({ uri: src });
      if (paused) player.pause();
      else player.play();
    }
  }, [src, player]);

  useEffect(() => {
    if (paused) player.pause();
    else if (src) player.play();
  }, [paused, src, player]);

  // 直播源还没就绪时播放器会报「源错误」——刚通过审批的麦位、刚接通的通话、刚开播的房间，对方的流几秒后才到。
  // 这不是真的失败：隔一会儿换一次源重试，直到流上来。否则会永远停在第一次失败的黑屏上。
  useEffect(() => {
    const sub = player.addListener("statusChange", (e) => {
      if (e.status !== "error") return;
      if (!liveRef.current || !srcRef.current || retries.current >= LIVE_RETRY_MAX) return;
      retries.current += 1;
      retryTimer.current = setTimeout(() => {
        if (srcRef.current) player.replace({ uri: srcRef.current });
      }, LIVE_RETRY_MS);
    });
    return () => {
      sub.remove();
      if (retryTimer.current) clearTimeout(retryTimer.current);
    };
  }, [player]);

  if (!src) {
    return (
      <View style={[styles.box, styles.center]}>
        <Text style={styles.tip}>{live ? "拉流地址缺失" : "主播尚未开播"}</Text>
        <Text style={styles.sub}>开播后这里会自动播放</Text>
      </View>
    );
  }

  return (
    <View style={styles.box}>
      <VideoView
        style={StyleSheet.absoluteFill}
        player={player}
        contentFit="contain"
        nativeControls={controls}
      />
    </View>
  );
}

const styles = StyleSheet.create({
  box: { width: "100%", aspectRatio: 16 / 9, backgroundColor: "#000" },
  center: { alignItems: "center", justifyContent: "center" },
  tip: { color: "#e5e7eb", fontSize: 15 },
  sub: { color: "#6b7280", fontSize: 12, marginTop: 6 },
});
