import React from "react";
import { ActivityIndicator, Pressable, StyleSheet, Text, View } from "react-native";

export type PaywallKind = "trial_expired" | "insufficient_balance" | "site_trial_expired";

interface Props {
  kind: PaywallKind;
  /** VIP 价格（币）与时长（小时）：没拿到档位时的兜底文案 */
  vipPriceCoins?: number;
  vipDurationHours?: number;
  /** 会员档位（后台配置的）：有档位时文案写「X 币起」，不再写死「500 币 / 24 小时」 */
  vipTiers?: { days: number; coins: number; permanent?: boolean; label?: string }[];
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
 * - trial_expired：免费试看结束（服务端按账号在所有直播间累计，换房间不重新计时；开通会员是唯一恢复方式）
 * - insufficient_balance：付费房余额不足，App 内不放收款码，引导去充值页
 */
export default function PaywallOverlay({
  kind,
  vipPriceCoins,
  vipDurationHours,
  vipTiers,
  pricePerMinCoins,
  busy = false,
  message,
  onPurchase,
  onRecharge,
  onExit,
}: Props) {
  const balance = kind === "insufficient_balance";
  const title = balance ? "余额不足" : "试看结束";
  const tierCoins = (vipTiers ?? []).map((t) => t.coins).filter((c) => c > 0);
  const vipText =
    tierCoins.length > 0
      ? `开通会员 ${Math.min(...tierCoins)} 币起${tierCoins.length > 1 ? `（${tierCoins.length} 档可选）` : ""}畅看全部直播间`
      : `开通会员 ${vipPriceCoins ?? 0} 币 / ${vipDurationHours ?? 24} 小时畅看全部直播间`;
  const desc = balance
    ? `本直播间 ${pricePerMinCoins ?? 0} 币/分钟，余额不足，请先充值`
    : `免费试看已结束，${vipText}`;
  const hint = balance
    ? "充值入口在「我的」页面，到账由后台人工核对"
    : "试看额度在所有直播间累计，换房间不会重新计时；西瓜币不够可退出后在「我的」页充值";
  return (
    <View style={styles.overlay}>
      <View style={styles.card}>
        <Text style={styles.emoji}>{balance ? "💸" : "🎬"}</Text>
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
