import React, { useEffect, type ReactNode } from "react";
import {
  Animated,
  Dimensions,
  Modal,
  Pressable,
  ScrollView,
  StyleSheet,
  Text,
  View,
} from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";

interface Props {
  visible: boolean;
  title: string;
  onClose: () => void;
  /** 不限制高度，由内容撑开（内容多时内部滚动，最高约 72% 屏高） */
  children: ReactNode;
}

const SCREEN_H = Dimensions.get("window").height;

/**
 * 底部弹层：直播间里的礼物 / 连麦 / 私密通话 / 红包抽奖都收在这里。
 * 页面上只留一排入口，想用什么再拉开，不用把所有功能平铺在页面上。
 * 点遮罩或安卓返回键收起。
 */
export default function BottomSheet({ visible, title, onClose, children }: Props) {
  const insets = useSafeAreaInsets();
  const slide = React.useRef(new Animated.Value(0)).current;

  useEffect(() => {
    if (visible) {
      // 从底部滑入
      slide.setValue(0);
      Animated.timing(slide, { toValue: 1, duration: 240, useNativeDriver: true }).start();
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [visible]);

  return (
    <Modal
      transparent
      visible={visible}
      animationType="fade"
      statusBarTranslucent
      onRequestClose={onClose}
    >
      <Pressable style={styles.mask} onPress={onClose}>
        {/* 拦住冒泡：点面板内部不关闭 */}
        <Pressable onPress={() => undefined}>
          <Animated.View
            style={[
              styles.panel,
              { paddingBottom: insets.bottom + 12, transform: [{ translateY: Animated.multiply(Animated.subtract(slide, 1), 320) }] },
            ]}
          >
            <View style={styles.handle} />
            <View style={styles.head}>
              <Text style={styles.title}>{title}</Text>
              <Pressable onPress={onClose} hitSlop={10} style={styles.close} accessibilityLabel="收起">
                <Text style={styles.closeText}>✕</Text>
              </Pressable>
            </View>
            <ScrollView style={{ maxHeight: SCREEN_H * 0.62 }} keyboardShouldPersistTaps="handled" showsVerticalScrollIndicator={false}>
              {children}
            </ScrollView>
          </Animated.View>
        </Pressable>
      </Pressable>
    </Modal>
  );
}

const styles = StyleSheet.create({
  mask: {
    flex: 1,
    backgroundColor: "rgba(2,6,17,0.62)",
    justifyContent: "flex-end",
  },
  panel: {
    backgroundColor: "#12161f",
    borderTopLeftRadius: 22,
    borderTopRightRadius: 22,
    paddingHorizontal: 16,
    paddingTop: 8,
    borderWidth: 1,
    borderColor: "rgba(148,163,184,0.14)",
  },
  handle: {
    alignSelf: "center",
    width: 38,
    height: 4,
    borderRadius: 2,
    backgroundColor: "rgba(148,163,184,0.35)",
    marginBottom: 10,
  },
  head: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    marginBottom: 12,
  },
  title: { color: "#f1f5f9", fontSize: 16, fontWeight: "700" },
  close: {
    width: 30,
    height: 30,
    borderRadius: 15,
    backgroundColor: "rgba(148,163,184,0.12)",
    alignItems: "center",
    justifyContent: "center",
  },
  closeText: { color: "#cbd5e1", fontSize: 14 },
});
