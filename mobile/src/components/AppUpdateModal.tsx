import React from "react";
import { Modal, Pressable, StyleSheet, Text, View } from "react-native";
import { useAppUpdate } from "../update/AppUpdateContext";

/** 字节数 → MB（保留 1 位小数） */
function fmtMb(bytes: number): string {
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

/**
 * 新版本下载弹窗：发现新版本后自动开始下载时弹出（启动检查 /「我的」里手动检查都一样）。
 * 下载中显示进度条和「取消」；失败显示「重试」。下载完成后弹窗关闭，改用询问框问是否立即安装。
 */
export default function AppUpdateModal() {
  const { state, cancelDownload, retryDownload } = useAppUpdate();
  const downloading = state.status === "downloading";
  const failed = state.status === "failed";
  // 服务器没给 Content-Length 时，用接口报告的安装包大小算进度
  const total = state.totalBytes > 0 ? state.totalBytes : state.sizeBytes ?? 0;
  const percent = downloading && total > 0 ? Math.min(100, Math.floor((state.receivedBytes / total) * 100)) : 0;
  const progressText =
    total > 0
      ? `正在下载 · ${percent}%（${fmtMb(state.receivedBytes)} / ${fmtMb(total)}）`
      : `正在下载 · ${fmtMb(state.receivedBytes)}`;

  return (
    <Modal transparent visible={downloading || failed} animationType="fade" onRequestClose={cancelDownload}>
      <View style={styles.mask}>
        <View style={styles.card}>
          <Text style={styles.title}>发现新版本{state.version ? ` v${state.version}` : ""}</Text>
          {failed ? (
            <>
              <Text style={styles.error}>下载失败，请稍后重试</Text>
              <View style={styles.row}>
                <Pressable style={[styles.btn, styles.btnEqual, styles.btnGhost]} onPress={cancelDownload}>
                  <Text style={styles.btnGhostText}>取消</Text>
                </Pressable>
                <Pressable style={[styles.btn, styles.btnEqual]} onPress={retryDownload}>
                  <Text style={styles.btnText}>重试</Text>
                </Pressable>
              </View>
            </>
          ) : (
            <>
              <View style={styles.track}>
                <View style={[styles.bar, { width: `${percent}%` }]} />
              </View>
              <Text style={styles.hint}>{progressText}</Text>
              <Pressable style={[styles.btn, styles.btnGhost]} onPress={cancelDownload}>
                <Text style={styles.btnGhostText}>取消</Text>
              </Pressable>
            </>
          )}
        </View>
      </View>
    </Modal>
  );
}

const styles = StyleSheet.create({
  mask: {
    flex: 1,
    backgroundColor: "rgba(0,0,0,0.65)",
    alignItems: "center",
    justifyContent: "center",
    padding: 24,
  },
  card: { width: "100%", backgroundColor: "#141a24", borderRadius: 16, padding: 20 },
  title: { color: "#fff", fontSize: 17, fontWeight: "700", marginBottom: 8 },
  track: {
    height: 8,
    borderRadius: 4,
    backgroundColor: "#0f1520",
    borderWidth: 1,
    borderColor: "#22303f",
    marginTop: 8,
    overflow: "hidden",
  },
  bar: { height: "100%", backgroundColor: "#2563eb", borderRadius: 4 },
  hint: { color: "#8b97a8", fontSize: 12, lineHeight: 18, marginTop: 10 },
  error: { color: "#f87171", fontSize: 13, lineHeight: 20 },
  row: { flexDirection: "row", gap: 10 },
  // 按钮本身不带 flex：在竖向、高度自适应的卡片里 flex: 1 会让它的高度塌成只剩内边距，文字被裁掉（真机上「取消」是个空框）
  btn: {
    backgroundColor: "#2563eb",
    borderRadius: 10,
    paddingVertical: 12,
    alignItems: "center",
    marginTop: 16,
  },
  // 「取消 / 重试」并排时两个按钮平分一行
  btnEqual: { flex: 1 },
  btnText: { color: "#fff", fontWeight: "700", fontSize: 15 },
  btnGhost: { backgroundColor: "transparent", borderWidth: 1, borderColor: "#475569" },
  btnGhostText: { color: "#cbd5e1", fontWeight: "700", fontSize: 15 },
});
