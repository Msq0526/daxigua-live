import React from "react";
import { Pressable, StyleSheet, Text, View } from "react-native";

interface Props {
  icon: string;
  label: string;
  /** 右上角的数字角标（待处理数量）；0 / 不传 = 不显示 */
  badge?: number;
  /** 进行中的小圆点（通话中 / 等待接通） */
  dot?: boolean;
  /** 对应的弹层正开着 */
  active?: boolean;
  onPress: () => void;
}

/** 直播间 / 开播页底部工具栏的一个入口：想用什么再拉开，不把功能平铺在页面上 */
export default function ToolButton({ icon, label, badge, dot, active, onPress }: Props) {
  return (
    <Pressable
      onPress={onPress}
      style={({ pressed }) => [styles.tool, active && styles.toolActive, pressed && styles.toolPressed]}
      accessibilityRole="button"
      accessibilityLabel={label}
    >
      <Text style={styles.toolIcon}>{icon}</Text>
      <Text style={[styles.toolLabel, active && styles.toolLabelActive]}>{label}</Text>
      {!!badge ? (
        <View style={styles.toolBadge}>
          <Text style={styles.toolBadgeText}>{badge > 99 ? "99+" : badge}</Text>
        </View>
      ) : null}
      {dot && !badge ? <View style={styles.toolDot} /> : null}
    </Pressable>
  );
}

const styles = StyleSheet.create({
  tool: {
    flexGrow: 1,
    alignItems: "center",
    paddingVertical: 6,
    borderRadius: 12,
    borderWidth: 1,
    borderColor: "transparent",
    marginHorizontal: 2,
  },
  toolActive: { backgroundColor: "rgba(10,132,255,.16)", borderColor: "rgba(10,132,255,.5)" },
  toolPressed: { opacity: 0.7 },
  toolIcon: { fontSize: 20, lineHeight: 24 },
  toolLabel: { color: "#94a3b8", fontSize: 11, marginTop: 2, fontWeight: "600" },
  toolLabelActive: { color: "#e2e8f0" },
  toolBadge: {
    position: "absolute",
    top: 0,
    right: 10,
    minWidth: 17,
    height: 17,
    paddingHorizontal: 4,
    borderRadius: 9,
    backgroundColor: "#ff453a",
    alignItems: "center",
    justifyContent: "center",
  },
  toolBadgeText: { color: "#fff", fontSize: 10, fontWeight: "700" },
  toolDot: { position: "absolute", top: 6, right: 20, width: 8, height: 8, borderRadius: 4, backgroundColor: "#30d158" },
});
