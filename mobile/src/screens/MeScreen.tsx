import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  ActivityIndicator,
  Alert,
  Image,
  Linking,
  Modal,
  Pressable,
  RefreshControl,
  ScrollView,
  StyleSheet,
  Text,
  TextInput,
  useWindowDimensions,
  View,
} from "react-native";
import { encode as qrEncode } from "uqr";
import * as ImagePicker from "expo-image-picker";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import {
  earningsApi,
  hasUserPerm,
  serverNow,
  systemApi,
  vipApi,
  walletApi,
  type EarningsRangeKind,
  type EarningsSummary,
  type VipStatus,
} from "../api/client";
import {
  parseManualInfo,
  paymentApi,
  pendingTransfers,
  pickProvider,
  providerLabel,
  type ManualPayInfo,
  type PaymentOrder,
} from "../api/payment";
import { APP_VERSION } from "../api/app-update";
import { absoluteUrl, hasBuiltInServer } from "../config";
import { useAuth } from "../auth/AuthContext";
import { useAppUpdate } from "../update/AppUpdateContext";
import ProfileScreen from "./ProfileScreen";
import ServerScreen from "./ServerScreen";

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

/** 收款码面板里的订单：下单返回的信息 + 下单时间 */
type ManualOrder = ManualPayInfo & { createdAt: number };

/** 收款码面板里的一张码（地址已补全成绝对地址） */
interface QrItem {
  key: string;
  label: string;
  uri: string;
}

/** 面板里收款码缩略图的高度上限（宽度上限按屏宽算，见 qrMaxW） */
const QR_MAX_H = 200;

const STATUS_TEXT: Record<string, string> = {
  pending: "待转账",
  created: "待转账",
  pending_review: "待核对",
  completed: "已完成",
  paid: "已完成",
  failed: "已驳回",
  expired: "已过期",
  refunded: "已退款",
};

/** 快捷金额（元） */
const QUICK_AMOUNTS = [1, 5, 10, 50, 100];

/** 收益筛选 chips */
const EARN_FILTERS: { key: EarningsRangeKind; label: string }[] = [
  { key: "today", label: "今天" },
  { key: "yesterday", label: "昨天" },
  { key: "month", label: "本月" },
  { key: "lastMonth", label: "上月" },
  { key: "custom", label: "自定义" },
];

/** 两位数补零 */
const p2 = (x: number) => String(x).padStart(2, "0");

/** 开播时间戳 → 「YYYY-MM-DD HH:mm」（场次 started_at 为毫秒） */
function fmtSessionTime(ms: number): string {
  const d = new Date(ms);
  if (Number.isNaN(d.getTime())) return "--";
  return `${d.getFullYear()}-${p2(d.getMonth() + 1)}-${p2(d.getDate())} ${p2(d.getHours())}:${p2(d.getMinutes())}`;
}

/** 时长秒数 → 「X小时Y分 / Y分钟」 */
function fmtDurationSeconds(sec: number): string {
  const s = Math.max(0, Math.floor(Number(sec) || 0));
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  if (h > 0) return `${h}小时${m}分`;
  return `${m}分钟`;
}

