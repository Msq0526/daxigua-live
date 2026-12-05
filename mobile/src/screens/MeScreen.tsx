import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  ActivityIndicator,
  Alert,
  Image,
  Linking,
  Pressable,
  ScrollView,
  StyleSheet,
  Text,
  TextInput,
  View,
} from "react-native";
import { encode as qrEncode } from "uqr";
import { api, sessionApi, systemApi, vipApi, walletApi, type LiveSessionItem, type VipStatus } from "../api/client";
import { APP_VERSION } from "../api/app-update";
import { absoluteUrl } from "../config";
import { useAuth } from "../auth/AuthContext";
import { useAppUpdate } from "../update/AppUpdateContext";
import ProfileScreen from "./ProfileScreen";
import ServerScreen from "./ServerScreen";

interface Order {
  orderId: string;
  /** 金额（元） */
  amount: number;
  coins: number;
  status: string;
  remarkCode: string;
  createdAt?: number;
  provider: string;
}

/** create-order 返回的渠道支付参数：epay/alipay=form（自动提交表单）、wechat=qrcode（Native code_url） */
interface PayResult {
  type: "form" | "url" | "qrcode";
  payload: string;
}

/** 等待支付的网关订单 */
interface GatewayOrder {
  orderId: string;
  amount: number;
  coins: number;
  provider: string;
  kind: "redirect" | "qrcode";
  /** redirect=系统浏览器地址；qrcode=微信 Native code_url */
  target: string;
}

const STATUS_TEXT: Record<string, string> = {
  pending: "待转账",
  created: "待转账",
  pending_review: "待核对",
  completed: "已完成",
  paid: "已完成",
  failed: "已驳回",
  expired: "已过期",
};

const PROV_TEXT: Record<string, string> = {
  epay: "易支付",
  alipay: "支付宝",
  wechat: "微信",
  manual: "收款码",
};

/** 快捷金额（元） */
const QUICK_AMOUNTS = [1, 5, 10, 50, 100];

/** 场次列表每页条数（my-sessions 服务端上限 100） */
const SESSION_PAGE_SIZE = 20;

/** 开播时间戳 → 「YYYY-MM-DD HH:mm」（my-sessions started_at 为毫秒） */
function fmtSessionTime(ms: number): string {
  const d = new Date(ms);
  if (Number.isNaN(d.getTime())) return "--";
  const p = (x: number) => String(x).padStart(2, "0");
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
}

/** 场次时长文案：ended_at 缺失（仍在播）按当前时间计 */
function fmtSessionDuration(startedAt: number, endedAt: number | null): string {
  const end = endedAt && endedAt > 0 ? endedAt : Date.now();
  const sec = Math.max(0, Math.floor((end - startedAt) / 1000));
  const h = Math.floor(sec / 3600);
  const m = Math.floor((sec % 3600) / 60);
  if (h > 0) return `${h}小时${m}分`;
  return `${m}分钟`;
}

type RechargeChannel = "epay" | "alipay" | "wechat" | "manual";

const CHANNELS: { key: RechargeChannel; label: string }[] = [
  { key: "epay", label: "易支付" },
  { key: "alipay", label: "支付宝" },
  { key: "wechat", label: "微信" },
  { key: "manual", label: "收款码" },
];

function decodeEntities(s: string): string {
  return s
    .split("&quot;").join('"')
    .split("&lt;").join("<")
    .split("&gt;").join(">")
    .split("&amp;").join("&");
}

/** 读取 HTML 属性值（不依赖正则） */
function readAttr(tag: string, name: string): string | null {
  const marker = name + '="';
  const i = tag.indexOf(marker);
  if (i < 0) return null;
  const rest = tag.slice(i + marker.length);
  const j = rest.indexOf('"');
  if (j < 0) return null;
  return decodeEntities(rest.slice(0, j));
}

/**
 * 把网关返回的自动提交表单转成 GET 跳转 URL：
 * 易支付/支付宝 page.pay 的下单参数同样接受 GET 查询串，无需 WebView 即可用系统浏览器打开。
 */
function formToGetUrl(html: string): string | null {
  const action = readAttr(html, "action");
  if (!action) return null;
  const parts: string[] = [];
  let idx = html.indexOf("<input");
  while (idx >= 0) {
    const end = html.indexOf(">", idx);
    const tag = html.slice(idx, end > 0 ? end : idx + 200);
    const name = readAttr(tag, "name");
    const value = readAttr(tag, "value");
    if (name) parts.push(name + "=" + encodeURIComponent(value ?? ""));
    idx = html.indexOf("<input", idx + 6);
  }
  if (parts.length === 0) return null;
  const sep = action.indexOf("?") >= 0 ? "&" : "?";
  return action + sep + parts.join("&");
}

/** 到期时间容错：支持秒/毫秒时间戳与 ISO 字符串，解析失败返回空串 */
function formatExpiry(v: number | string | undefined): string {
  if (v === undefined || v === null || v === "") return "";
  const n = typeof v === "number" ? v : Number(v);
  const fmt = (d: Date): string => {
    const p = (x: number) => String(x).padStart(2, "0");
    return d.getFullYear() + "-" + p(d.getMonth() + 1) + "-" + p(d.getDate()) + " " + p(d.getHours()) + ":" + p(d.getMinutes());
  };
  if (Number.isFinite(n) && n > 0) {
    const ms = n < 1e12 ? n * 1000 : n; // 秒 / 毫秒时间戳
    const d = new Date(ms);
    if (!Number.isNaN(d.getTime())) return fmt(d);
  }
  const d2 = new Date(v);
  if (!Number.isNaN(d2.getTime())) return fmt(d2);
  return "";
}

/** 微信 Native 二维码（weixin://wxpay/bizpayurl?...）→ 用任意扫码 App / 微信扫一扫识别 */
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
  const px = Math.round((size * cellPercent) / 100 * 10) / 10;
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

