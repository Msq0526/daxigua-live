import React from "react";
import { ActivityIndicator, Pressable, StyleSheet, Text, View } from "react-native";

export type PaywallKind = "trial_expired" | "insufficient_balance" | "site_trial_expired";

interface Props {
  kind: PaywallKind;
  /** VIP 价格（币）与时长（小时） */
  vipPriceCoins?: number;
  vipDurationHours?: number;
  /** 房间单价（币/分钟），余额不足时展示 */
  pricePerMinCoins?: number;
  busy?: boolean;
  /** 购买失败等信息 */
  message?: string;
  onPurchase?: () => void;
  /** 去充值：跳到现有充值入口（我的页） */
  onRecharge?: () => void;
  onExit: () => void;
}

/**
 * 付费墙：覆盖在播放器上。
 * - trial_expired：付费房试看结束（服务端 watch_trials 粘性记录，购买 VIP 是唯一恢复方式）
 * - insufficient_balance：付费房余额不足，App 内不放收款码，引导去充值页
 * - site_trial_expired：全站直播免费试看 180 秒到期（含 redirect 源房），开通会员畅看全部直播
 */
export default function PaywallOverlay({
  kind,
  vipPriceCoins,
  vipDurationHours,
  pricePerMinCoins,
  busy = false,
  message,
  onPurchase,
  onRecharge,
  onExit,
}: Props) {
  const balance = kind === "insufficient_balance";
  const siteTrial = kind === "site_trial_expired";
  const title = balance ? "余额不足" : siteTrial ? "试看结束" : "试看结束";
  const desc = balance
    ? `本直播间 ${pricePerMinCoins ?? 0} 币/分钟，余额不足，请先充值`
    : siteTrial
      ? `免费试看已结束，开通会员 ${vipPriceCoins ?? 0} 币 / ${vipDurationHours ?? 24} 小时畅看全部直播`
      : `开通会员 ${vipPriceCoins ?? 0} 币 / ${vipDurationHours ?? 24} 小时畅看`;
  const hint = balance
    ? "充值入口在「我的」页面，到账由后台人工核对"
    : siteTrial
      ? "开通后有效期内畅看全部直播间"
      : "西瓜币不够开会员？退出后在「我的」页充值";
  return (
    <View style={styles.overlay}>
      <View style={styles.card}>
        <Text style={styles.emoji}>{balance ? "💸" : siteTrial ? "🎬" : "🔒"}</Text>
        <Text style={styles.title}>{title}</Text>
        <Text style={styles.desc}>{desc}</Text>
        {message ? <Text style={styles.msg}>{message}</Text> : null}

        {balance ? (
          <Pressable style={styles.primaryBtn} onPress={onRecharge}>
            <Text style={styles.primaryText}>去充值</Text>
          </Pressable>
        ) : (
          <Pressable style={styles.primaryBtn} disabled={busy} onPress={onPurchase}>
            {busy ? (
              <ActivityIndicator color="#fff" />
            ) : (
              <Text style={styles.primaryText}>开通会员</Text>
            )}
          </Pressable>
        )}

        <Pressable style={styles.ghostBtn} onPress={onExit}>
          <Text style={styles.ghostText}>{balance ? "退出" : "退出直播间"}</Text>
        </Pressable>

        <Text style={styles.hint}>{hint}</Text>
      </View>
    </View>
  );
}

const styles = StyleSheet.create({
  overlay: {
    position: "absolute",
    top: 0,
    left: 0,
    right: 0,
    bottom: 0,
    backgroundColor: "rgba(2,6,17,.82)",
    alignItems: "center",
    justifyContent: "center",
    padding: 20,
    zIndex: 20,
  },
  card: {
    width: "100%",
    backgroundColor: "#141a24",
    borderRadius: 16,
    padding: 20,
    alignItems: "center",
    borderWidth: 1,
    borderColor: "#31405c",
  },
  emoji: { fontSize: 34 },
  title: { color: "#f1f5f9", fontSize: 17, fontWeight: "700", marginTop: 8 },
  desc: { color: "#94a3b8", fontSize: 13, marginTop: 8, textAlign: "center" },
  msg: { color: "#f87171", fontSize: 12, marginTop: 8, textAlign: "center" },
  primaryBtn: {
    marginTop: 16,
    backgroundColor: "#d97706",
    borderRadius: 10,
    paddingVertical: 11,
    paddingHorizontal: 28,
    alignItems: "center",
    minWidth: 160,
  },
  primaryText: { color: "#fff", fontWeight: "700", fontSize: 14 },
  ghostBtn: {
    marginTop: 10,
    borderRadius: 10,
    paddingVertical: 9,
    paddingHorizontal: 24,
    borderWidth: 1,
    borderColor: "#475569",
  },
  ghostText: { color: "#cbd5e1", fontSize: 13 },
  hint: { color: "#64748b", fontSize: 11, marginTop: 12, textAlign: "center" },
});
