import React, { useEffect, useState } from "react";
import {
  ActivityIndicator,
  Modal,
  Pressable,
  StyleSheet,
  Text,
  TextInput,
  View,
} from "react-native";
import { api } from "../api/client";
import { loadServerUrl, normalizeServerUrl, setServerUrl } from "../config";

interface Props {
  visible: boolean;
  /** 能不能关掉：全新安装、还不知道服务器地址时是 false（关掉就无处可去，所以也不显示「取消」） */
  closable?: boolean;
  onClose: () => void;
  /** 保存成功且换了服务器：登录态属于原服务器，调用方负责退出登录 */
  onSaved?: () => void;
}

/**
 * 服务器设置：同一个 APK 可以连任何一台部署了这个项目的服务器，
 * 不必为了改一个地址重新打包（以前地址是构建期写死的）。
 * 保存前先连一次公开配置接口做连通性测试，连不上就恢复原设置。
 */
export default function ServerScreen({ visible, closable = true, onClose, onSaved }: Props) {
  const [value, setValue] = useState("");
  const [current, setCurrent] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState("");
  const [msgOk, setMsgOk] = useState(false);

  useEffect(() => {
    if (!visible) return;
    setMsg("");
    setMsgOk(false);
    loadServerUrl().then((saved) => {
      setCurrent(saved);
      setValue(saved ?? "");
    });
  }, [visible]);

  const save = async () => {
    const input = value.trim();
    setBusy(true);
    setMsg("");
    try {
      if (!input) {
        // 留空 = 恢复为自动探测 / 打包时的默认地址
        const changed = !!current;
        await setServerUrl(null);
        setMsg("已恢复默认地址");
        setMsgOk(true);
        if (changed) onSaved?.();
        onClose();
        return;
      }
      const url = normalizeServerUrl(input);
      if (!url) {
        setMsg("地址格式不正确。示例：http://192.168.1.10:3000 或 https://live.example.com");
        return;
      }
      // 连通性测试：先切到新地址请求一次公开配置，失败则恢复原设置
      const previous = await loadServerUrl();
      await setServerUrl(url);
      try {
        await api.get("/system/config", false);
      } catch (e) {
        await setServerUrl(previous);
        setMsg(`连不上服务器（${url}）：${(e as Error).message}`);
        return;
      }
      setMsg("✓ 连接成功，已保存");
      setMsgOk(true);
      if (url !== previous) onSaved?.();
      onClose();
    } finally {
      setBusy(false);
    }
  };

  return (
    <Modal
      transparent
      visible={visible}
      onRequestClose={closable ? onClose : () => undefined}
      animationType="fade"
    >
      <Pressable style={styles.mask} onPress={busy || !closable ? undefined : onClose}>
        <Pressable style={styles.card} onPress={() => undefined}>
          <Text style={styles.title}>⚙ 服务器设置</Text>
          <Text style={styles.hint}>
            填你自己部署的服务器地址（协议 + 域名或 IP + 端口）。保存后会先测试能否连通。
          </Text>

          <TextInput
            style={styles.input}
            value={value}
            onChangeText={setValue}
            placeholder="https://live.example.com"
            placeholderTextColor="#64748b"
            autoCapitalize="none"
            autoCorrect={false}
            keyboardType="url"
            editable={!busy}
          />
          <Text style={styles.current}>
            {current ? `当前：${current}` : "当前：自动探测 / 打包时的默认地址"}
          </Text>

          {msg ? <Text style={[styles.msg, msgOk && styles.msgOk]}>{msg}</Text> : null}

          <Text style={styles.warn}>
            ⚠ 登录时输入的账号密码会发送到你在这里填写的服务器，请只填写你信任的站点。
          </Text>

          <Pressable style={[styles.btn, busy && styles.disabled]} disabled={busy} onPress={() => void save()}>
            {busy ? <ActivityIndicator color="#fff" /> : <Text style={styles.btnText}>测试并保存</Text>}
          </Pressable>
          {closable ? (
            <Pressable style={styles.ghost} disabled={busy} onPress={onClose}>
              <Text style={styles.ghostText}>取消</Text>
            </Pressable>
          ) : null}
        </Pressable>
      </Pressable>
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
  hint: { color: "#8b97a8", fontSize: 12, lineHeight: 18, marginBottom: 12 },
  input: {
    backgroundColor: "#0f1520",
    borderRadius: 10,
    borderWidth: 1,
    borderColor: "#22303f",
    color: "#fff",
    paddingHorizontal: 14,
    paddingVertical: 12,
    fontSize: 14,
  },
  current: { color: "#64748b", fontSize: 12, marginTop: 8 },
  msg: { color: "#f87171", fontSize: 12, marginTop: 8, lineHeight: 17 },
  msgOk: { color: "#34d399" },
  warn: { color: "#fbbf24", fontSize: 12, marginTop: 12, lineHeight: 18 },
  btn: {
    backgroundColor: "#2563eb",
    borderRadius: 10,
    paddingVertical: 12,
    alignItems: "center",
    marginTop: 16,
  },
  btnText: { color: "#fff", fontWeight: "700", fontSize: 15 },
  ghost: { alignItems: "center", paddingVertical: 12, marginTop: 4 },
  ghostText: { color: "#8b97a8", fontSize: 14 },
  disabled: { opacity: 0.5 },
});
