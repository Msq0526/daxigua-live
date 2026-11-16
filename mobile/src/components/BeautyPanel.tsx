import React, { useCallback, useEffect, useRef, useState } from "react";
import {
  PanResponder,
  Pressable,
  StyleSheet,
  Switch,
  Text,
  View,
} from "react-native";
import {
  applyBeautyParams,
  saveBeautyParams,
  type BeautyParams,
} from "../utils/beauty";

interface Props {
  /** 当前参数（受控，由 BroadcastScreen 持有并记忆） */
  params: BeautyParams;
  onChange: (params: BeautyParams) => void;
  /** 仅 Android 有原生 GPU 处理器 */
  supported: boolean;
}

const TRACK_H = 6;
const THUMB = 18;

/**
 * 美颜控制面板：总开关 + 磨皮/美白/红润三个滑杆（0-100）。
 * 依赖只有 RN 核心（PanResponder 实现滑杆，无需第三方库）。
 * 拖动实时下发原生（下一帧生效），拖动结束持久化（AsyncStorage 记忆）。
 */
export default function BeautyPanel({ params, onChange, supported }: Props) {
  const [expanded, setExpanded] = useState(true);
  const trackW = useRef(220);
  const paramsRef = useRef(params);
  paramsRef.current = params;

  useEffect(() => {
    if (!supported && expanded) setExpanded(false);
  }, [supported, expanded]);

  const update = useCallback(
    (patch: Partial<BeautyParams>) => {
      const next = { ...paramsRef.current, ...patch };
      onChange(next);
      applyBeautyParams(next); // 实时生效
    },
    [onChange],
  );

  const commit = useCallback(() => {
    saveBeautyParams(paramsRef.current); // 拖动结束才落盘
  }, []);

  /** 单个滑杆（PanResponder 手势，0-100 整数） */
  function BeautySlider({
    label,
    field,
  }: {
    label: string;
    field: "smooth" | "white" | "pink";
  }) {
    const enabled = params.enabled;
    const pct = params[field];
    const pan = useRef(
      PanResponder.create({
        onStartShouldSetPanResponder: () => enabled,
        onMoveShouldSetPanResponder: () => enabled,
        onPanResponderGrant: (e) => {
          const x = e.nativeEvent.locationX;
          if (x >= 0) {
            update({
              [field]: Math.max(0, Math.min(100, Math.round((x / trackW.current) * 100))),
            });
          }
        },
        onPanResponderMove: (e) => {
          const x = e.nativeEvent.locationX;
          if (x >= 0) {
            update({
              [field]: Math.max(0, Math.min(100, Math.round((x / trackW.current) * 100))),
            });
          }
        },
        onPanResponderRelease: commit,
        onPanResponderTerminate: commit,
      }),
    ).current;

    return (
      <View style={styles.row}>
        <Text style={[styles.label, !enabled && styles.dim]}>{label}</Text>
        <View
          style={styles.sliderWrap}
          onLayout={(e) => {
            trackW.current = e.nativeEvent.layout.width;
          }}
          {...pan.panHandlers}
        >
          <View style={styles.track}>
            <View style={[styles.fill, { width: `${pct}%` }]} />
          </View>
          <View
            style={[
              styles.thumb,
              !enabled && styles.thumbDisabled,
              { left: trackW.current * (pct / 100) - THUMB / 2 },
            ]}
          />
        </View>
        <Text style={[styles.value, !enabled && styles.dim]}>{pct}</Text>
      </View>
    );
  }

  if (!supported) {
    return null; // iOS/Web：无原生处理器，不显示面板
  }

  return (
    <View style={styles.panel}>
      <Pressable style={styles.header} onPress={() => setExpanded((v) => !v)}>
        <Text style={styles.title}>✨ 美颜</Text>
        <Switch
          value={params.enabled}
          onValueChange={(v) => update({ enabled: v })}
          trackColor={{ false: "#334155", true: "#2563eb" }}
          thumbColor={params.enabled ? "#93c5fd" : "#64748b"}
          style={styles.switch}
        />
        <Text style={styles.chevron}>{expanded ? "▾" : "▸"}</Text>
      </Pressable>

      {expanded ? (
        <View style={styles.body}>
          <BeautySlider label="磨皮" field="smooth" />
          <BeautySlider label="美白" field="white" />
          <BeautySlider label="红润" field="pink" />
          <Text style={styles.hint}>
            预览与推流共用同一 GPU 滤镜 · 观众看到的与你一致
          </Text>
        </View>
      ) : null}
    </View>
  );
}

const styles = StyleSheet.create({
  panel: {
    backgroundColor: "rgba(13,20,32,.92)",
    borderRadius: 12,
    marginHorizontal: 12,
    marginBottom: 8,
    overflow: "hidden",
  },
  header: {
    flexDirection: "row",
    alignItems: "center",
    paddingHorizontal: 12,
    paddingVertical: 8,
  },
  title: { color: "#e5e7eb", fontSize: 14, fontWeight: "700", flex: 1 },
  switch: { transform: [{ scaleX: 0.8 }, { scaleY: 0.8 }] },
  chevron: { color: "#64748b", fontSize: 12, marginLeft: 8 },
  body: { paddingHorizontal: 12, paddingBottom: 10 },
  row: {
    flexDirection: "row",
    alignItems: "center",
    marginBottom: 6,
  },
  label: { color: "#8b97a8", fontSize: 12, width: 34 },
  dim: { color: "#475569" },
  sliderWrap: {
    flex: 1,
    height: 30,
    justifyContent: "center",
  },
  track: {
    height: TRACK_H,
    backgroundColor: "#1e293b",
    borderRadius: TRACK_H / 2,
    overflow: "hidden",
  },
  fill: {
    height: TRACK_H,
    backgroundColor: "#3b82f6",
  },
  thumb: {
    position: "absolute",
    top: (30 - THUMB) / 2,
    width: THUMB,
    height: THUMB,
    borderRadius: THUMB / 2,
    backgroundColor: "#93c5fd",
  },
  thumbDisabled: { backgroundColor: "#475569" },
  value: {
    color: "#93c5fd",
    fontSize: 12,
    width: 30,
    textAlign: "right",
  },
  hint: { color: "#475569", fontSize: 10, marginTop: 2 },
});
