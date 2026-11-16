import { VideoView, useVideoPlayer } from "expo-video";
import React, { useEffect } from "react";
import { StyleSheet, Text, View } from "react-native";

interface Props {
  /** HLS(m3u8) 播放地址 */
  src?: string;
  /** 是否在播（用于显示占位） */
  live?: boolean;
}

export default function VideoPlayer({ src, live }: Props) {
  const player = useVideoPlayer(src ? { uri: src } : null, (p) => {
    p.loop = false;
    p.muted = false;
    p.play();
  });

  useEffect(() => {
    if (src) {
      player.replace({ uri: src });
      player.play();
    }
  }, [src, player]);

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
        nativeControls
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
