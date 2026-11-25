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
import {
  loadServerUrl,
  normalizeServerUrl,
  serverCandidates,
  setServerUrls,
} from "../config";

interface Props {
  visible: boolean;
  /** 能不能关掉：全新安装、还不知道服务器地址时是 false（关掉就无处可去，所以也不显示「取消」） */
  closable?: boolean;
  onClose: () => void;
  /** 保存成功且换了服务器：登录态属于原服务器，调用方负责退出登录 */
  onSaved?: () => void;
}

/** 连通性探测：请求公开配置接口；8 秒超时，任何网络错误都算不通 */
async function probe(base: string): Promise<boolean> {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 8000);
  try {
    const res = await fetch(`${base}/api/system/config`, { signal: ctrl.signal });
    return res.ok;
  } catch {
    return false;
  } finally {
    clearTimeout(timer);
  }
}

/**
 * 服务器设置：同一个 APK 可以连任何一台部署了这个项目的服务器，不必为了改地址重新打包。
 * 支持填多个地址（每行一个）：第一个是首选，打不开时 App 会自动尝试下一个——
 * 主域名被封 / 换域名时不用重新发版，后台改「备用域名」或用户自己加一行即可。
 * 保存前逐个测连通性，能通的排到前面当首选。
 */
export default function ServerScreen({ visible, closable = true, onClose, onSaved }: Props) {
  const [value, setValue] = useState("");
  const [current, setCurrent] = useState<string[]>([]);
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState("");
  const [msgOk, setMsgOk] = useState(false);

  useEffect(() => {
    if (!visible) return;
    setMsg("");
    setMsgOk(false);
    loadServerUrl().then(() => {
      const list = serverCandidates();
      setCurrent(list);
      setValue(list.join("\n"));
    });
  }, [visible]);

  const save = async () => {
    const lines = value
      .split(/[\n,，\s]+/)
      .map((s) => s.trim())
      .filter(Boolean);
    setBusy(true);
    setMsg("");
    try {
      if (lines.length === 0) {
        // 留空 = 恢复为自动探测 / 打包时的默认地址
        const changed = serverCandidates().length > 0;
        await setServerUrls([]);
        setMsg("已恢复默认地址");
        setMsgOk(true);
        if (changed) onSaved?.();
        onClose();
        return;
      }
      const urls: string[] = [];
      const invalid: string[] = [];
      for (const line of lines) {
        const u = normalizeServerUrl(line);
        if (!u) invalid.push(line);
        else if (!urls.includes(u)) urls.push(u);
      }
      if (invalid.length) {
        setMsg(`地址格式不正确：${invalid.join("、")}。示例：https://live.example.com`);
        return;
      }

      // 逐个探测：能通的排前面（第一个作为首选），都不通的保留在末尾备用
      const reachable: string[] = [];
      const unreachable: string[] = [];
      for (const u of urls) {
        // eslint-disable-next-line no-await-in-loop
        (await probe(u)) ? reachable.push(u) : unreachable.push(u);
      }
      if (reachable.length === 0) {
        setMsg("这些地址都连不上，请检查域名 / 端口 / 服务器是否已启动");
        return;
      }
      const ordered = [...reachable, ...unreachable];
      const previous = serverCandidates();
      await setServerUrls(ordered);
      setCurrent(ordered);
      const backupNote = reachable.length > 1 ? `，已记录 ${reachable.length} 个可用地址` : "";
      const failNote = unreachable.length ? `；${unreachable.length} 个暂时连不上，已留作备用` : "";
      setMsg(`✓ 连接成功：${reachable[0]}${backupNote}${failNote}`);
      setMsgOk(true);
      if (previous[0] !== ordered[0]) onSaved?.();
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
            填你自己部署的服务器地址（协议 + 域名或 IP + 端口）。可以填多个，每行一个：第一个是首选，
            打不开时 App 会自动切换到下一个。保存前会逐个测试连通性。
          </Text>

          <TextInput
            style={styles.input}
            value={value}
            onChangeText={setValue}
            placeholder={"https://live.example.com\nhttps://backup.example.com"}
            placeholderTextColor="#64748b"
            autoCapitalize="none"
            autoCorrect={false}
            keyboardType="url"
            multiline
            numberOfLines={4}
            editable={!busy}
          />
          <Text style={styles.current} numberOfLines={3}>
            {current.length
              ? `当前：${current.join("  →  ")}`
              : "当前：自动探测 / 打包时的默认地址"}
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
    minHeight: 96,
    textAlignVertical: "top",
  },
  current: { color: "#64748b", fontSize: 12, marginTop: 8, lineHeight: 17 },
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
