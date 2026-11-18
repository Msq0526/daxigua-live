import React, { useCallback, useEffect, useMemo, useState } from "react";
import {
  ActivityIndicator,
  Modal,
  Pressable,
  StyleSheet,
  Text,
  View,
} from "react-native";
import { encode as qrEncode } from "uqr";
import { systemApi } from "../api/client";

/**
 * 全局客服悬浮球 + 客服中心弹窗（与 Web 客服入口同款逻辑）：
 * - 悬浮球：绝对定位右下（bottom:96 避开底部 tab 栏），48px 圆 + 🍉/客服 emoji + 半透明底；
 *   由父级（App Shell）在开播全屏(BroadcastScreen)与房间播放页(RoomScreen)时不渲染。
 * - 点击弹 Modal 卡片：客服 QQ 二维码（uqr 生成矩阵，同充值二维码方案）+ QQ 号 + 引导文案 + 工作时间；
 *   QQ 号来自 systemApi.config().customerServiceQq，为空显示「客服暂未上线」。
 * - 打开/关闭用 useState 即可（每次打开 App 重置，不持久化）。
 */

/** uqr 二维码矩阵（同 MeScreen 充值二维码方案）：白底、四周留 2 模块静区 */
function QrMatrix({ text, size }: { text: string; size: number }) {
  const qr = useMemo(() => qrEncode(text), [text]);
  const n = qr.data.length;
  const quiet = 2; // 四周留 2 模块白边，保证对比度
  const cellPercent = 100 / (n + quiet * 2);
  const cells: { left: string; top: string }[] = [];
  for (let r = 0; r < n; r++) {
    for (let c = 0; c < n; c++) {
      if (qr.data[r][c]) {
        cells.push({
          left: ((c + quiet) * cellPercent).toFixed(3) + "%",
          top: ((r + quiet) * cellPercent).toFixed(3) + "%",
        });
      }
    }
  }
  return (
    <View style={[styles.qrMatrix, { width: size, height: size }]}>
      {cells.map((p, i) => (
        <View
          key={i}
          style={{
            position: "absolute",
            left: p.left,
            top: p.top,
            width: cellPercent + "%",
            height: cellPercent + "%",
            backgroundColor: "#111827",
          }}
        />
      ))}
    </View>
  );
}

export default function CustomerServiceBall() {
  const [open, setOpen] = useState(false);
  /** null=加载中；""=配置为空/拉取失败 → 客服暂未上线 */
  const [qq, setQq] = useState<string | null>(null);

  // 每次打开弹窗拉最新配置（customerServiceQq 为公开配置字段）
  const loadConfig = useCallback(async () => {
    setQq(null);
    try {
      const cfg = await systemApi.config();
      setQq((cfg.customerServiceQq ?? "").trim());
    } catch {
      setQq("");
    }
  }, []);

  useEffect(() => {
    if (open) void loadConfig();
  }, [open, loadConfig]);

  return (
    <>
      {/* 悬浮球：右下角，避开底部 tab 栏（bottom:96） */}
      <Pressable
        style={styles.ball}
        onPress={() => setOpen(true)}
        accessibilityRole="button"
        accessibilityLabel="客服"
      >
        <Text style={styles.ballEmoji}>🍉</Text>
        <Text style={styles.ballText}>客服</Text>
      </Pressable>

      {/* 客服中心弹窗 */}
      <Modal visible={open} transparent animationType="fade" onRequestClose={() => setOpen(false)}>
        <View style={styles.mask}>
          <Pressable style={styles.maskTouch} onPress={() => setOpen(false)} />
          <View style={styles.card}>
            <Text style={styles.title}>💬 客服中心</Text>

            {qq === null ? (
              <View style={styles.centerRow}>
                <ActivityIndicator color="#60a5fa" />
              </View>
            ) : qq === "" ? (
              <View style={styles.emptyBox}>
                <Text style={styles.emptyEmoji}>🛰️</Text>
                <Text style={styles.emptyText}>客服暂未上线</Text>
              </View>
            ) : (
              <>
                <View style={styles.qrBox}>
                  <QrMatrix text={qq} size={220} />
                </View>
                <Text style={styles.qqText}>客服 QQ：{qq}</Text>
                <Text style={styles.hint}>扫码添加客服 QQ</Text>
                <Text style={styles.workTime}>
                  工作时间：每日 9:00 - 24:00{"\n"}添加时请备注您的用户昵称，方便快速处理
                </Text>
              </>
            )}

            <Pressable style={styles.closeBtn} onPress={() => setOpen(false)}>
              <Text style={styles.closeText}>关闭</Text>
            </Pressable>
          </View>
        </View>
      </Modal>
    </>
  );
}

const styles = StyleSheet.create({
  ball: {
    position: "absolute",
    right: 16,
    bottom: 96,
    width: 48,
    height: 48,
    borderRadius: 24,
    backgroundColor: "rgba(15,21,32,.72)",
    borderWidth: 1,
    borderColor: "rgba(96,165,250,.45)",
    alignItems: "center",
    justifyContent: "center",
    zIndex: 50,
    elevation: 8,
  },
  ballEmoji: { fontSize: 20, lineHeight: 24 },
  ballText: { color: "#cbd5e1", fontSize: 8, marginTop: 1, fontWeight: "600" },
  mask: { flex: 1, backgroundColor: "rgba(2,6,17,.65)", alignItems: "center", justifyContent: "center" },
  maskTouch: { position: "absolute", top: 0, left: 0, right: 0, bottom: 0 },
  card: {
    width: 300,
    backgroundColor: "#10192b",
    borderRadius: 16,
    paddingHorizontal: 18,
    paddingVertical: 18,
    borderWidth: 1,
    borderColor: "#26314a",
  },
  title: { color: "#f1f5f9", fontSize: 17, fontWeight: "700", marginBottom: 12 },
  centerRow: { paddingVertical: 40, alignItems: "center" },
  qrBox: { alignSelf: "center", padding: 8, backgroundColor: "#fff", borderRadius: 12 },
  qrMatrix: { backgroundColor: "#fff", borderRadius: 6, overflow: "hidden" },
  qqText: { color: "#f1f5f9", fontSize: 15, fontWeight: "700", textAlign: "center", marginTop: 14 },
  hint: { color: "#8b97a8", fontSize: 12, textAlign: "center", marginTop: 6 },
  workTime: { color: "#64748b", fontSize: 11, textAlign: "center", marginTop: 10, lineHeight: 17 },
  emptyBox: { alignItems: "center", paddingVertical: 36 },
  emptyEmoji: { fontSize: 30 },
  emptyText: { color: "#94a3b8", fontSize: 14, marginTop: 10 },
  closeBtn: {
    marginTop: 16,
    borderRadius: 10,
    borderWidth: 1,
    borderColor: "#31405c",
    paddingVertical: 11,
    alignItems: "center",
  },
  closeText: { color: "#cbd5e1", fontSize: 13, fontWeight: "600" },
});