export default function MeScreen() {
  const { user, logout, refresh, recheckServer } = useAuth();
  /** 服务器设置弹窗：换了服务器后当前登录态作废（属于原服务器），退出登录 */
  const [serverOpen, setServerOpen] = useState(false);
  /** admin（超管）App 端只读：隐藏充值/提现，展示只读配置卡 */
  const isAdmin = user?.isSuperAdmin === true;
  const [showProfile, setShowProfile] = useState(false);
  const [coins, setCoins] = useState<number | null>(null);
  const [orders, setOrders] = useState<Order[]>([]);
  const [sys, setSys] = useState<{
    currencyName: string;
    currencySymbol: string;
    coinRatio: number;
    manualQrAlipay: string;
    manualQrWechat: string;
    manualPayTip: string;
  } | null>(null);
  const [yuan, setYuan] = useState("5");
  const [channel, setChannel] = useState<RechargeChannel>("epay");
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState("");
  const [msgWarn, setMsgWarn] = useState(false);
  const [gatewayOrder, setGatewayOrder] = useState<GatewayOrder | null>(null);
  const [syncing, setSyncing] = useState(false);
  const [syncingOrderId, setSyncingOrderId] = useState<string | null>(null);
  const [vip, setVip] = useState<VipStatus | null>(null);
  const [pvPkgs, setPkgs] = useState<{ days: number; coins: number; permanent?: boolean; label?: string }[]>([]);
  const [pkgPicked, setPkgPicked] = useState(0);
  const [vipBusy, setVipBusy] = useState(false);
  const [confirming, setConfirming] = useState(false);
  const [vipMsg, setVipMsg] = useState("");
  /** admin 只读：公开系统配置（/system/config + /system/features） */
  const [adminCfg, setAdminCfg] = useState<{
    currencyName: string;
    coinRatio: number;
    vipPriceCoins?: number;
    vipDurationHours?: number;
    paidRoomEnabled?: boolean;
    categories?: string[];
    registrationEnabled?: boolean;
  } | null>(null);
  /** 直播收益：入口切换 + 场次分页列表（my-sessions，snake_case 字段原样使用） */
  const [showSessions, setShowSessions] = useState(false);
  const [sessions, setSessions] = useState<LiveSessionItem[]>([]);
  const [sessionTotal, setSessionTotal] = useState(0);
  const [sessionPage, setSessionPage] = useState(1);
  const [sessionLoading, setSessionLoading] = useState(false);
  const [sessionLoadingMore, setSessionLoadingMore] = useState(false);
  const [sessionError, setSessionError] = useState("");
  const syncingRef = useRef(false);
  /** 检查更新：进行中时行内转圈，且不响应重复点击 */
  const update = useAppUpdate();
  const [checkingUpdate, setCheckingUpdate] = useState(false);
  const checkingUpdateRef = useRef(false);

  /** 场次列表首页（进收益页时拉取） */
  const loadSessions = useCallback(async () => {
    setSessionLoading(true);
    setSessionError("");
    try {
      const r = await sessionApi.list(1, SESSION_PAGE_SIZE);
      setSessions(r.items ?? []);
      setSessionTotal(r.total ?? 0);
      setSessionPage(1);
    } catch (e) {
      setSessionError((e as Error).message);
    } finally {
      setSessionLoading(false);
    }
  }, []);

  /** 加载更多（追加到列表，按 total 判断是否还有下一页） */
  const loadMoreSessions = useCallback(async () => {
    if (sessionLoadingMore || sessionLoading) return;
    if (sessions.length >= sessionTotal) return;
    setSessionLoadingMore(true);
    try {
      const next = sessionPage + 1;
      const r = await sessionApi.list(next, SESSION_PAGE_SIZE);
      setSessions((prev) => {
        const seen = new Set(prev.map((x) => x.id));
        return [...prev, ...(r.items ?? []).filter((x) => !seen.has(x.id))];
      });
      setSessionPage(next);
      setSessionTotal(r.total ?? 0);
    } catch (e) {
      setSessionError((e as Error).message);
    } finally {
      setSessionLoadingMore(false);
    }
  }, [sessionLoadingMore, sessionLoading, sessions.length, sessionTotal, sessionPage]);

  const load = useCallback(async () => {
    const [w, o, s, v, pkgs] = await Promise.all([
      walletApi.balance().catch(() => null),
      api.get<Order[]>("/payment/orders").catch(() => [] as Order[]),
      systemApi.config().catch(() => null),
      vipApi.status().catch(() => null), // 后端 VIP 接口未就绪时容错不崩
      vipApi.packages().then((r) => r.packages ?? []).catch(() => [] as { days: number; coins: number }[]),
    ]);
    if (w) setCoins(w.coins);
    setOrders(o);
    setSys(s);
    if (v) setVip(v);
    if (pkgs.length > 0) {
      setPkgs(pkgs);
      setPkgPicked((prev) => (prev < pkgs.length ? prev : 0));
    }
    return w;
  }, []);

  /** admin 只读配置：单独拉公开配置 + 功能开关，失败置 null 显示加载失败 */
  const loadAdminCfg = useCallback(async () => {
    if (!isAdmin) return;
    const [cfg, feats] = await Promise.all([
      systemApi.config().catch(() => null),
      systemApi.features().catch(() => null),
    ]);
    setAdminCfg(
      cfg
        ? {
            currencyName: cfg.currencyName,
            coinRatio: cfg.coinRatio,
            vipPriceCoins: cfg.vipPriceCoins,
            vipDurationHours: cfg.vipDurationHours,
            paidRoomEnabled: cfg.paidRoomEnabled,
            categories: cfg.categories,
            registrationEnabled: feats?.registrationEnabled,
          }
        : null,
    );
  }, [isAdmin]);

  useEffect(() => {
    void load();
  }, [load]);

  useEffect(() => {
    void loadAdminCfg();
  }, [loadAdminCfg]);

  /** 下单：网关渠道（epay/alipay/wechat）→ 解析 payResult 进入等待支付；manual → 走原收款码流程 */
  const createOrder = async () => {
    const amount = Number(yuan);
    if (!Number.isFinite(amount) || amount <= 0) {
      setMsgWarn(true);
      setMsg("充值金额不合法");
      return;
    }
    setBusy(true);
    setMsg("");
    setMsgWarn(false);
    try {
      const ratio = sys?.coinRatio ?? 100;
      const coins = Math.max(1, Math.round(amount * ratio));
      // 后端 create-order 收的是币数，不是金额
      const r = await api.post<{ orderId: string; amount: number; coins: number; remarkCode: string; payResult?: PayResult }>(
        "/payment/create-order",
        { coins, provider: channel },
      );
      if (channel === "manual" || !r.payResult) {
        setMsg("下单成功：¥" + r.amount.toFixed(2) + " = " + r.coins + " 币，备注码 " + r.remarkCode);
        await load();
        return;
      }
      const pr = r.payResult;
      if (pr.type === "qrcode") {
        // 微信 Native：应用内展示二维码，扫码支付
        setGatewayOrder({ orderId: r.orderId, amount: r.amount, coins: r.coins, provider: channel, kind: "qrcode", target: pr.payload });
        setMsg("请用微信扫码支付");
        setMsgWarn(false);
      } else {
        // epay/alipay：表单（转 GET 跳转）或 url → 系统浏览器支付，付完手动返回 App
        const url = pr.type === "url" ? pr.payload : formToGetUrl(pr.payload);
        if (!url) {
          setMsgWarn(true);
          setMsg("渠道返回参数无法解析，请改用收款码渠道");
          await load();
          return;
        }
        setGatewayOrder({ orderId: r.orderId, amount: r.amount, coins: r.coins, provider: channel, kind: "redirect", target: url });
        setMsg("正在打开支付页…");
        setMsgWarn(false);
        try {
          await Linking.openURL(url);
        } catch {
          setMsgWarn(true);
          setMsg("无法打开浏览器，请手动复制链接支付");
        }
      }
      await load();
    } catch (e) {
      setMsgWarn(true);
      setMsg((e as Error).message);
    } finally {
      setBusy(false);
    }
  };

  /** 我已支付，查询结果：/payment/order-sync → 网关查单 → 已支付则入账并刷新余额 */
  const syncOrderInternal = async (orderId: string, expectCoins: number) => {
    if (syncingRef.current) return;
    syncingRef.current = true;
    setSyncing(true);
    setSyncingOrderId(orderId);
    setMsg("");
    setMsgWarn(false);
    try {
      const r = await api.post<{ status: string; coins?: number }>("/payment/order-sync", { orderId });
      if (r.status === "paid") {
        setMsgWarn(false);
        setMsg("支付成功，到账 " + (r.coins ?? expectCoins) + " 币");
        if (gatewayOrder?.orderId === orderId) setGatewayOrder(null);
        await load();
      } else {
        setMsgWarn(true);
        setMsg("尚未查询到支付结果，完成支付后再试");
      }
    } catch (e) {
      setMsgWarn(true);
      setMsg((e as Error).message);
    } finally {
      syncingRef.current = false;
      setSyncing(false);
      setSyncingOrderId(null);
    }
  };

  const syncPaid = () => {
    if (!gatewayOrder) return;
    return syncOrderInternal(gatewayOrder.orderId, gatewayOrder.coins);
  };

  /** 「待转账订单」列表里网关订单的查单入口（等支付条被关闭后仍可查） */
  const syncPaidById = (orderId: string) => {
    const o = orders.find((x) => x.orderId === orderId);
    return syncOrderInternal(orderId, o?.coins ?? 0);
  };

  const claim = async (orderId: string) => {
    setBusy(true);
    try {
      await api.post("/payment/claim", { orderId });
      setMsgWarn(false);
      setMsg("已提交，等管理员核对到账");
      await load();
    } catch (e) {
      setMsgWarn(true);
      setMsg((e as Error).message);
    } finally {
      setBusy(false);
    }
  };

  const vipActive = vip?.active === true;
  const vipPrice = vip?.priceCoins;
  const vipHours = vip?.durationHours;
  const vipExpiry = formatExpiry(vip?.expiresAt);

  const doPurchase = async () => {
    setConfirming(false);
    setVipBusy(true);
    setVipMsg("");
    try {
      const r = await vipApi.purchase(pkgPicked);
      setVip((prev) => ({
        ...(prev ?? {}),
        active: true,
        expiresAt: r?.expiresAt ?? prev?.expiresAt,
      }));
      setVipMsg(vipActive ? "续费成功" : "开通成功");
      await load();
    } catch (e) {
      // 余额不足等：直接展示后端 message
      setVipMsg((e as Error).message);
    } finally {
      setVipBusy(false);
    }
  };

  const manualQr = channel === "alipay" ? sys?.manualQrAlipay : sys?.manualQrWechat;
  const pending = orders.filter((o) => o.status === "pending" || o.status === "created");

  /** 更新入口的文案：检查更新 / 正在下载 / 安装新版本（调起过安装器后是「重新安装」） */
  const upd = update.state;
  const updateDownloaded = upd.status === "downloaded" && !!upd.version;
  const updateBusy = checkingUpdate || upd.installing;
  const updateTitle = upd.status === "downloading"
    ? `正在下载新版本 v${upd.version ?? ""}`
    : updateDownloaded
      ? `${upd.installLaunched ? "重新安装" : "安装新版本"} v${upd.version}`
      : "检查更新";
  const updateSub = updateDownloaded
    ? "已下载，点击安装"
    : checkingUpdate
      ? "正在检查…"
      : `当前 v${APP_VERSION}`;

  /** 退出登录二次确认（个人资料页内由 ProfileScreen 处理） */
  const confirmLogout = () => {
    Alert.alert("退出登录", "确定要退出当前账号吗？", [
      { text: "取消", style: "cancel" },
      { text: "退出", style: "destructive", onPress: () => void logout() },
    ]);
  };

  /** 检查更新：有新版本时下载弹窗自己会弹出来，这里只处理「已是最新」和「失败」两种提示 */
  const checkUpdate = async () => {
    if (checkingUpdateRef.current) return;
    checkingUpdateRef.current = true;
    setCheckingUpdate(true);
    try {
      const r = await update.check();
      if (r === "latest") Alert.alert("已是最新版本", `当前已是最新版本 v${APP_VERSION}`);
      else if (r === "failed") Alert.alert("检查更新失败", "请稍后再试");
    } finally {
      checkingUpdateRef.current = false;
      setCheckingUpdate(false);
    }
  };

  // 个人资料详情页：头像区点击进入
  if (showProfile) {
    return (
      <ProfileScreen
        coins={coins}
        currencyName={sys?.currencyName}
        currencySymbol={sys?.currencySymbol}
        onBack={() => {
          setShowProfile(false);
          void refresh().catch(() => undefined);
        }}
      />
    );
  }

  // 直播收益：场次列表（my-sessions，分页）
  if (showSessions) {
    const hasMore = sessions.length < sessionTotal;
    return (
      <ScrollView style={styles.wrap} contentContainerStyle={{ padding: 16, paddingBottom: 40 }}>
        <View style={styles.sessHead}>
          <Pressable hitSlop={10} onPress={() => setShowSessions(false)}>
            <Text style={styles.sessBack}>‹ 返回</Text>
          </Pressable>
          <Text style={styles.sessTitle}>📊 直播收益</Text>
          <View style={{ width: 52 }} />
        </View>
        <Text style={styles.sessSub}>
          共 {sessionTotal} 场直播 · 每场礼物总收入 / 礼物笔数（服务端按开始时间倒序）
        </Text>

        {sessionLoading ? (
          <View style={styles.sessCenter}>
            <ActivityIndicator color="#60a5fa" />
          </View>
        ) : sessionError && sessions.length === 0 ? (
          <>
            <Text style={styles.error}>{sessionError}</Text>
            <Pressable style={styles.btn} onPress={() => void loadSessions()}>
              <Text style={styles.btnText}>重试</Text>
            </Pressable>
          </>
        ) : sessions.length === 0 ? (
          <Text style={styles.sessEmpty}>
            {sessionError ? sessionError : "还没有直播场次，开播后收益会记录在这里"}
          </Text>
        ) : (
          sessions.map((s) => (
            <View key={s.id} style={styles.sessCard}>
              <View style={styles.sessCardHead}>
                <Text style={styles.sessCardTitle} numberOfLines={1}>
                  {s.title || "未命名直播"}
                </Text>
                <Text style={[styles.sessStatus, s.status === "live" && styles.sessStatusLive]}>
                  {s.status === "live" ? "直播中" : "已结束"}
                </Text>
              </View>
              <Text style={styles.sessMeta}>
                🕐 {fmtSessionTime(s.started_at)} · 时长 {fmtSessionDuration(s.started_at, s.ended_at)}
              </Text>
              <View style={styles.sessStats}>
                <View style={styles.sessStat}>
                  <Text style={styles.sessStatVal}>{s.gift_total}</Text>
                  <Text style={styles.sessStatLabel}>礼物总收入（币）</Text>
                </View>
                <View style={styles.sessStat}>
                  <Text style={styles.sessStatVal}>{s.gift_count}</Text>
                  <Text style={styles.sessStatLabel}>礼物笔数</Text>
                </View>
              </View>
            </View>
          ))
        )}

        {hasMore ? (
          <Pressable
            style={[styles.btn, styles.sessMoreBtn, sessionLoadingMore && { opacity: 0.6 }]}
            disabled={sessionLoadingMore}
            onPress={() => void loadMoreSessions()}
          >
            {sessionLoadingMore ? (
              <ActivityIndicator color="#fff" />
            ) : (
              <Text style={styles.btnText}>加载更多（{sessions.length}/{sessionTotal}）</Text>
            )}
          </Pressable>
        ) : sessions.length > 0 ? (
          <Text style={styles.sessEnd}>— 已加载全部 {sessionTotal} 场 —</Text>
        ) : null}
      </ScrollView>
    );
  }

  return (
    <ScrollView style={styles.wrap} contentContainerStyle={{ padding: 16, paddingBottom: 40 }}>
      <Pressable style={styles.header} onPress={() => setShowProfile(true)}>
        <View style={styles.avatar}>
          {user?.avatarUrl && absoluteUrl(user.avatarUrl) ? (
            <Image
              source={{ uri: absoluteUrl(user.avatarUrl)! }}
              style={styles.avatarImg}
              resizeMode="cover"
            />
          ) : (
            <Text style={styles.avatarText}>{user?.name?.slice(0, 1).toUpperCase() ?? "?"}</Text>
          )}
        </View>
        <View style={{ flex: 1 }}>
          <Text style={styles.name}>{user?.name}</Text>
          <View style={styles.nameRow}>
            <Text style={styles.sub}>
              {user?.username}
              {user?.isSuperAdmin ? " · 管理员" : ""}
            </Text>
            {isAdmin ? <View style={styles.adminBadge}><Text style={styles.adminBadgeText}>管理员模式（只读）</Text></View> : null}
          </View>
        </View>
        <Pressable
          hitSlop={8}
          onPress={() => {
            void refresh();
          }}
        >
          <Text style={styles.link}>刷新</Text>
        </Pressable>
        <Pressable hitSlop={8} style={styles.headerLink} onPress={() => setServerOpen(true)}>
          <Text style={styles.link}>服务器</Text>
        </Pressable>
        <Text style={styles.headerChevron}>›</Text>
      </Pressable>
      <ServerScreen
        visible={serverOpen}
        onClose={() => setServerOpen(false)}
        onSaved={() => void logout().then(recheckServer)}
      />

      <View style={styles.balanceCard}>
        <Text style={styles.balanceLabel}>{sys?.currencyName ?? "西瓜币"}余额</Text>
        <Text style={styles.balanceValue}>
          {coins === null ? "--" : coins.toLocaleString()} {sys?.currencySymbol ?? ""}
        </Text>
        <Text style={styles.balanceHint}>
          充值比例 1 元 = {sys?.coinRatio ?? 100} {sys?.currencySymbol ?? ""}
        </Text>
      </View>

      {/* 直播收益入口：主播场次列表（观众无场次显示空态；admin 只读可看） */}
      <Pressable style={styles.sessEntry} onPress={() => void loadSessions().then(() => setShowSessions(true))}>
        <View style={{ flex: 1 }}>
          <Text style={styles.sessEntryTitle}>📊 直播收益</Text>
          <Text style={styles.sessEntrySub}>我的直播场次 · 每场礼物收入 / 笔数</Text>
        </View>
        <Text style={styles.sessEntryChevron}>›</Text>
      </Pressable>

      {/* admin 只读：当前系统配置卡（公开配置展示，不做任何修改；修改请在 Web 管理后台操作） */}
      {isAdmin ? (
        <View style={styles.adminCard}>
          <Text style={styles.adminCardTitle}>📋 当前系统配置（只读）</Text>
          {adminCfg ? (
            <>
              <View style={styles.adminRow}>
                <Text style={styles.adminKey}>货币名称</Text>
                <Text style={styles.adminVal}>{adminCfg.currencyName || "--"}</Text>
              </View>
              <View style={styles.adminRow}>
                <Text style={styles.adminKey}>充值汇率</Text>
                <Text style={styles.adminVal}>1 元 = {adminCfg.coinRatio} 币</Text>
              </View>
              <View style={styles.adminRow}>
                <Text style={styles.adminKey}>VIP 价格</Text>
                <Text style={styles.adminVal}>
                  {adminCfg.vipPriceCoins !== undefined ? adminCfg.vipPriceCoins + " 币" : "--"}
                </Text>
              </View>
              <View style={styles.adminRow}>
                <Text style={styles.adminKey}>VIP 时长</Text>
                <Text style={styles.adminVal}>
                  {adminCfg.vipDurationHours !== undefined ? adminCfg.vipDurationHours + " 小时" : "--"}
                </Text>
              </View>
              <View style={styles.adminRow}>
                <Text style={styles.adminKey}>广场分区</Text>
                <Text style={[styles.adminVal, { flex: 1, textAlign: "right" }]}>
                  {(adminCfg.categories && adminCfg.categories.length > 0 ? adminCfg.categories.join(" / ") : "--")}
                </Text>
              </View>
              <View style={styles.adminRow}>
                <Text style={styles.adminKey}>开放注册</Text>
                <Text style={styles.adminVal}>
                  {adminCfg.registrationEnabled === undefined ? "--" : adminCfg.registrationEnabled ? "开启" : "关闭"}
                </Text>
              </View>
              <View style={styles.adminRow}>
                <Text style={styles.adminKey}>付费房功能</Text>
                <Text style={styles.adminVal}>
                  {adminCfg.paidRoomEnabled === undefined ? "--" : adminCfg.paidRoomEnabled ? "开启" : "关闭"}
                </Text>
              </View>
            </>
          ) : (
            <Text style={styles.adminHint}>配置加载失败，下拉刷新或稍后再试</Text>
          )}
          <Text style={styles.adminHint}>修改请在 Web 管理后台操作</Text>
        </View>
      ) : null}

      {/* VIP 会员卡片（admin 不参与消费：不展示） */}
      {!isAdmin ? (
      <View style={styles.vipCard}>
        <View style={styles.vipRow}>
          <Text style={styles.vipTitle}>
            👑 {vipActive ? "会员生效中" + (vipExpiry ? " · " + vipExpiry + " 到期" : "") : "未开通"}
          </Text>
          <Text style={styles.vipPrice}>
            {vipPrice !== undefined ? vipPrice + " 币 / " + (vipHours ?? 24) + " 小时" : ""}
          </Text>
        </View>
        <Text style={styles.vipHint}>
          {vipActive ? "全站付费直播间畅看，到期前可续费" : "开通后畅看全站付费直播间，试看不受影响"}
        </Text>
        {vipMsg ? <Text style={styles.vipMsg}>{vipMsg}</Text> : null}
        <Pressable
          style={[styles.vipBtn, vipBusy && { opacity: 0.6 }]}
          disabled={vipBusy}
          onPress={() => setConfirming(true)}
        >
          <Text style={styles.vipBtnText}>{vipBusy ? "处理中…" : vipActive ? "续费" : "开通会员"}</Text>
        </Pressable>
      </View>
      ) : null}

      {confirming ? (
        <View style={styles.vipModalMask}>
          <View style={styles.vipModal}>
            <Text style={styles.vipModalTitle}>确认开通会员</Text>
            {pvPkgs.length > 0 ? (
              <View style={{ gap: 8, marginBottom: 12 }}>
                {pvPkgs.map((p, i) => {
                  const sel = pkgPicked === i;
                  return (
                    <Pressable
                      key={i}
                      onPress={() => setPkgPicked(i)}
                      style={{
                        flexDirection: "row",
                        justifyContent: "space-between",
                        alignItems: "center",
                        padding: 10,
                        borderRadius: 10,
                        borderWidth: 1,
                        borderColor: sel ? "#3b82f6" : "rgba(127,127,127,0.35)",
                        backgroundColor: sel ? "rgba(59,130,246,0.12)" : "transparent",
                      }}
                    >
                      <Text style={{ color: "#fff", fontWeight: "700" }}>
                        {p.days <= 0 ? "永久会员" : p.days + " 天"}
                        {p.permanent ? " 👑" : ""}
                      </Text>
                      <Text style={{ color: "#3b82f6", fontWeight: "800" }}>{p.coins} 币</Text>
                    </Pressable>
                  );
                })}
              </View>
            ) : (
              <Text style={styles.vipModalText}>
                将支付 {vipPrice ?? "--"} {sys?.currencySymbol ?? "币"}，开通 / 续费 {vipHours ?? 24} 小时会员。
              </Text>
            )}
            <View style={styles.vipModalRow}>
              <Pressable
                style={styles.vipModalCancel}
                disabled={vipBusy}
                onPress={() => setConfirming(false)}
              >
                <Text style={styles.vipModalCancelText}>取消</Text>
              </Pressable>
              <Pressable style={styles.vipModalOk} disabled={vipBusy} onPress={() => void doPurchase()}>
                <Text style={styles.vipModalOkText}>{vipBusy ? "处理中…" : "确认"}</Text>
              </Pressable>
            </View>
          </View>
        </View>
      ) : null}

      {msg ? <Text style={msgWarn ? styles.msgWarn : styles.msg}>{msg}</Text> : null}

      {/* 充值（admin 只读账号不参与消费：不展示充值区） */}
      {!isAdmin ? (
      <>
      <Text style={styles.section}>充值</Text>
      <View style={styles.channelRow}>
        {CHANNELS.map((c) => (
          <Pressable
            key={c.key}
            style={[styles.channel, channel === c.key && styles.channelActive]}
            onPress={() => setChannel(c.key)}
          >
            <Text style={[styles.channelText, channel === c.key && { color: "#fff" }]}>{c.label}</Text>
          </Pressable>
        ))}
      </View>

      {/* 快捷金额 */}
      <View style={styles.quickRow}>
        {QUICK_AMOUNTS.map((a) => (
          <Pressable
            key={a}
            style={[styles.quickChip, Number(yuan) === a && styles.quickChipActive]}
            onPress={() => setYuan(String(a))}
          >
            <Text style={[styles.quickChipText, Number(yuan) === a && { color: "#fff" }]}>¥{a}</Text>
          </Pressable>
        ))}
      </View>

      <View style={styles.row}>
        <TextInput
          style={[styles.input, { flex: 1 }]}
          keyboardType="decimal-pad"
          value={yuan}
          onChangeText={setYuan}
          placeholder="充值金额（元）"
          placeholderTextColor="#6b7280"
        />
        <Pressable style={styles.btn} onPress={() => void createOrder()} disabled={busy}>
          {busy ? <ActivityIndicator color="#fff" /> : <Text style={styles.btnText}>下单</Text>}
        </Pressable>
      </View>

      {/* 网关订单：等待支付 */}
      {gatewayOrder ? (
        <View style={styles.payCard}>
          <Text style={styles.payTitle}>
            等待支付 · ¥{gatewayOrder.amount.toFixed(2)} → {gatewayOrder.coins} 币（{PROV_TEXT[gatewayOrder.provider] ?? gatewayOrder.provider}）
          </Text>
          {gatewayOrder.kind === "qrcode" ? (
            <View style={styles.qrBox}>
              <QrMatrix text={gatewayOrder.target} size={190} />
              <Text style={styles.qrTip}>请用微信扫码支付（可截图后微信识别）</Text>
            </View>
          ) : (
            <View style={styles.qrBox}>
              <Text style={styles.qrTip}>
                已跳转系统浏览器支付。支付完成后请回到本页点「我已支付，查询结果」。
              </Text>
              <Pressable style={styles.btnSmall} onPress={() => void Linking.openURL(gatewayOrder.target)}>
                <Text style={styles.btnText}>重新打开支付页</Text>
              </Pressable>
            </View>
          )}
          <Text style={styles.payOrderId}>订单号 {gatewayOrder.orderId}</Text>
          <Pressable
            style={[styles.btn, styles.paySyncBtn, syncing && { opacity: 0.6 }]}
            disabled={syncing}
            onPress={() => void syncPaid()}
          >
            {syncing ? (
              <ActivityIndicator color="#fff" />
            ) : (
              <Text style={styles.btnText}>我已支付，查询结果</Text>
            )}
          </Pressable>
          <Pressable style={styles.payCancel} onPress={() => setGatewayOrder(null)}>
            <Text style={styles.payCancelText}>关闭（订单保留，可稍后到「我的订单」查看）</Text>
          </Pressable>
        </View>
      ) : null}

      {/* manual 渠道：保持原收款码流程 */}
      {channel === "manual" ? (
        manualQr && absoluteUrl(manualQr) ? (
          <View style={styles.qrBox}>
            <Image source={{ uri: absoluteUrl(manualQr)! }} style={styles.qr} resizeMode="contain" />
            <Text style={styles.qrTip}>{sys?.manualPayTip || "扫码转账，备注订单备注码"}</Text>
          </View>
        ) : (
          <Text style={styles.sub}>后台还未配置收款码</Text>
        )
      ) : null}
      </>
      ) : null}

      {/* 待转账订单：manual 渠道走收款码核账，网关渠道提供查单按钮 */}
      {pending.length > 0 ? (
        <>
          <Text style={styles.section}>待转账订单</Text>
          {pending.map((o) => (
            <View key={o.orderId} style={styles.order}>
              <View style={{ flex: 1 }}>
                <Text style={styles.orderTitle}>
                  ¥{o.amount.toFixed(2)} → {o.coins} 币 · {PROV_TEXT[o.provider] ?? o.provider}
                </Text>
                <Text style={styles.sub}>备注码 {o.remarkCode}</Text>
              </View>
              {o.provider === "manual" ? (
                !isAdmin ? (
                  <Pressable style={styles.btnSmall} onPress={() => void claim(o.orderId)}>
                    <Text style={styles.btnText}>我已转账</Text>
                  </Pressable>
                ) : null
              ) : (
                <Pressable
                  style={[styles.btnSmall, syncingOrderId === o.orderId && { opacity: 0.6 }]}
                  disabled={syncing || syncingOrderId !== null}
                  onPress={() => void syncPaidById(o.orderId)}
                >
                  <Text style={styles.btnText}>查询结果</Text>
                </Pressable>
              )}
            </View>
          ))}
        </>
      ) : null}

      {/* 历史订单 */}
      <Text style={styles.section}>我的订单</Text>
      {orders.length === 0 ? <Text style={styles.sub}>暂无订单</Text> : null}
      {orders.slice(0, 10).map((o) => (
        <View key={o.orderId} style={styles.order}>
          <View style={{ flex: 1 }}>
            <Text style={styles.orderTitle}>
              ¥{o.amount.toFixed(2)} · {o.coins} 币 · {PROV_TEXT[o.provider] ?? o.provider}
            </Text>
            <Text style={styles.sub}>{o.remarkCode}</Text>
          </View>
          <Text style={styles.status}>{STATUS_TEXT[o.status] ?? o.status}</Text>
        </View>
      ))}

      {/* 检查更新：新版本已下载时入口变成「安装新版本 / 重新安装」，点了直接调起系统安装器（沿用「直播收益」入口的行样式） */}
      <Pressable
        style={[styles.sessEntry, styles.updateEntry]}
        disabled={checkingUpdate || update.state.installing || update.state.status === "downloading"}
        onPress={() => {
          if (update.state.status === "downloaded") void update.install();
          else void checkUpdate();
        }}
      >
        <View style={{ flex: 1 }}>
          <Text style={styles.sessEntryTitle}>{updateTitle}</Text>
          <Text style={styles.sessEntrySub}>{updateSub}</Text>
        </View>
        {updateBusy ? <ActivityIndicator color="#60a5fa" /> : <Text style={styles.sessEntryChevron}>›</Text>}
      </Pressable>

      <Pressable
        style={[styles.btn, { marginTop: 24, backgroundColor: "#334155" }]}
        onPress={confirmLogout}
      >
        <Text style={styles.btnText}>退出登录</Text>
      </Pressable>
    </ScrollView>
  );
}

