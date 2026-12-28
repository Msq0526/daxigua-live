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
  BEAUTY_PRESETS,
  saveBeautyParams,
  type BeautyParams,
} from "../utils/beauty";

interface Props {
  /** 当前参数（受控，由 BroadcastScreen 持有并记忆） */
  params: BeautyParams;
  onChange: (params: BeautyParams) => void;
  /** 仅 Android 有原生处理器 */
  supported: boolean;
}

type BeautyField = Exclude<keyof BeautyParams, "enabled" | "mirror">;

const TRACK_H = 6;
const THUMB = 18;

/** 单个滑杆（PanResponder 手势，0-100 整数）；拖动实时下发，松手持久化。 */
function BeautySlider({
  label,
  value,
  enabled,
  onValue,
  onCommit,
}: {
  label: string;
  value: number;
  enabled: boolean;
  onValue: (value: number) => void;
  onCommit: () => void;
}) {
  const trackW = useRef(220);
  const live = useRef({ enabled, onValue, onCommit });
  live.current = { enabled, onValue, onCommit };

  const pan = useRef(
    PanResponder.create({
      onStartShouldSetPanResponder: () => live.current.enabled,
      onMoveShouldSetPanResponder: () => live.current.enabled,
      onPanResponderGrant: (e) => {
        if (!live.current.enabled) return;
        const x = e.nativeEvent.locationX;
        if (x >= 0) {
          live.current.onValue(Math.max(0, Math.min(100, Math.round((x / trackW.current) * 100))));
        }
      },
      onPanResponderMove: (e) => {
        if (!live.current.enabled) return;
        const x = e.nativeEvent.locationX;
        if (x >= 0) {
          live.current.onValue(Math.max(0, Math.min(100, Math.round((x / trackW.current) * 100))));
        }
      },
      onPanResponderRelease: () => live.current.onCommit(),
      onPanResponderTerminate: () => live.current.onCommit(),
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
          <View style={[styles.fill, { width: `${value}%` }]} />
        </View>
        <View
          style={[
            styles.thumb,
            !enabled && styles.thumbDisabled,
            { left: trackW.current * (value / 100) - THUMB / 2 },
          ]}
        />
      </View>
      <Text style={[styles.value, !enabled && styles.dim]}>{value}</Text>
    </View>
  );
}

/**
 * 美颜控制面板：总开关 + 一键风格 + 磨皮/美白/红润/锐化等肤质项 + 瘦脸/大眼。
 * 依赖只有 RN 核心（PanResponder 实现滑杆，无需第三方库）。
 * 拖动实时下发原生（下一帧生效），拖动结束持久化（AsyncStorage 记忆）。
 */
export default function BeautyPanel({ params, onChange, supported }: Props) {
  const [expanded, setExpanded] = useState(true);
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

  const applyPreset = useCallback(
    (patch: Partial<BeautyParams>) => {
      const next = { ...paramsRef.current, ...patch, enabled: true };
      onChange(next);
      applyBeautyParams(next);
      void saveBeautyParams(next);
    },
    [onChange],
  );

  const slider = (label: string, field: BeautyField) => (
    <BeautySlider
      key={field}
      label={label}
      value={params[field]}
      enabled={params.enabled}
      onValue={(value) => update({ [field]: value })}
      onCommit={commit}
    />
  );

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
          <View style={styles.presets}>
            {BEAUTY_PRESETS.map((preset) => (
              <Pressable
                key={preset.key}
                style={[styles.presetChip, !params.enabled && styles.presetDisabled]}
                disabled={!params.enabled}
                onPress={() => applyPreset(preset.params)}
              >
                <Text style={styles.presetText}>{preset.label}</Text>
              </Pressable>
            ))}
          </View>

          <View style={styles.mirrorRow}>
            <View style={styles.mirrorTextWrap}>
              <Text style={styles.mirrorTitle}>左右镜像</Text>
              <Text style={styles.mirrorHint}>关闭为观众视角，打开后画面左右翻转（自拍镜像）</Text>
            </View>
            <Switch
              value={params.mirror}
              onValueChange={(v) => update({ mirror: v })}
              trackColor={{ false: "#334155", true: "#2563eb" }}
              thumbColor={params.mirror ? "#93c5fd" : "#64748b"}
              style={styles.switch}
            />
          </View>

          <Text style={styles.group}>肤质</Text>
          {slider("磨皮", "smooth")}
          {slider("美白", "white")}
          {slider("红润", "pink")}
          {slider("清晰", "sharpen")}
          {slider("对比度", "contrast")}
          {slider("饱和度", "saturation")}

          <Text style={styles.group}>脸型</Text>
          {slider("瘦脸", "slim")}
          {slider("大眼", "eye")}

          <Text style={styles.hint}>预览与推流共用同一滤镜，观众看到的一样</Text>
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
  presets: { flexDirection: "row", gap: 8, marginBottom: 6 },
  presetChip: {
    backgroundColor: "rgba(59,130,246,.16)",
    borderWidth: 1,
    borderColor: "rgba(96,165,250,.4)",
    borderRadius: 14,
    paddingHorizontal: 12,
    paddingVertical: 5,
  },
  presetDisabled: { opacity: 0.4, borderColor: "rgba(148,163,184,.2)" },
  presetText: { color: "#c7d2fe", fontSize: 12, fontWeight: "600" },
  mirrorRow: {
    flexDirection: "row",
    alignItems: "center",
    backgroundColor: "rgba(30,41,59,.55)",
    borderRadius: 8,
    paddingHorizontal: 10,
    paddingVertical: 6,
    marginBottom: 4,
  },
  mirrorTextWrap: { flex: 1, paddingRight: 8 },
  mirrorTitle: { color: "#cbd5e1", fontSize: 12, fontWeight: "600" },
  mirrorHint: { color: "#64748b", fontSize: 10, marginTop: 2 },
  group: {
    color: "#64748b",
    fontSize: 11,
    marginTop: 4,
    marginBottom: 2,
  },
  row: {
    flexDirection: "row",
    alignItems: "center",
    marginBottom: 6,
  },
  label: { color: "#8b97a8", fontSize: 12, width: 40 },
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
  hint: { color: "#475569", fontSize: 10, marginTop: 4 },
});