/** 订单下单时间（毫秒时间戳）→ 「MM-DD HH:mm」；待转账的订单都在两小时内，不带年份 */
function fmtOrderTime(ms: number | undefined): string {
  if (!ms || Number.isNaN(new Date(ms).getTime())) return "--";
  const d = new Date(ms);
  const p = (x: number) => String(x).padStart(2, "0");
  return `${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
}

/** 会员档位（/vip/packages） */
type VipPkg = { days: number; coins: number; permanent?: boolean; label?: string };

/**
 * 管理员配置卡「会员」一行的文字，跟网页后台概览的徽标一致（去掉开头的「会员 ·」）：
 * 开 · 3 档 · 最低 100 币；只有一个档位时把时长和价格写全：开 · 30 天 500 币。
 * 档位一个都没有（老版本服务端）时退回旧的单档写法；连开关都没拿到返回空串（界面显示 --）。
 */
function vipTierText(cfg: {
  vipEnabled?: boolean;
  vipPkgs?: VipPkg[];
  vipPriceCoins?: number;
  vipDurationHours?: number;
} | null): string {
  if (!cfg || cfg.vipEnabled === undefined) return "";
  const list = (cfg.vipPkgs ?? []).filter((p) => Number(p.coins) > 0);
  if (!cfg.vipEnabled) return list.length > 0 ? `关 · ${list.length} 档` : "关";
  if (list.length === 0) {
    return cfg.vipPriceCoins !== undefined ? `开 · ${cfg.vipPriceCoins} 币 / ${cfg.vipDurationHours ?? 24} 小时` : "开";
  }
  const min = Math.min(...list.map((p) => Number(p.coins)));
  if (list.length === 1) {
    const p = list[0];
    const duration = p.permanent || p.days <= 0 ? "永久会员" : `${p.days} 天`;
    return `开 · ${duration} ${min} 币`;
  }
  return `开 · ${list.length} 档 · 最低 ${min} 币`;
}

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

/**
 * 图片宽高比（宽 / 高）→ 在 maxW × maxH 的框里等比放进，整张图都在框里。
 * ratio 还不知道（图片没加载完）时先按正方形占位；尺寸取整，免得二维码的边缘落在半个像素上发虚。
 */
function fitRatio(ratio: number | undefined, maxW: number, maxH: number): { width: number; height: number } {
  const side = Math.min(maxW, maxH);
  if (!(ratio && ratio > 0)) return { width: side, height: side };
  if (maxW / ratio <= maxH) return { width: Math.round(maxW), height: Math.round(maxW / ratio) };
  return { width: Math.round(maxH * ratio), height: Math.round(maxH) };
}

/**
 * 收款码图片：加载完按图片的真实宽高比定尺寸，整张图都在框里（以前是固定 180×180 的方框，不跟着图片的比例走）。
 * 宽高比由调用方按地址记着（见 MeScreen 的 qrSizes），放大层里的同一张图不用再等一次加载。
 */
function QrImage({
  uri,
  ratio,
  maxW,
  maxH,
  onSize,
  onPress,
}: {
  uri: string;
  /** 宽 / 高；图片加载完才有 */
  ratio?: number;
  maxW: number;
  maxH: number;
  /** 加载完回调图片的真实宽高 */
  onSize: (uri: string, width: number, height: number) => void;
  /** 传了就能点（放大查看） */
  onPress?: () => void;
}) {
  const [failed, setFailed] = useState(false);
  const box = (
    <View style={[styles.qr, fitRatio(ratio, maxW, maxH)]}>
      {failed ? (
        <Text style={styles.qrFailed}>图片加载失败</Text>
      ) : (
        <Image
          source={{ uri }}
          style={StyleSheet.absoluteFill}
          resizeMode="contain"
          onLoad={(e) => onSize(uri, e.nativeEvent.source.width, e.nativeEvent.source.height)}
          onError={() => setFailed(true)}
        />
      )}
    </View>
  );
  if (!onPress) return box;
  return (
    <Pressable onPress={onPress} accessibilityRole="imagebutton" accessibilityLabel="放大收款码">
      {box}
    </Pressable>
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
  const [orders, setOrders] = useState<PaymentOrder[]>([]);
  const [sys, setSys] = useState<{
    currencyName: string;
    currencySymbol: string;
    coinRatio: number;
  } | null>(null);
  const [yuan, setYuan] = useState("5");
  /** 可用的充值通道：服务端 /payment/providers 给的 id（只含已配置且已启用的）；null = 还没拿到 */
  const [providers, setProviders] = useState<string[] | null>(null);
  /** 通道列表没拉到（网络错误）：提示里给「点此重试」，别让人以为后台一个通道都没开 */
  const [providersFailed, setProvidersFailed] = useState(false);
  /** 当前选的通道 id；通道列表到了以后默认选收款码，没有就选第一个（见 pickProvider） */
  const [channel, setChannel] = useState("");
  /**
   * 收款码订单面板：下单返回的备注码 + 两张收款码 + 提示。收款码只在下单时下发，订单列表里没有，
   * 所以关掉面板不清订单：在本次使用期间，还能从「待转账订单」里点「看收款码」再打开
   */
  const [manualOrder, setManualOrder] = useState<ManualOrder | null>(null);
  const [manualOpen, setManualOpen] = useState(false);
  /** 收款码订单的付款说明 / 付款截图（截图选中后本地预览，提交核对时先上传再带地址） */
  const [payerNote, setPayerNote] = useState("");
  const [shotFile, setShotFile] = useState<{ uri: string; name: string; type: string } | null>(null);
  const [shotUrl, setShotUrl] = useState("");
  /** 收款码图片的宽高比（地址 → 宽 / 高）：图片加载完记下，面板和放大层共用 */
  const [qrSizes, setQrSizes] = useState<Record<string, number>>({});
  /** 正在放大看的收款码；zoomVisible 单独管弹层开合，关的时候图片留在原处淡出 */
  const [zoomQr, setZoomQr] = useState<QrItem | null>(null);
  const [zoomVisible, setZoomVisible] = useState(false);
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState("");
  const [msgWarn, setMsgWarn] = useState(false);
  const [gatewayOrder, setGatewayOrder] = useState<GatewayOrder | null>(null);
  const [syncing, setSyncing] = useState(false);
  const [syncingOrderId, setSyncingOrderId] = useState<string | null>(null);
  const [vip, setVip] = useState<VipStatus | null>(null);
  const [pvPkgs, setPkgs] = useState<VipPkg[]>([]);
  const [pkgPicked, setPkgPicked] = useState(0);
  const [vipBusy, setVipBusy] = useState(false);
  const [confirming, setConfirming] = useState(false);
  const [vipMsg, setVipMsg] = useState("");
  /** admin 只读：公开系统配置（/system/config + /system/features + /vip/packages） */
  const [adminCfg, setAdminCfg] = useState<{
    currencyName: string;
    coinRatio: number;
    /** 会员开关 + 档位（「会员」一行按档位显示） */
    vipEnabled?: boolean;
    vipPkgs: VipPkg[];
    /** 旧的单档价格 / 时长：档位一个都没有（老版本服务端）时「会员」一行退回这个写法 */
    vipPriceCoins?: number;
    vipDurationHours?: number;
    paidRoomEnabled?: boolean;
    registrationEnabled?: boolean;
  } | null>(null);
  /** 直播收益复盘：入口切换 + 时间范围筛选 + 汇总 / 场次明细 */
  const [showSessions, setShowSessions] = useState(false);
  const [earnRange, setEarnRange] = useState<EarningsRangeKind>("today");
  /** 自定义范围：date 与 month 二选一（YYYY-MM-DD / YYYY-MM） */
  const [earnCustomDate, setEarnCustomDate] = useState<string | undefined>(undefined);
  const [earnCustomMonth, setEarnCustomMonth] = useState<string | undefined>(undefined);
  const [earnings, setEarnings] = useState<EarningsSummary | null>(null);
  const [earnLoading, setEarnLoading] = useState(false);
  const [earnRefreshing, setEarnRefreshing] = useState(false);
  const [earnError, setEarnError] = useState("");
  /** 自定义时间弹层：按月 / 按日 */
  const [customOpen, setCustomOpen] = useState(false);
  const [customMode, setCustomMode] = useState<"month" | "day">("month");
  const [customYear, setCustomYear] = useState(() => new Date().getFullYear());
  const [customMonth, setCustomMonth] = useState(() => new Date().getMonth()); // 0-11
  const [customDay, setCustomDay] = useState(() => new Date().getDate());
  /** 收益请求序号：快速切筛选时只认最后一次结果，避免旧请求后回来盖掉新范围 */
  const earnReqRef = useRef(0);
  const syncingRef = useRef(false);
  /** 检查更新：进行中时行内转圈，且不响应重复点击 */
  const update = useAppUpdate();
  const [checkingUpdate, setCheckingUpdate] = useState(false);
  const checkingUpdateRef = useRef(false);
  /** 收款码面板和放大层量尺寸用；放大层盖到状态栏下面，上下要留出安全区的位置 */
  const { width: winW, height: winH } = useWindowDimensions();
  const insets = useSafeAreaInsets();

  /** 拉取收益汇总；refresh=true 走下拉刷新（不盖整页 loading） */
  const loadEarnings = useCallback(
    async (range: EarningsRangeKind, date?: string, month?: string, refresh = false) => {
      const seq = ++earnReqRef.current;
      if (refresh) setEarnRefreshing(true);
      else setEarnLoading(true);
      setEarnError("");
      try {
        const r = await earningsApi.summary({ range, date, month });
        if (seq !== earnReqRef.current) return;
        setEarnings(r);
      } catch (e) {
        if (seq !== earnReqRef.current) return;
        setEarnError((e as Error).message);
        // 切范围失败：清掉旧范围的数据，避免把上一个范围的总数当成当前范围展示；
        // 下拉刷新失败则保留旧数据，只提示错误。
        if (!refresh) setEarnings(null);
      } finally {
        if (seq === earnReqRef.current) {
          setEarnLoading(false);
          setEarnRefreshing(false);
        }
      }
    },
    [],
  );

  /** 切筛选：先更新选中的 chip，再拉对应范围 */
  const applyEarnFilter = useCallback(
    (range: EarningsRangeKind, date?: string, month?: string) => {
      setEarnRange(range);
      setEarnCustomDate(date);
      setEarnCustomMonth(month);
      void loadEarnings(range, date, month);
    },
    [loadEarnings],
  );

  /** 下拉 / 点「刷新」：重新拉当前筛选范围 */
  const refreshEarnings = useCallback(() => {
    void loadEarnings(earnRange, earnCustomDate, earnCustomMonth, true);
  }, [loadEarnings, earnRange, earnCustomDate, earnCustomMonth]);

  /** 只有主播（有开播权限）才预取；admin 只读也能看 */
  const canEarn = hasUserPerm(user, "broadcast") || isAdmin;

  /**
   * 回到「我的」时（本组件按 tab 切换会重新挂载）自动刷新一次今天的收益：
   * 主播刚下播回到这里，不用手动点刷新就能看到最新场次。
   */
  useEffect(() => {
    if (!canEarn) return;
    void loadEarnings("today");
  }, [canEarn, loadEarnings]);

  /** 进收益页：按当前筛选重新拉一次，保证数据是最新的 */
  const openEarnings = () => {
    setShowSessions(true);
    void loadEarnings(earnRange, earnCustomDate, earnCustomMonth);
  };

  /** 打开自定义弹层：有历史选择就回填，没有就用今天 */
  const openCustomRange = () => {
    if (earnCustomDate) {
      const [y, m, d] = earnCustomDate.split("-").map(Number);
      setCustomMode("day");
      if (y && m && d) {
        setCustomYear(y);
        setCustomMonth(m - 1);
        setCustomDay(d);
      }
    } else if (earnCustomMonth) {
      const [y, m] = earnCustomMonth.split("-").map(Number);
      setCustomMode("month");
      if (y && m) {
        setCustomYear(y);
        setCustomMonth(m - 1);
      }
    } else {
      const d = new Date();
      setCustomYear(d.getFullYear());
      setCustomMonth(d.getMonth());
      setCustomDay(d.getDate());
    }
    setCustomOpen(true);
  };

  /** 自定义月份的天数（随年 / 月变化） */
  const customDays = useMemo(
    () => new Date(customYear, customMonth + 1, 0).getDate(),
    [customYear, customMonth],
  );
  const pickedCustomDay = Math.min(customDay, customDays);

  /** 确认自定义范围：按月 → YYYY-MM；按日 → YYYY-MM-DD */
  const submitCustomRange = () => {
    setCustomOpen(false);
    if (customMode === "month") {
      applyEarnFilter("custom", undefined, `${customYear}-${p2(customMonth + 1)}`);
    } else {
      applyEarnFilter(
        "custom",
        `${customYear}-${p2(customMonth + 1)}-${p2(pickedCustomDay)}`,
        undefined,
      );
    }
  };

  const load = useCallback(async () => {
    const [w, o, s, v, pkgs] = await Promise.all([
      walletApi.balance().catch(() => null),
      paymentApi.orders().catch(() => [] as PaymentOrder[]),
      systemApi.config().catch(() => null),
      vipApi.status().catch(() => null), // 后端 VIP 接口未就绪时容错不崩
      vipApi.packages().then((r) => r.packages ?? []).catch(() => [] as VipPkg[]),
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

  /** 可用通道：只显示服务端「已配置且已启用」的，默认选收款码（没有就选第一个），跟网页一致 */
  const loadProviders = useCallback(async () => {
    try {
      const r = await paymentApi.providers();
      const list = Array.isArray(r?.providers)
        ? r.providers.filter((x): x is string => typeof x === "string" && !!x)
        : [];
      setProviders(list);
      setProvidersFailed(false);
      // 当前选的通道后台关掉了的话，这里顺手换成能用的
      setChannel((cur) => pickProvider(list, cur));
    } catch {
      // 没拉到：先按「没有通道」处理（下单按钮不可点），提示里给重试
      setProviders((prev) => prev ?? []);
      setProvidersFailed(true);
    }
  }, []);

  /** admin 只读配置：单独拉公开配置 + 功能开关 + 会员档位，失败置 null 显示加载失败 */
  const loadAdminCfg = useCallback(async () => {
    if (!isAdmin) return;
    const [cfg, feats, vipPkg] = await Promise.all([
      systemApi.config().catch(() => null),
      systemApi.features().catch(() => null),
      vipApi.packages().catch(() => null),
    ]);
    setAdminCfg(
      cfg
        ? {
            currencyName: cfg.currencyName,
            coinRatio: cfg.coinRatio,
            vipEnabled: vipPkg?.vipEnabled,
            vipPkgs: vipPkg?.packages ?? [],
            vipPriceCoins: cfg.vipPriceCoins,
            vipDurationHours: cfg.vipDurationHours,
            paidRoomEnabled: cfg.paidRoomEnabled,
            registrationEnabled: feats?.registrationEnabled,
          }
        : null,
    );
  }, [isAdmin]);

  useEffect(() => {
    void load();
    void loadProviders();
  }, [load, loadProviders]);

  useEffect(() => {
    void loadAdminCfg();
  }, [loadAdminCfg]);

  /** 下单：收款码 → 面板里展示备注码 + 两张收款码；网关渠道（易支付 / 支付宝 / 微信…）→ 解析 payResult 进入等待支付 */
  const createOrder = async () => {
    const amount = Number(yuan);
    if (!Number.isFinite(amount) || amount <= 0) {
      setMsgWarn(true);
      setMsg("充值金额不合法");
      return;
    }
    if (!channel) {
      setMsgWarn(true);
      setMsg("请选择支付方式");
      return;
    }
    setBusy(true);
    setMsg("");
    setMsgWarn(false);
    try {
      const ratio = sys?.coinRatio ?? 100;
      const coins = Math.max(1, Math.round(amount * ratio));
      // 后端 create-order 收的是币数，不是金额
      const r = await paymentApi.createOrder(coins, channel);
      if (channel === "manual") {
        // 收款码：备注码、两张收款码、提示都在 payResult.payload 里。下单时间先记一个，订单列表到了以后用服务端记的
        setGatewayOrder(null);
        setManualOrder({ ...parseManualInfo(r), createdAt: serverNow() });
        setManualOpen(true);
        setPayerNote("");
        setShotFile(null);
        setShotUrl("");
      } else if (!r.payResult) {
        setMsg("下单成功：¥" + r.amount.toFixed(2) + " = " + r.coins + " 币，备注码 " + r.remarkCode);
      } else {
        const pr = r.payResult;
        if (pr.type === "qrcode") {
          // 微信 Native：应用内展示二维码，扫码支付
          setManualOrder(null);
          setGatewayOrder({ orderId: r.orderId, amount: r.amount, coins: r.coins, provider: channel, kind: "qrcode", target: pr.payload });
          setMsg("请用微信扫码支付");
          setMsgWarn(false);
        } else {
          // form（易支付 / 支付宝）转成 GET 跳转，url（Stripe 等）直接用 → 系统浏览器支付，付完手动返回 App
          const url = pr.type === "form" ? formToGetUrl(pr.payload) : pr.payload;
          if (!url || !/^https?:\/\//i.test(url)) {
            setMsgWarn(true);
            setMsg("支付暂时不可用，请换一种支付方式");
            await load();
            return;
          }
          setManualOrder(null);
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
      }
      await load();
    } catch (e) {
      setMsgWarn(true);
      setMsg((e as Error).message);
      // 下单失败不动原来的面板（收款码只在下单时下发，面板关了就找不回来）。
      // 报的可能是「该支付方式不可用」（后台刚把这个通道关了）：刷新通道列表，顺手换成能用的
      void loadProviders();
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
      const r = await paymentApi.syncOrder(orderId);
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

  /** 选付款截图：只选图，提交核对时再上传（≤5MB，服务端校验格式） */
  const pickShot = async () => {
    const res = await ImagePicker.launchImageLibraryAsync({
      mediaTypes: ["images"],
      allowsMultipleSelection: false,
      quality: 0.7,
    });
    if (res.canceled || !res.assets?.[0]) return;
    const a = res.assets[0];
    const type = a.mimeType ?? (a.fileName?.toLowerCase().endsWith(".png") ? "image/png" : "image/jpeg");
    setShotFile({
      uri: a.uri,
      name: a.fileName ?? `shot-${Date.now()}.${type === "image/png" ? "png" : "jpg"}`,
      type,
    });
    setShotUrl(""); // 换了图，之前上传过的地址作废
  };

  /** 收款码订单「我已转账」：订单进入待核对，等管理员确认入账（面板里和「待转账订单」列表里都能点） */
  const claim = async (orderId: string) => {
    setBusy(true);
    try {
      // 付款说明 / 截图只属于面板里那张单：列表里点别的单不带
      const mine = manualOrder?.orderId === orderId;
      let screenshotUrl = "";
      if (mine && shotFile) {
        screenshotUrl = shotUrl || (await paymentApi.uploadClaimShot(shotFile.uri, shotFile.name, shotFile.type)).url;
        setShotUrl(screenshotUrl);
      }
      const r = await paymentApi.claim(orderId, mine ? payerNote.trim() || undefined : undefined, screenshotUrl || undefined);
      setMsgWarn(false);
      // 已经入账的单再点「我已转账」：服务端原样返回已支付，照实说，别让人以为还在等核对
      setMsg(r?.status === "paid" ? "这个订单已经到账了" : "已提交，等管理员核对到账");
      if (mine) {
        setPayerNote("");
        setShotFile(null);
        setShotUrl("");
      }
      // 在面板里提交的：这张单已经不是「待转账」了，面板收起
      setManualOrder((prev) => (prev?.orderId === orderId ? null : prev));
      await load();
    } catch (e) {
      setMsgWarn(true);
      setMsg((e as Error).message);
    } finally {
      setBusy(false);
    }
  };

  /** 记下收款码图片的真实宽高比；同一张图只记一次（加载时反复回调也不多渲染） */
  const rememberQrSize = useCallback((uri: string, width: number, height: number) => {
    const ratio = width / height;
    setQrSizes((prev) => (prev[uri] === ratio ? prev : { ...prev, [uri]: ratio }));
  }, []);

  const openZoom = (q: QrItem) => {
    setZoomQr(q);
    setZoomVisible(true);
  };
  const closeZoom = () => setZoomVisible(false);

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

  /** 待转账订单：普通用户只列当前所选通道里没过期的，新的在前；admin 没有通道选择，看全部通道的 */
  const pending = pendingTransfers(orders, isAdmin ? undefined : channel);

  /** 收款码面板的下单时间：订单列表里有服务端记的值就用它（面板里存的是下单那一刻记的时间） */
  const manualCreatedAt =
    orders.find((o) => o.orderId === manualOrder?.orderId)?.createdAt ?? manualOrder?.createdAt;

  /** 收款码面板里的两张码：支付宝、微信各一张（后台没上传的不列），点开放大 */
  const manualQrs = manualOrder
    ? [
        { key: "alipay", label: "支付宝", uri: absoluteUrl(manualOrder.qrAlipay) },
        { key: "wechat", label: "微信", uri: absoluteUrl(manualOrder.qrWechat) },
      ].filter((q): q is QrItem => !!q.uri)
    : [];
  /** 面板里缩略图的宽度上限：两张并排时平分一行（屏宽减去页面边距、卡片内边距和两张之间的间距），只有一张时放宽 */
  const qrMaxW = manualQrs.length > 1 ? Math.floor((winW - 32 - 28 - 20) / 2) : Math.min(220, winW - 32 - 28);
  /** 放大层的图片尺寸上限：宽度占满（左右各留 12），高度扣掉上下安全区和标题、关闭按钮的位置 */
  const zoomMaxW = winW - 24;
  const zoomMaxH = Math.max(160, winH - insets.top - insets.bottom - 150);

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

  // 直播收益复盘：时间筛选 + 汇总卡 + 场次明细
  if (showSessions) {
    const data = earnings;
    return (
      <View style={styles.wrap}>
        <ScrollView
          contentContainerStyle={{ padding: 16, paddingBottom: 40 }}
          refreshControl={
            <RefreshControl
              refreshing={earnRefreshing}
              onRefresh={refreshEarnings}
              tintColor="#60a5fa"
              colors={["#60a5fa"]}
            />
          }
        >
          <View style={styles.sessHead}>
            <Pressable hitSlop={10} onPress={() => setShowSessions(false)}>
              <Text style={styles.sessBack}>‹ 返回</Text>
            </Pressable>
            <Text style={styles.sessTitle}>📊 直播收益</Text>
            <Pressable hitSlop={10} onPress={refreshEarnings} disabled={earnLoading || earnRefreshing}>
              <Text style={styles.link}>刷新</Text>
            </Pressable>
          </View>

          {/* 时间筛选：今天 / 昨天 / 本月 / 上月 / 自定义 */}
          <View style={styles.earnChips}>
            {EARN_FILTERS.map((f) => {
              const active = earnRange === f.key;
              return (
                <Pressable
                  key={f.key}
                  style={[styles.earnChip, active && styles.earnChipActive]}
                  onPress={() => {
                    if (f.key === "custom") openCustomRange();
                    else applyEarnFilter(f.key);
                  }}
                >
                  <Text style={[styles.earnChipText, active && styles.earnChipTextActive]}>
                    {f.key === "custom" && earnRange === "custom"
                      ? `自定义 ${earnCustomDate ?? earnCustomMonth ?? ""}`.trim()
                      : f.label}
                  </Text>
                </Pressable>
              );
            })}
          </View>
          {earnLoading && data ? <Text style={styles.earnUpdating}>更新中…</Text> : null}

          {earnLoading && !data ? (
            <View style={styles.sessCenter}>
              <ActivityIndicator color="#60a5fa" />
            </View>
          ) : earnError && !data ? (
            <>
              <Text style={styles.error}>{earnError}</Text>
              <Pressable style={styles.btn} onPress={refreshEarnings}>
                <Text style={styles.btnText}>重试</Text>
              </Pressable>
            </>
          ) : (
            <>
              {/* 汇总卡：总收益突出，场次 / 笔数 / 平均每场并排 */}
              <View style={styles.earnSummary}>
                <Text style={styles.earnSummaryLabel}>总收益（币）</Text>
                <Text style={styles.earnTotal}>{(data?.totalCoins ?? 0).toLocaleString()}</Text>
                <Text style={styles.earnRange}>统计范围 {data?.label ?? "--"}</Text>
                <View style={styles.earnStatRow}>
                  <View style={styles.earnStat}>
                    <Text style={styles.earnStatVal}>{data?.sessionCount ?? 0}</Text>
                    <Text style={styles.earnStatLabel}>场次</Text>
                  </View>
                  <View style={styles.earnDivider} />
                  <View style={styles.earnStat}>
                    <Text style={styles.earnStatVal}>{data?.giftCount ?? 0}</Text>
                    <Text style={styles.earnStatLabel}>礼物笔数</Text>
                  </View>
                  <View style={styles.earnDivider} />
                  <View style={styles.earnStat}>
                    <Text style={styles.earnStatVal}>{(data?.avgCoins ?? 0).toLocaleString()}</Text>
                    <Text style={styles.earnStatLabel}>平均每场</Text>
                  </View>
                </View>
              </View>

              {earnError ? <Text style={styles.error}>{earnError}</Text> : null}

              <Text style={styles.section}>场次明细</Text>
              {!data || data.sessions.length === 0 ? (
                <View style={styles.earnEmpty}>
                  <Text style={styles.earnEmptyTitle}>这段时间还没有收益记录</Text>
                  <Text style={styles.earnEmptySub}>
                    {earnRange === "today"
                      ? "开播收到礼物后会显示在这里"
                      : "换个时间范围看看，或开播后再来复盘"}
                  </Text>
                </View>
              ) : (
                data.sessions.map((s) => (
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
                      🕐 {fmtSessionTime(s.startedAt)} · 时长 {fmtDurationSeconds(s.durationSeconds)}
                    </Text>
                    <View style={styles.sessStats}>
                      <View style={styles.sessStat}>
                        <Text style={styles.sessStatVal}>{s.coins.toLocaleString()}</Text>
                        <Text style={styles.sessStatLabel}>礼物收入（币）</Text>
                      </View>
                      <View style={styles.sessStat}>
                        <Text style={styles.sessStatVal}>{s.giftCount}</Text>
                        <Text style={styles.sessStatLabel}>礼物笔数</Text>
                      </View>
                    </View>
                  </View>
                ))
              )}
            </>
          )}
        </ScrollView>

        {/* 自定义时间弹层：按年 / 月翻，按月的整月统计或按日的单天统计 */}
        <Modal
          visible={customOpen}
          transparent
          animationType="fade"
          statusBarTranslucent
          onRequestClose={() => setCustomOpen(false)}
        >
          <Pressable style={styles.customMask} onPress={() => setCustomOpen(false)}>
            <Pressable style={styles.customCard} onPress={() => undefined}>
              <ScrollView showsVerticalScrollIndicator={false}>
              <Text style={styles.customTitle}>自定义时间范围</Text>

              <View style={styles.customModeRow}>
                {(["month", "day"] as const).map((m) => (
                  <Pressable
                    key={m}
                    style={[styles.customMode, customMode === m && styles.customModeActive]}
                    onPress={() => setCustomMode(m)}
                  >
                    <Text
                      style={[styles.customModeText, customMode === m && styles.customModeTextActive]}
                    >
                      {m === "month" ? "按月" : "按日"}
                    </Text>
                  </Pressable>
                ))}
              </View>

              <View style={styles.customYearRow}>
                <Pressable hitSlop={8} onPress={() => setCustomYear((y) => Math.max(2000, y - 1))}>
                  <Text style={styles.customYearBtn}>‹</Text>
                </Pressable>
                <Text style={styles.customYearText}>{customYear} 年</Text>
                <Pressable hitSlop={8} onPress={() => setCustomYear((y) => Math.min(2100, y + 1))}>
                  <Text style={styles.customYearBtn}>›</Text>
                </Pressable>
              </View>

              <View style={styles.customGrid}>
                {Array.from({ length: 12 }, (_, i) => i + 1).map((m) => {
                  const sel = customMonth === m - 1;
                  return (
                    <Pressable
                      key={m}
                      style={[styles.customChip, sel && styles.customChipActive]}
                      onPress={() => setCustomMonth(m - 1)}
                    >
                      <Text style={[styles.customChipText, sel && styles.customChipTextActive]}>
                        {m} 月
                      </Text>
                    </Pressable>
                  );
                })}
              </View>

              {customMode === "day" ? (
                <View style={styles.customGrid}>
                  {Array.from({ length: customDays }, (_, i) => i + 1).map((d) => {
                    const sel = pickedCustomDay === d;
                    return (
                      <Pressable
                        key={d}
                        style={[styles.customDayChip, sel && styles.customChipActive]}
                        onPress={() => setCustomDay(d)}
                      >
                        <Text style={[styles.customChipText, sel && styles.customChipTextActive]}>
                          {d}
                        </Text>
                      </Pressable>
                    );
                  })}
                </View>
              ) : null}

              <View style={styles.customBtnRow}>
                <Pressable style={styles.customCancel} onPress={() => setCustomOpen(false)}>
                  <Text style={styles.customCancelText}>取消</Text>
                </Pressable>
                <Pressable style={styles.customOk} onPress={submitCustomRange}>
                  <Text style={styles.customOkText}>查看</Text>
                </Pressable>
              </View>
              </ScrollView>
            </Pressable>
          </Pressable>
        </Modal>
      </View>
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
        {/* 写死了服务器地址的包不显示「服务器」入口：地址是运营方的配置，不该给用户看（维护者走登录页长按 Logo） */}
        {!hasBuiltInServer() ? (
          <Pressable hitSlop={8} style={styles.headerLink} onPress={() => setServerOpen(true)}>
            <Text style={styles.link}>服务器</Text>
          </Pressable>
        ) : null}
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

      {/* 直播收益入口：主播场次复盘（观众无场次显示空态；admin 只读可看） */}
      <Pressable style={styles.sessEntry} onPress={openEarnings}>
        <View style={{ flex: 1 }}>
          <Text style={styles.sessEntryTitle}>📊 直播收益</Text>
          <Text style={styles.sessEntrySub}>
            {earnRange === "today" && earnings
              ? `今日 ${earnings.totalCoins.toLocaleString()} 币 · ${earnings.sessionCount} 场`
              : "我的直播场次 · 按天 / 月复盘收益"}
          </Text>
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
              {/* 会员按档位显示，跟网页后台概览的徽标一个口径（档位来自 /vip/packages） */}
              <View style={styles.adminRow}>
                <Text style={styles.adminKey}>会员</Text>
                <Text style={styles.adminVal}>{vipTierText(adminCfg) || "--"}</Text>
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
      {/* 通道只列服务端「已配置且已启用」的，后台关掉的不再出现 */}
      <View style={styles.channelRow}>
        {providers === null ? (
          <Text style={styles.sub}>支付渠道加载中…</Text>
        ) : providers.length === 0 ? (
          <Pressable
            onPress={() => {
              // 两种情况都允许点一下重试（后台一个通道都没开时，点了只是再问一次）
              setProviders(null);
              void loadProviders();
            }}
          >
            <Text style={styles.sub}>
              {providersFailed ? "支付方式加载失败，点此重试" : "支付功能暂未开通，请稍后再试"}
            </Text>
          </Pressable>
        ) : (
          providers.map((p) => (
            <Pressable
              key={p}
              style={[styles.channel, channel === p && styles.channelActive]}
              onPress={() => setChannel(p)}
            >
              <Text style={[styles.channelText, channel === p && { color: "#fff" }]}>{providerLabel(p)}</Text>
            </Pressable>
          ))
        )}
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
        <Pressable style={styles.btn} onPress={() => void createOrder()} disabled={busy || !channel}>
          {busy ? <ActivityIndicator color="#fff" /> : <Text style={styles.btnText}>下单</Text>}
        </Pressable>
      </View>

      {/* 收款码订单面板：备注码 + 支付宝 / 微信两张收款码，转完账在这里提交核对 */}
      {manualOrder && manualOpen ? (
        <View style={styles.payCard}>
          <Text style={styles.payTitle}>
            扫码转账 · ¥{manualOrder.amount.toFixed(2)} → {manualOrder.coins}{" "}
            {manualOrder.currencyName || sys?.currencyName || "币"}
          </Text>
          <Text style={styles.payOrderId}>
            下单时间 {fmtOrderTime(manualCreatedAt)} · 订单号 {manualOrder.orderId}
          </Text>
          <Text style={styles.remarkHint}>转账时把下面这串备注码填在转账备注里，管理员按它核对到账</Text>
          <View style={styles.remarkBox}>
            <Text style={styles.remarkCode} selectable>{manualOrder.remarkCode}</Text>
          </View>
          {manualQrs.length > 0 ? (
            <View style={styles.qrRow}>
              {manualQrs.map((q) => (
                <View key={q.key} style={styles.qrItem}>
                  <QrImage
                    uri={q.uri}
                    ratio={qrSizes[q.uri]}
                    maxW={qrMaxW}
                    maxH={QR_MAX_H}
                    onSize={rememberQrSize}
                    onPress={() => openZoom(q)}
                  />
                  <Text style={styles.qrTip}>{q.label} · 点开放大</Text>
                </View>
              ))}
            </View>
          ) : (
            <Text style={styles.msgWarn}>没有获取到收款码，请换一种支付方式</Text>
          )}
          {manualOrder.tip ? <Text style={styles.qrTip}>{manualOrder.tip}</Text> : null}
          <TextInput
            style={styles.payNoteInput}
            placeholder="付款说明 / 交易号（可选）"
            placeholderTextColor="#6b7280"
            value={payerNote}
            onChangeText={setPayerNote}
            maxLength={100}
          />
          <View style={styles.shotRow}>
            <Pressable style={styles.btnSmall} onPress={() => void pickShot()}>
              <Text style={styles.btnSmallText}>{shotFile ? "重新选择付款截图" : "选择付款截图（上传后审核速度更快哟~）"}</Text>
            </Pressable>
            {shotFile ? (
              <Pressable
                style={styles.btnSmall}
                onPress={() => {
                  setShotFile(null);
                  setShotUrl("");
                }}
              >
                <Text style={styles.btnSmallText}>移除</Text>
              </Pressable>
            ) : null}
          </View>
          {shotFile ? (
            <Image source={{ uri: shotFile.uri }} style={styles.shotPreview} resizeMode="contain" />
          ) : null}
          <Pressable
            style={[styles.btn, styles.paySyncBtn, busy && { opacity: 0.6 }]}
            disabled={busy}
            onPress={() => void claim(manualOrder.orderId)}
          >
            {busy ? <ActivityIndicator color="#fff" /> : <Text style={styles.btnText}>我已转账，提交核对</Text>}
          </Pressable>
          <Pressable style={styles.payCancel} onPress={() => setManualOpen(false)}>
            <Text style={styles.payCancelText}>收起（订单还在，可在下方「待转账订单」里点「看收款码」再打开）</Text>
          </Pressable>
        </View>
      ) : null}

      {/* 网关订单：等待支付 */}
      {gatewayOrder ? (
        <View style={styles.payCard}>
          <Text style={styles.payTitle}>
            等待支付 · ¥{gatewayOrder.amount.toFixed(2)} → {gatewayOrder.coins} 币（{providerLabel(gatewayOrder.provider)}）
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
      </>
      ) : null}

      {/* 待转账订单：只列当前所选通道里没过期的（新的在前）；收款码渠道在这里「我已转账」，网关渠道提供查单按钮 */}
      {pending.length > 0 ? (
        <>
          <Text style={styles.section}>待转账订单</Text>
          {pending.map((o) => (
            <View key={o.orderId} style={styles.order}>
              <View style={{ flex: 1 }}>
                <Text style={styles.orderTitle}>
                  ¥{o.amount.toFixed(2)} → {o.coins} 币 · {providerLabel(o.provider)}
                </Text>
                <Text style={styles.sub}>{fmtOrderTime(o.createdAt)} 下单 · 备注码 {o.remarkCode}</Text>
              </View>
              {o.provider === "manual" ? (
                !isAdmin ? (
                  <>
                    {/* 收款码只在下单时下发：还留着的这一单才能再看，更早的订单只能提交核对 */}
                    {manualOrder?.orderId === o.orderId && !manualOpen ? (
                      <Pressable style={[styles.btnSmall, styles.btnGhost]} onPress={() => setManualOpen(true)}>
                        <Text style={styles.btnSmallText}>看收款码</Text>
                      </Pressable>
                    ) : null}
                    <Pressable style={styles.btnSmall} onPress={() => void claim(o.orderId)}>
                      <Text style={styles.btnText}>我已转账</Text>
                    </Pressable>
                  </>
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
              ¥{o.amount.toFixed(2)} · {o.coins} 币 · {providerLabel(o.provider)}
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

      {/* 收款码放大层：全屏，图片按真实比例尽量放大；点空白处、「关闭」或安卓返回键收起 */}
      <Modal
        visible={zoomVisible}
        transparent
        animationType="fade"
        statusBarTranslucent
        onRequestClose={closeZoom}
      >
        <Pressable
          style={[styles.zoomMask, { paddingTop: insets.top + 16, paddingBottom: insets.bottom + 16 }]}
          onPress={closeZoom}
        >
          <Text style={styles.zoomTitle}>{zoomQr?.label ?? ""}收款码</Text>
          {/* 拦住冒泡：点图片本身不关闭 */}
          <Pressable onPress={() => undefined}>
            {zoomQr ? (
              <QrImage
                uri={zoomQr.uri}
                ratio={qrSizes[zoomQr.uri]}
                maxW={zoomMaxW}
                maxH={zoomMaxH}
                onSize={rememberQrSize}
              />
            ) : null}
          </Pressable>
          <Pressable style={styles.zoomClose} hitSlop={10} onPress={closeZoom}>
            <Text style={styles.zoomCloseText}>✕ 关闭</Text>
          </Pressable>
        </Pressable>
      </Modal>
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
  /** 和实心小按钮并排的次要按钮：透明底、描边 */
  btnGhost: { backgroundColor: "transparent", borderWidth: 1, borderColor: "#475569", marginRight: 8 },
  btnSmallText: { color: "#cbd5e1", fontWeight: "600", fontSize: 12 },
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
  /* 收款码图片：尺寸由图片的真实宽高比算出来（见 fitRatio），这里只管白底和圆角；不裁切，整张图都要能看见 */
  qr: { backgroundColor: "#fff", borderRadius: 10, alignItems: "center", justifyContent: "center" },
  qrFailed: { color: "#64748b", fontSize: 12 },
  qrRow: { flexDirection: "row", justifyContent: "center", alignItems: "flex-start", gap: 20 },
  qrItem: { alignItems: "center" },
  remarkHint: { color: "#94a3b8", fontSize: 12, marginTop: 12, textAlign: "center" },
  remarkBox: {
    marginTop: 8,
    marginBottom: 14,
    paddingVertical: 12,
    borderRadius: 12,
    backgroundColor: "#fbbf24",
    alignItems: "center",
  },
  /* 安卓的字间距加在每个字后面（最后一个字后面也多一截），补一个左边距让备注码看着居中 */
  remarkCode: { color: "#1c1206", fontSize: 26, fontWeight: "800", letterSpacing: 6, marginLeft: 6 },
  qrMatrix: { backgroundColor: "#fff", borderRadius: 10, padding: 8 },
  qrTip: { color: "#94a3b8", fontSize: 12, marginTop: 8, textAlign: "center" },
  /* 收款码放大层（标题在上、图片居中、关闭在下） */
  zoomMask: { flex: 1, backgroundColor: "rgba(2,6,17,.92)", alignItems: "center", justifyContent: "space-between" },
  zoomTitle: { color: "#e2e8f0", fontSize: 15, fontWeight: "700" },
  zoomClose: {
    borderRadius: 999,
    paddingHorizontal: 18,
    paddingVertical: 9,
    backgroundColor: "rgba(148,163,184,.15)",
  },
  zoomCloseText: { color: "#e2e8f0", fontSize: 14 },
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
  /* 付款说明输入框 / 截图：和收款码面板同一张卡里的附属内容 */
  payNoteInput: {
    backgroundColor: "#0f1520",
    borderWidth: 1,
    borderColor: "#253044",
    borderRadius: 8,
    color: "#e2e8f0",
    fontSize: 13,
    paddingHorizontal: 10,
    paddingVertical: 8,
    marginTop: 12,
  },
  shotRow: { flexDirection: "row", gap: 8, marginTop: 8 },
  shotPreview: {
    width: "100%",
    height: 140,
    marginTop: 8,
    borderRadius: 8,
    backgroundColor: "#0f1520",
  },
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
  /* 直播收益复盘：筛选 chips / 汇总卡 / 空态 */
  earnChips: { flexDirection: "row", flexWrap: "wrap", gap: 8, marginBottom: 12 },
  earnChip: {
    paddingHorizontal: 14,
    paddingVertical: 7,
    borderRadius: 999,
    backgroundColor: "#141a24",
    borderWidth: 1,
    borderColor: "#26314a",
  },
  earnChipActive: { backgroundColor: "#2563eb", borderColor: "#2563eb" },
  earnChipText: { color: "#94a3b8", fontSize: 12, fontWeight: "600" },
  earnChipTextActive: { color: "#fff" },
  earnUpdating: { color: "#64748b", fontSize: 11, marginBottom: 8 },
  earnSummary: {
    backgroundColor: "#141a24",
    borderRadius: 16,
    padding: 16,
    marginBottom: 16,
    borderWidth: 1,
    borderColor: "#1e293b",
  },
  earnSummaryLabel: { color: "#8b97a8", fontSize: 12 },
  earnTotal: { color: "#fbbf24", fontSize: 38, fontWeight: "800", marginTop: 4 },
  earnRange: { color: "#64748b", fontSize: 11, marginTop: 2, marginBottom: 14 },
  earnStatRow: {
    flexDirection: "row",
    alignItems: "center",
    backgroundColor: "rgba(148,163,184,.08)",
    borderRadius: 12,
    paddingVertical: 10,
  },
  earnStat: { flex: 1, alignItems: "center" },
  earnStatVal: { color: "#e2e8f0", fontSize: 17, fontWeight: "700" },
  earnStatLabel: { color: "#8b97a8", fontSize: 10, marginTop: 2 },
  earnDivider: { width: 1, height: 26, backgroundColor: "rgba(148,163,184,.18)" },
  earnEmpty: {
    backgroundColor: "#141a24",
    borderRadius: 12,
    paddingVertical: 34,
    paddingHorizontal: 16,
    alignItems: "center",
  },
  earnEmptyTitle: { color: "#cbd5e1", fontSize: 14, fontWeight: "600" },
  earnEmptySub: { color: "#64748b", fontSize: 12, marginTop: 6, textAlign: "center" },
  /* 自定义时间弹层 */
  customMask: {
    flex: 1,
    backgroundColor: "rgba(2,6,17,.8)",
    justifyContent: "center",
    paddingHorizontal: 20,
  },
  customCard: {
    maxHeight: "82%",
    backgroundColor: "#141a24",
    borderRadius: 16,
    padding: 18,
    borderWidth: 1,
    borderColor: "#31405c",
  },
  customTitle: { color: "#f1f5f9", fontSize: 16, fontWeight: "700", textAlign: "center" },
  customModeRow: { flexDirection: "row", justifyContent: "center", gap: 10, marginTop: 14 },
  customMode: {
    paddingHorizontal: 18,
    paddingVertical: 7,
    borderRadius: 999,
    backgroundColor: "rgba(148,163,184,.1)",
  },
  customModeActive: { backgroundColor: "#2563eb" },
  customModeText: { color: "#94a3b8", fontSize: 12, fontWeight: "600" },
  customModeTextActive: { color: "#fff" },
  customYearRow: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "center",
    gap: 20,
    marginTop: 16,
  },
  customYearBtn: { color: "#60a5fa", fontSize: 24, fontWeight: "700", paddingHorizontal: 10 },
  customYearText: {
    color: "#f1f5f9",
    fontSize: 15,
    fontWeight: "700",
    minWidth: 82,
    textAlign: "center",
  },
  customGrid: {
    flexDirection: "row",
    flexWrap: "wrap",
    gap: 8,
    marginTop: 14,
    justifyContent: "center",
  },
  customChip: {
    width: 54,
    paddingVertical: 8,
    borderRadius: 9,
    backgroundColor: "rgba(148,163,184,.1)",
    alignItems: "center",
  },
  customDayChip: {
    width: 34,
    height: 34,
    borderRadius: 17,
    backgroundColor: "rgba(148,163,184,.1)",
    alignItems: "center",
    justifyContent: "center",
  },
  customChipActive: { backgroundColor: "#2563eb" },
  customChipText: { color: "#cbd5e1", fontSize: 12 },
  customChipTextActive: { color: "#fff", fontWeight: "700" },
  customBtnRow: { flexDirection: "row", justifyContent: "flex-end", gap: 10, marginTop: 18 },
  customCancel: {
    paddingHorizontal: 16,
    paddingVertical: 9,
    borderRadius: 9,
    borderWidth: 1,
    borderColor: "#475569",
  },
  customCancelText: { color: "#cbd5e1", fontSize: 13 },
  customOk: { backgroundColor: "#2563eb", paddingHorizontal: 20, paddingVertical: 9, borderRadius: 9 },
  customOkText: { color: "#fff", fontSize: 13, fontWeight: "700" },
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