const styles = StyleSheet.create({
  wrap: { flex: 1, backgroundColor: "#0b0f17" },
  header: { flexDirection: "row", alignItems: "center", marginBottom: 16 },
  avatar: {
    width: 46,
    height: 46,
    borderRadius: 23,
    backgroundColor: "#1e3a8a",
    alignItems: "center",
    justifyContent: "center",
    marginRight: 12,
  },
  avatarText: { color: "#fff", fontSize: 18, fontWeight: "700" },
  avatarImg: { width: 46, height: 46, borderRadius: 23 },
  headerChevron: { color: "#475569", fontSize: 20, marginLeft: 10 },
  name: { color: "#f1f5f9", fontSize: 16, fontWeight: "700" },
  sub: { color: "#8b97a8", fontSize: 12, marginTop: 2 },
  link: { color: "#60a5fa", fontSize: 13 },
  headerLink: { marginLeft: 14 },
  balanceCard: { backgroundColor: "#141a24", borderRadius: 14, padding: 16, marginBottom: 16 },
  balanceLabel: { color: "#8b97a8", fontSize: 12 },
  balanceValue: { color: "#fbbf24", fontSize: 28, fontWeight: "700", marginTop: 6 },
  balanceHint: { color: "#64748b", fontSize: 11, marginTop: 4 },
  section: { color: "#e2e8f0", fontSize: 14, fontWeight: "600", marginTop: 8, marginBottom: 10 },
  row: { flexDirection: "row", alignItems: "center", gap: 8 },
  input: {
    backgroundColor: "#141a24",
    borderRadius: 10,
    paddingHorizontal: 12,
    paddingVertical: 10,
    color: "#fff",
  },
  btn: {
    backgroundColor: "#2563eb",
    borderRadius: 10,
    paddingHorizontal: 18,
    paddingVertical: 11,
    alignItems: "center",
  },
  btnSmall: {
    backgroundColor: "#2563eb",
    borderRadius: 8,
    paddingHorizontal: 12,
    paddingVertical: 8,
    marginTop: 10,
  },
  btnText: { color: "#fff", fontWeight: "600", fontSize: 13 },
  channelRow: { flexDirection: "row", gap: 8, marginTop: 4, flexWrap: "wrap" },
  channel: {
    paddingHorizontal: 14,
    paddingVertical: 7,
    borderRadius: 999,
    backgroundColor: "#141a24",
  },
  channelActive: { backgroundColor: "#2563eb" },
  channelText: { color: "#94a3b8", fontSize: 12 },
  quickRow: { flexDirection: "row", gap: 8, marginTop: 10, flexWrap: "wrap" },
  quickChip: {
    paddingHorizontal: 13,
    paddingVertical: 7,
    borderRadius: 10,
    backgroundColor: "#141a24",
    borderWidth: 1,
    borderColor: "#26314a",
  },
  quickChipActive: { backgroundColor: "#2563eb", borderColor: "#2563eb" },
  quickChipText: { color: "#94a3b8", fontSize: 13, fontWeight: "600" },
  qrBox: { alignItems: "center", marginTop: 14 },
  qr: { width: 180, height: 180, backgroundColor: "#fff", borderRadius: 10 },
  qrMatrix: { backgroundColor: "#fff", borderRadius: 10, padding: 8 },
  qrTip: { color: "#94a3b8", fontSize: 12, marginTop: 8, textAlign: "center" },
  payCard: {
    backgroundColor: "#101a2e",
    borderRadius: 14,
    borderWidth: 1,
    borderColor: "#2563eb",
    padding: 14,
    marginTop: 12,
  },
  payTitle: { color: "#e2e8f0", fontSize: 13, fontWeight: "700" },
  payOrderId: { color: "#64748b", fontSize: 11, marginTop: 8 },
  paySyncBtn: { marginTop: 12 },
  payCancel: { alignItems: "center", paddingVertical: 8, marginTop: 2 },
  payCancelText: { color: "#64748b", fontSize: 11 },
  msg: { color: "#34d399", fontSize: 12, marginBottom: 10 },
  msgWarn: { color: "#fbbf24", fontSize: 12, marginBottom: 10 },
  vipCard: {
    backgroundColor: "#1a1533",
    borderRadius: 14,
    padding: 16,
    marginBottom: 16,
    borderWidth: 1,
    borderColor: "#4c3a86",
  },
  vipRow: { flexDirection: "row", alignItems: "center" },
  vipTitle: { flex: 1, color: "#fcd34d", fontSize: 15, fontWeight: "700" },
  vipPrice: { color: "#fcd34d", fontSize: 12, marginLeft: 8 },
  vipHint: { color: "#8b97a8", fontSize: 12, marginTop: 6 },
  vipMsg: { color: "#34d399", fontSize: 12, marginTop: 6 },
  vipBtn: {
    marginTop: 12,
    backgroundColor: "#f59e0b",
    borderRadius: 10,
    paddingVertical: 10,
    alignItems: "center",
  },
  vipBtnText: { color: "#1c1206", fontWeight: "700", fontSize: 13 },
  vipModalMask: {
    position: "absolute",
    top: 0,
    left: 0,
    right: 0,
    bottom: 0,
    backgroundColor: "rgba(2,6,17,.7)",
    alignItems: "center",
    justifyContent: "center",
    zIndex: 30,
  },
  vipModal: {
    width: "82%",
    backgroundColor: "#141a24",
    borderRadius: 14,
    padding: 18,
    borderWidth: 1,
    borderColor: "#31405c",
  },
  vipModalTitle: { color: "#f1f5f9", fontSize: 15, fontWeight: "700" },
  vipModalText: { color: "#94a3b8", fontSize: 13, marginTop: 10 },
  vipModalRow: { flexDirection: "row", justifyContent: "flex-end", gap: 10, marginTop: 16 },
  vipModalCancel: {
    paddingHorizontal: 16,
    paddingVertical: 8,
    borderRadius: 8,
    borderWidth: 1,
    borderColor: "#475569",
  },
  vipModalCancelText: { color: "#cbd5e1", fontSize: 13 },
  vipModalOk: { backgroundColor: "#f59e0b", paddingHorizontal: 16, paddingVertical: 8, borderRadius: 8 },
  vipModalOkText: { color: "#1c1206", fontWeight: "700", fontSize: 13 },
  order: {
    flexDirection: "row",
    alignItems: "center",
    backgroundColor: "#141a24",
    borderRadius: 10,
    padding: 12,
    marginBottom: 8,
  },
  orderTitle: { color: "#e2e8f0", fontSize: 14 },
  status: { color: "#fbbf24", fontSize: 12 },
  /* admin 只读徽章 + 配置卡 */
  nameRow: { flexDirection: "row", alignItems: "center", gap: 8, marginTop: 2, flexWrap: "wrap" },
  adminBadge: {
    backgroundColor: "rgba(96,165,250,.15)",
    borderWidth: 1,
    borderColor: "#60a5fa",
    borderRadius: 999,
    paddingHorizontal: 8,
    paddingVertical: 2,
  },
  adminBadgeText: { color: "#60a5fa", fontSize: 11, fontWeight: "600" },
  adminCard: {
    backgroundColor: "#101a2e",
    borderRadius: 14,
    borderWidth: 1,
    borderColor: "#31405c",
    padding: 14,
    marginBottom: 16,
  },
  adminCardTitle: { color: "#93c5fd", fontSize: 14, fontWeight: "700", marginBottom: 10 },
  adminRow: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    paddingVertical: 7,
    borderBottomWidth: 1,
    borderBottomColor: "rgba(49,64,92,.55)",
  },
  adminKey: { color: "#8b97a8", fontSize: 13 },
  adminVal: { color: "#e2e8f0", fontSize: 13, fontWeight: "600" },
  adminHint: { color: "#64748b", fontSize: 11, marginTop: 10 },
  error: { color: "#f87171", fontSize: 13, marginBottom: 12 },
  /* 直播收益入口 */
  sessEntry: {
    flexDirection: "row",
    alignItems: "center",
    backgroundColor: "#141a24",
    borderRadius: 14,
    padding: 14,
    marginBottom: 16,
  },
  sessEntryTitle: { color: "#e2e8f0", fontSize: 14, fontWeight: "700" },
  sessEntrySub: { color: "#8b97a8", fontSize: 11, marginTop: 3 },
  sessEntryChevron: { color: "#475569", fontSize: 22 },
  /* 检查更新入口（紧挨着下面的退出登录按钮） */
  updateEntry: { marginBottom: 0 },
  /* 直播收益列表页 */
  sessHead: { flexDirection: "row", alignItems: "center", justifyContent: "space-between", marginBottom: 6 },
  sessBack: { color: "#60a5fa", fontSize: 15 },
  sessTitle: { color: "#f1f5f9", fontSize: 16, fontWeight: "700" },
  sessSub: { color: "#64748b", fontSize: 11, marginBottom: 14 },
  sessCenter: { paddingVertical: 40, alignItems: "center" },
  sessEmpty: { color: "#64748b", fontSize: 13, textAlign: "center", paddingVertical: 40 },
  sessCard: {
    backgroundColor: "#141a24",
    borderRadius: 12,
    padding: 14,
    marginBottom: 10,
    borderWidth: 1,
    borderColor: "#1e293b",
  },
  sessCardHead: { flexDirection: "row", alignItems: "center" },
  sessCardTitle: { flex: 1, color: "#f1f5f9", fontSize: 14, fontWeight: "700", marginRight: 8 },
  sessStatus: { color: "#8b97a8", fontSize: 11 },
  sessStatusLive: { color: "#22c55e", fontWeight: "700" },
  sessMeta: { color: "#8b97a8", fontSize: 12, marginTop: 5 },
  sessStats: { flexDirection: "row", marginTop: 10, gap: 12 },
  sessStat: {
    flex: 1,
    backgroundColor: "rgba(148,163,184,.08)",
    borderRadius: 10,
    paddingVertical: 9,
    alignItems: "center",
  },
  sessStatVal: { color: "#fbbf24", fontSize: 17, fontWeight: "700" },
  sessStatLabel: { color: "#8b97a8", fontSize: 10, marginTop: 2 },
  sessMoreBtn: { marginTop: 14, alignSelf: "center", paddingHorizontal: 24 },
  sessEnd: { color: "#475569", fontSize: 11, textAlign: "center", marginTop: 18 },
});
