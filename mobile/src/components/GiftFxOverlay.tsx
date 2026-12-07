import React, { memo, useCallback, useEffect, useImperativeHandle, useMemo, useRef, useState, type ReactNode } from "react";
import { Animated, Easing, Image, StyleSheet, Text, useAnimatedValue, useWindowDimensions, View } from "react-native";
import { absoluteUrl } from "../config";
import { giftEmoji, giftTier, isGiftIconUrl, type GiftTier } from "../lib/gift-emoji";

/**
 * 礼物特效覆盖层（盖在直播间最上面，不接触摸）。
 *
 * 按单次礼物总价分档，档位名和阈值跟网页 GiftEffectLayer 一致，App 上每一档播这些：
 *   float   <10      小档：几个礼物带着拖尾划过播放器
 *   drive   ≥10      小档：一长串礼物 + 光带划过播放器
 *   fireworks ≥88    中档：三队礼物横穿 + 发送者名字的光效横幅
 *   rocket  ≥188     大档：全屏烟花（一轮接一轮，多色火花）
 *   carteam ≥388     特大档：火箭驮着礼物升空 + 尾焰 + 屏幕震动 + 金色大横幅
 *   epic    ≥888     顶格：全屏盛典（烟花 + 金币雨 + 巨型横幅 + 连击数）
 *
 * 叠加规则：小档并行播（最多 4 条），大档排队一条一条来——新来的礼物不会顶掉正在播的；
 * 同一个人 2 秒内连送同一个礼物并成一条、累加连击数，档位按合并后累计的总价算（连送 3 个 88 币的
 * 就是一次送了 3 个），升档时换新的一条从头播；队伍太长丢掉等得最久的，保证不堆积。
 *
 * 动画只用 React Native 自带的 Animated，全部走原生驱动（不占 JS 线程）。
 * 没装渐变 / 模糊库，光效全靠半透明叠层 + 透明度动画：光晕是几层同心圆、渐变横幅是几片越来越淡的薄片。
 * 粒子数按手机控制：每朵烟花二十来个火花，一场里同时活的动画节点几十到一百出头；播完即卸载，
 * 卸载时把这场里启动过的动画和定时器全部停掉。
 */

/* ---------------- 排队规则 ---------------- */

/** 同一个人 2 秒内连送同一个礼物：并成一条，累加连击数 */
const MERGE_MS = 2000;
/** 小档（float / drive）同时最多几条 */
const MAX_SMALL = 4;
/** 大档排队上限（不含正在播的那条）：超了丢掉等得最久的那条，保证不堆积 */
const MAX_QUEUE = 3;
/** 每一档播多久（毫秒）：各档的动画照这个时长编排，到点卸载 */
const TIER_MS: Record<GiftTier, number> = {
  float: 2000,
  drive: 2400,
  fireworks: 3600,
  rocket: 4400,
  carteam: 4200,
  epic: 5600,
};
/** 看门狗比动画多等的余量：播完的回调万一没来（动画被打断），到点也照常卸载 */
const WATCHDOG_MS = 800;
/** 大档：要排队、一次只播一条 */
const BIG_TIERS: readonly GiftTier[] = ["fireworks", "rocket", "carteam", "epic"];
const TIER_ORDER: readonly GiftTier[] = ["float", "drive", "fireworks", "rocket", "carteam", "epic"];

/** 两个档位里高的那个（合并连送时档位只升不降） */
function higherTier(a: GiftTier, b: GiftTier): GiftTier {
  return TIER_ORDER.indexOf(b) > TIER_ORDER.indexOf(a) ? b : a;
}

/** 伪随机但稳定：同一场烟花每次重渲染位置都不变（和网页 GiftEffectLayer 的 seeded 同款） */
function seeded(id: number, i: number): number {
  let h = 0;
  const s = `${id}:${i}`;
  for (let k = 0; k < s.length; k++) h = (h * 31 + s.charCodeAt(k)) >>> 0;
  return (h % 1000) / 1000;
}

/* ---------------- 礼物图标 ---------------- */

/** 加载失败过的图片图标（404 之类）：之后直接退回 emoji，免得每次都白等一轮 */
const badIcons = new Set<string>();

/** 礼物图标地址：相对路径按 App 当前的服务器地址补全；不是图片地址（emoji / 没配）返回 undefined */
export function giftIconUri(icon?: string): string | undefined {
  if (!isGiftIconUrl(icon)) return undefined;
  const v = (icon as string).trim();
  // data:image 自己带着数据，不能再往前面拼服务器地址
  return /^(https?:|data:)/i.test(v) ? v : absoluteUrl(v);
}

/** 礼物图标：图片地址用 Image，emoji 用 Text。size 既是图片边长也是字号 */
function GiftGlyph({ giftId, icon, size }: { giftId: string; icon?: string; size: number }) {
  const uri = giftIconUri(icon);
  const [failed, setFailed] = useState(() => !!uri && badIcons.has(uri));
  if (uri && !failed) {
    return (
      <Image
        source={{ uri }}
        style={{ width: size, height: size }}
        resizeMode="contain"
        onError={() => {
          badIcons.add(uri);
          setFailed(true);
        }}
      />
    );
  }
  return (
    // 不跟着系统字体大小放大：用户把字号调到最大时，emoji 会撑破动画的位置
    <Text allowFontScaling={false} style={[styles.glyph, { fontSize: size, lineHeight: size * 1.2 }]}>
      {giftEmoji(giftId, icon)}
    </Text>
  );
}

/* ---------------- 排队（小档并行 / 大档排队 / 连送合并） ---------------- */

/** 一份礼物：RoomScreen 收到 socket 的 gift 事件后交给 push */
export interface GiftFxInput {
  /** 谁送的：连送合并时认人（用户 id，老服务端没给就按昵称） */
  fromKey: string;
  fromName: string;
  giftId: string;
  giftName: string;
  /** 礼物图标：emoji 字符或图片地址 */
  icon?: string;
  count: number;
  /** 单价 */
  price: number;
}

/** 特效层对外的句柄：RoomScreen 用 ref 拿到它调 push */
export interface GiftFxHandle {
  /** 来了一份礼物：按档位排进去播 */
  push: (gift: GiftFxInput) => void;
}

/** 排在台上的一个特效 */
interface FxItem extends GiftFxInput {
  /** 本地序号：合并时不换，要重播才换（换序号 = 重新挂载、动画从头来） */
  uid: number;
  /** 谁送的 + 送的什么：合并时按它找 */
  key: string;
  tier: GiftTier;
  /** 累计数目 / 累计总价（合并连送时往上加） */
  total: number;
  /** 连击：一共送了几次 */
  combo: number;
  /** 最近一次送出的时间：2 秒内的接着往上并 */
  at: number;
  /** 开始播放的时间：快播完的那条不再往里并（并进去马上就收尾了，另起一条排在后面更合适） */
  startedAt: number;
  /** small 并行播的小档 / current 正在播的大档 / queue 排队中的大档 */
  slot: "small" | "current" | "queue";
}

function useFxQueue() {
  const [items, setItems] = useState<FxItem[]>([]);
  /** 和 items 是同一份：socket 回调 / 定时器里直接读改（setState 的函数式更新里不适合排定时器） */
  const listRef = useRef<FxItem[]>([]);
  const seq = useRef(0);
  const timers = useRef(new Set<ReturnType<typeof setTimeout>>()).current;

  const commit = useCallback((next: FxItem[]) => {
    listRef.current = next;
    setItems(next);
  }, []);

  /** 过一会儿再做（看门狗）；组件卸载时没到点的一起清掉 */
  const after = useCallback(
    (fn: () => void, ms: number) => {
      const t = setTimeout(() => {
        timers.delete(t);
        fn();
      }, ms);
      timers.add(t);
    },
    [timers],
  );

  useEffect(() => {
    const pending = timers;
    return () => {
      pending.forEach((t) => clearTimeout(t));
      pending.clear();
    };
  }, [timers]);

  /** 一条播完（或看门狗到点）：摘掉它；正在播的大档没了就让队首顶上 */
  const remove = useCallback(
    (uid: number) => {
      const cur = listRef.current;
      if (!cur.some((it) => it.uid === uid)) return;
      const rest = cur.filter((it) => it.uid !== uid);
      const head = rest.find((it) => it.slot === "queue");
      if (head && !rest.some((it) => it.slot === "current")) {
        commit(
          rest.map((it) =>
            it.uid === head.uid ? { ...it, slot: "current" as const, startedAt: Date.now() } : it,
          ),
        );
        after(() => remove(head.uid), TIER_MS[head.tier] + WATCHDOG_MS);
      } else {
        commit(rest);
      }
    },
    [commit, after],
  );

  /** 把一条新特效放上台：小档并行（满了挤掉最早的），大档排队（满了丢掉等得最久的） */
  const admit = useCallback(
    (list: FxItem[], item: FxItem) => {
      const big = BIG_TIERS.includes(item.tier);
      const same = list.filter((it) => it.slot === (big ? "queue" : "small"));
      const cap = big ? MAX_QUEUE : MAX_SMALL;
      // 大档丢队首（等得最久的）；小档丢开始得最早的那条
      const oldest =
        same.length >= cap
          ? big
            ? same[0]
            : same.reduce((a, b) => (a.startedAt <= b.startedAt ? a : b))
          : null;
      const rest = oldest ? list.filter((it) => it.uid !== oldest.uid) : list;
      const playing = big && list.some((it) => it.slot === "current");
      const slot: FxItem["slot"] = big ? (playing ? "queue" : "current") : "small";
      commit([...rest, { ...item, slot }]);
      // 小档没有播完回调，全靠这个定时器卸载（动画时长一过就摘）；大档自己会回调，定时器只是兜底
      if (slot !== "queue") after(() => remove(item.uid), TIER_MS[item.tier] + (big ? WATCHDOG_MS : 200));
    },
    [commit, after, remove],
  );

  const push = useCallback(
    (input: GiftFxInput) => {
      const now = Date.now();
      const count = Math.max(1, Math.floor(Number(input.count) || 1));
      const total = Math.max(0, Number(input.price) || 0) * count;
      const key = `${input.fromKey}|${input.giftId}`;
      let list = listRef.current;

      // 2 秒内同一个人连送同一个礼物：并到那一条上（排队中的 / 正在播的都算），累加连击数
      const i = list.findIndex(
        (it) =>
          it.key === key &&
          now - it.at < MERGE_MS &&
          (it.slot === "queue" || now - it.startedAt < TIER_MS[it.tier] * 0.75),
      );
      if (i >= 0) {
        const it = list[i];
        // 档位按累计的总价算：连送 3 个 88 的和一个送 3 个是一回事，都该是大档
        const tier = higherTier(it.tier, giftTier(it.total + total));
        const merged: FxItem = {
          ...it,
          count: it.count + count,
          total: it.total + total,
          tier,
          combo: it.combo + 1,
          at: now,
        };
        // 档位没变（或还在排队）：原地累加，动画照常播，横幅上的数字跟着变
        if (it.slot === "queue" || tier === it.tier) {
          commit(list.map((x) => (x.uid === it.uid ? merged : x)));
          return;
        }
        // 正在播的那条累计总价升了档：换成新的一条从头播（数目、连击都带过去）
        list = list.filter((x) => x.uid !== it.uid);
        admit(list, { ...merged, uid: ++seq.current, startedAt: now });
        return;
      }

      admit(list, {
        ...input,
        count,
        total,
        key,
        tier: giftTier(total),
        uid: ++seq.current,
        combo: 1,
        at: now,
        startedAt: now,
        slot: "small",
      });
    },
    [admit, commit],
  );

  return { items, push, remove };
}

/* ---------------- 动画的公共部分 ---------------- */

/** 统一走原生驱动：动画在 UI 线程跑，JS 线程再忙也不掉帧 */
const NATIVE = { useNativeDriver: true } as const;

/** 一直循环到组件卸载（卸载时 stop） */
const forever = (a: Animated.CompositeAnimation) => Animated.loop(a, { iterations: -1 });

/** 插值节点（translateX / opacity 这些位置上放的动画节点） */
type Interp = ReturnType<Animated.Value["interpolate"]>;

/**
 * 一场特效的主时间轴：t 从 0 匀速走到 1，走完回调 onDone 让上层把自己卸掉。
 * run 用来启动这场里的其它动画（登记在册），组件卸载时连主时间轴一起停掉——不留后台动画。
 */
function useShow(duration: number, onDone: () => void) {
  const t = useAnimatedValue(0);
  const running = useRef<Animated.CompositeAnimation[]>([]);
  // 回调经 ref 调「最新的」：横幅上的数字变了会重渲染，主时间轴不能跟着重来
  const doneRef = useRef(onDone);
  doneRef.current = onDone;

  useEffect(() => {
    const list = running.current;
    const main = Animated.timing(t, { ...NATIVE, toValue: 1, duration, easing: Easing.linear });
    list.push(main);
    main.start(({ finished }) => {
      if (finished) doneRef.current();
    });
    return () => {
      list.splice(0).forEach((a) => a.stop());
    };
  }, [duration, t]);

  const run = useCallback((a: Animated.CompositeAnimation) => {
    running.current.push(a);
    a.start();
  }, []);
  return { t, run };
}

/** 光晕：几层同心圆、外层更淡，叠出「中间亮四周暗」。放在一个定好尺寸的容器里铺满 */
function Glow({ color, strength = 1 }: { color: string; strength?: number }) {
  return (
    <>
      {GLOW_LAYERS.map(([size, alpha], i) => (
        <View
          key={i}
          style={[styles.glowLayer, { margin: `${((1 - size) / 2) * 100}%`, backgroundColor: color, opacity: alpha * strength }]}
        />
      ))}
    </>
  );
}
/** 光晕的层数：[占容器的比例, 透明度] */
const GLOW_LAYERS: readonly [number, number][] = [
  [1, 0.1],
  [0.66, 0.16],
  [0.4, 0.24],
];

/** 锯齿波：把 0→1 的时间轴映射成 0 → -amp → 0 → -amp … → 0，用来做一上一下的小颠簸 */
function zigzag(t: Animated.Value, cycles: number, amp: number): Interp {
  const inputRange: number[] = [];
  const outputRange: number[] = [];
  const steps = cycles * 2;
  for (let k = 0; k <= steps; k++) {
    inputRange.push(k / steps);
    outputRange.push(k % 2 === 0 ? 0 : -amp);
  }
  return t.interpolate({ inputRange, outputRange });
}

/** 屏幕震动：整页一起抖才像「屏幕震动」，所以页面根节点的 transform 也绑这一个值 */
const shakeValue = new Animated.Value(0);
const SHAKE_T = [0, 0.09, 0.18, 0.27, 0.36, 0.45, 0.55, 0.64, 0.73, 0.82, 0.91, 1];
const SHAKE_X = [0, -7, 7, -5, 5, -4, 4, -3, 3, -2, 2, 0];
const SHAKE_Y = [0, 4, -4, -3, 3, -2, 2, -1, 1, 1, -1, 0];
/** 页面根节点用：transform: [{ translateX: giftFxShake.x }, { translateY: giftFxShake.y }] */
export const giftFxShake = {
  x: shakeValue.interpolate({ inputRange: SHAKE_T, outputRange: SHAKE_X }),
  y: shakeValue.interpolate({ inputRange: SHAKE_T, outputRange: SHAKE_Y }),
};

/* ---------------- 小档：一串礼物带着拖尾划过播放器 ---------------- */

/** 拖尾里每一个：从画面外一头滑到另一头，delay 越大出发越晚。首尾都在画面外，不用做淡入淡出 */
function TrailDot({
  x0, x1, delay, travel, y, dy = 0, size, opacity, children,
}: {
  x0: number; x1: number; delay: number; travel: number; y: number; dy?: number; size: number; opacity: number; children: ReactNode;
}) {
  const x = useAnimatedValue(x0);
  useEffect(() => {
    const a = Animated.timing(x, { ...NATIVE, toValue: x1, duration: travel, delay, easing: Easing.inOut(Easing.quad) });
    a.start();
    return () => a.stop();
  }, [x, x1, travel, delay]);
  return (
    <Animated.View
      style={[
        styles.spot,
        {
          top: y + dy - size / 2,
          width: size,
          height: size,
          marginLeft: -size / 2,
          opacity,
          transform: [{ translateX: x }],
        },
      ]}
    >
      {children}
    </Animated.View>
  );
}

/** 几条道在播放器里的高度（比例）：高低错开，免得几条同时来时叠成一团 */
const TRAIL_LANES = [0.3, 0.68, 0.47, 0.84];
/** 拖尾：领头的后面跟几个——字号是领头的几成、多淡 */
const TRAIL_TAIL: readonly { scale: number; opacity: number }[] = [
  { scale: 0.76, opacity: 0.86 },
  { scale: 0.62, opacity: 0.72 },
  { scale: 0.52, opacity: 0.6 },
  { scale: 0.43, opacity: 0.5 },
  { scale: 0.36, opacity: 0.42 },
  { scale: 0.3, opacity: 0.35 },
  { scale: 0.25, opacity: 0.28 },
];

/**
 * 小档（float / drive）：一串礼物带着拖尾从播放器上一划而过。
 * 领头的最大，后面的依次变小变淡、晚一点出发，拉开就是一条彗星；drive 再加两道光带和脚下一团金光。
 * lane 决定走哪条道、往哪个方向（单数道从右往左，别都往一边挤）。
 */
function TrailFx({ fx, lane }: { fx: FxItem; lane: number }) {
  const { width: W } = useWindowDimensions();
  const playerH = (W * 9) / 16;
  const big = fx.tier !== "float";
  const lead = big ? 50 : 40;
  const tailN = big ? 7 : 4;
  const travel = big ? 1750 : 1550;
  const gap = big ? 90 : 80;
  const from = lane % 2 === 0 ? -lead : W + lead;
  const to = lane % 2 === 0 ? W + lead : -lead;
  const y = playerH * TRAIL_LANES[lane % TRAIL_LANES.length];
  const glyph = (size: number) => <GiftGlyph giftId={fx.giftId} icon={fx.icon} size={size} />;

  // 渲染顺序 = 叠放顺序：先铺光带和拖尾，领头的最后画、压在最上面
  const dots: { delay: number; size: number; opacity: number; dy?: number; node: ReactNode }[] = [];
  if (big) {
    dots.push({ delay: 150, size: 3, opacity: 0.7, node: <View style={[styles.streak, { width: W * 0.42 }]} /> });
    dots.push({ delay: 290, size: 2, opacity: 0.38, dy: 8, node: <View style={[styles.streak, { width: W * 0.28 }]} /> });
  }
  for (let i = tailN; i >= 1; i--) {
    const t = TRAIL_TAIL[i - 1];
    dots.push({ delay: gap * i, size: lead * t.scale, opacity: t.opacity, node: glyph(lead * t.scale) });
  }
  if (big) dots.push({ delay: 0, size: lead * 2.8, opacity: 0.55, node: <Glow color="#ffd60a" /> });
  dots.push({ delay: 0, size: lead, opacity: 1, node: glyph(lead) });

  return (
    <>
      {dots.map((d, i) => (
        <TrailDot key={i} x0={from} x1={to} delay={d.delay} travel={travel} y={y} dy={d.dy} size={d.size} opacity={d.opacity}>
          {d.node}
        </TrailDot>
      ))}
    </>
  );
}

/* ---------------- 横幅：谁 送出 什么 ×几个 ---------------- */

type Tone = "blue" | "violet" | "gold";

/** 横幅配色：中档蓝紫（网页默认横幅）、大档紫红、特大档 / 顶格金色（网页 rocket / epic 两套的色调） */
const TONES: Record<Tone, { bg: string; border: string; tail: string; halo: string; name: string; count: string }> = {
  blue: { bg: "rgba(14,32,72,.84)", border: "rgba(160,200,255,.55)", tail: "rgba(94,92,230,.55)", halo: "rgba(10,132,255,.4)", name: "#cfe6ff", count: "#ffd60a" },
  violet: { bg: "rgba(44,18,74,.86)", border: "rgba(214,187,255,.6)", tail: "rgba(168,85,247,.55)", halo: "rgba(168,85,247,.4)", name: "#eadcff", count: "#ffe066" },
  gold: { bg: "rgba(38,24,2,.88)", border: "#ffd60a", tail: "rgba(255,170,0,.55)", halo: "rgba(255,184,0,.45)", name: "#ffe9a8", count: "#fff3b0" },
};

/** 连击数：每 +1 弹一下（上层把 key 设成 combo，一变就重新挂载、重播进场） */
function ComboBadge({ combo, giant = false }: { combo: number; giant?: boolean }) {
  const pop = useAnimatedValue(0.4);
  useEffect(() => {
    const a = Animated.spring(pop, { ...NATIVE, toValue: 1, friction: 4, tension: 120 });
    a.start();
    return () => a.stop();
  }, [pop]);
  return (
    <Animated.View style={[styles.combo, giant && styles.comboGiant, { transform: [{ scale: pop }] }]}>
      <Text allowFontScaling={false} style={[styles.comboText, giant && styles.comboTextGiant]}>🔥 连击 {combo}</Text>
    </Animated.View>
  );
}

/**
 * 发送者横幅：图标 +「谁 送出 什么 ×几个」，连击大于 1 时带连击数。
 * 光效全靠半透明叠层 + 透明度动画：外面两层光晕一明一暗地呼吸，一道高光从左到右扫过，
 * 右侧拖两条越来越淡的薄片当渐变。位置固定在弹幕区顶上（top 由 RoomScreen 量出来），不挡返回键。
 */
function Banner({ fx, top, tone, t, run, big = false, giant = false }: {
  fx: FxItem; top: number; tone: Tone; t: Animated.Value; run: (a: Animated.CompositeAnimation) => void; big?: boolean; giant?: boolean;
}) {
  const c = TONES[tone];
  const { width: W } = useWindowDimensions();
  const breathe = useAnimatedValue(0);
  const sweep = useAnimatedValue(0);
  useEffect(() => {
    run(forever(Animated.timing(breathe, { ...NATIVE, toValue: 1, duration: 1300, easing: Easing.linear })));
    run(forever(Animated.timing(sweep, { ...NATIVE, toValue: 1, duration: 1500, easing: Easing.inOut(Easing.sin) })));
  }, [run, breathe, sweep]);

  // 进场弹一下，最后 8% 淡出上浮；都跟着这场的主时间轴走
  const m = useMemo(
    () => ({
      opacity: t.interpolate({ inputRange: [0, 0.06, 0.92, 1], outputRange: [0, 1, 1, 0] }),
      scale: t.interpolate({
        inputRange: [0, 0.07],
        outputRange: [0.55, 1],
        extrapolate: "clamp",
        easing: Easing.out(Easing.back(1.8)),
      }),
      lift: t.interpolate({ inputRange: [0.92, 1], outputRange: [0, -14], extrapolateLeft: "clamp" }),
      // 0 和 1 映射成同一个透明度：循环回来时不跳
      haloNear: breathe.interpolate({ inputRange: [0, 0.5, 1], outputRange: [0.4, 0.9, 0.4] }),
      haloFar: breathe.interpolate({ inputRange: [0, 0.5, 1], outputRange: [0.14, 0.34, 0.14] }),
      sweepX: sweep.interpolate({ inputRange: [0, 1], outputRange: [-70, W + 70] }),
    }),
    [t, breathe, sweep, W],
  );

  return (
    <Animated.View style={[styles.bannerWrap, giant && styles.bannerWrapGiant, { top, opacity: m.opacity, transform: [{ translateY: m.lift }] }]}>
      <View style={[styles.bannerStack, giant && styles.bannerStackGiant]}>
        {/* 光晕：两层比横幅大一圈的薄片，一明一暗地呼吸 */}
        <Animated.View style={[styles.bannerHaloFar, { backgroundColor: c.halo, opacity: m.haloFar }]} />
        <Animated.View style={[styles.bannerHaloNear, { backgroundColor: c.halo, opacity: m.haloNear }]} />
        {!giant ? (
          <>
            {/* 渐变的尾巴：右侧两层越来越淡的薄片 */}
            <View style={[styles.bannerTailFar, { backgroundColor: c.tail }]} />
            <View style={[styles.bannerTailNear, { backgroundColor: c.tail }]} />
          </>
        ) : null}
        <Animated.View
          style={[
            styles.bannerCore,
            big && styles.bannerCoreBig,
            giant && styles.bannerCoreGiant,
            { backgroundColor: c.bg, borderColor: c.border, transform: [{ scale: m.scale }] },
          ]}
        >
          {/* 高光扫过：裁在横幅形状里的一条斜白光 */}
          <View style={[styles.bannerShine, giant && styles.bannerShineGiant]}>
            <Animated.View style={[styles.bannerSweep, { transform: [{ skewX: "-18deg" }, { translateX: m.sweepX }] }]} />
          </View>
          {giant ? (
            <>
              <Text allowFontScaling={false} style={styles.epicKicker}>— 全 场 盛 典 —</Text>
              <View style={styles.epicRow}>
                <GiftGlyph giftId={fx.giftId} icon={fx.icon} size={50} />
                <Text style={[styles.bannerText, styles.bannerTextBig]} numberOfLines={1}>
                  <Text style={[styles.bannerName, { color: c.name }]}>{fx.fromName}</Text> 送出 {fx.giftName}
                </Text>
              </View>
              <View style={styles.epicRow}>
                <Text allowFontScaling={false} style={[styles.epicCount, { color: c.count }]}>×{fx.count}</Text>
                {fx.combo > 1 ? (
                  <ComboBadge key={fx.combo} combo={fx.combo} giant />
                ) : (
                  <Text style={styles.epicValue}>价值 {fx.total} 币</Text>
                )}
              </View>
            </>
          ) : (
            <>
              <GiftGlyph giftId={fx.giftId} icon={fx.icon} size={big ? 38 : 28} />
              <Text style={[styles.bannerText, big && styles.bannerTextBig]} numberOfLines={1}>
                <Text style={[styles.bannerName, { color: c.name }]}>{fx.fromName}</Text> 送出 {fx.giftName}
              </Text>
              <Text allowFontScaling={false} style={[styles.bannerCount, big && styles.bannerCountBig, { color: c.count }]}>
                ×{fx.count}
              </Text>
              {fx.combo > 1 ? <ComboBadge key={fx.combo} combo={fx.combo} /> : null}
            </>
          )}
        </Animated.View>
      </View>
    </Animated.View>
  );
}

/* ---------------- 烟花：一朵 / 多轮 ---------------- */

const SPARK_COLORS = ["#ffd60a", "#ff6b6b", "#6bcbef", "#b388ff", "#69f0ae", "#ffffff"];

/** 每一轮烟花在哪儿炸：横着铺满屏宽，纵向上避开信息条那一行；位置伪随机但同一场里稳定 */
function planRounds(
  uid: number, n: number, W: number, yMin: number, yMax: number, gap: number, radius: number,
): { at: number; x: number; y: number; radius: number }[] {
  const lo = Math.min(yMin, yMax);
  return Array.from({ length: n }, (_, i) => ({
    at: i * gap,
    x: W * (0.18 + 0.64 * seeded(uid, i)),
    y: lo + Math.max(0, yMax - yMin) * seeded(uid, i + 10),
    radius: radius * (0.85 + 0.3 * seeded(uid, i + 20)),
  }));
}

/**
 * 一朵烟花：中心的礼物图标弹开、光环扩散，火花呈放射状飞散后熄灭；放完回调 onDone 把自己卸掉。
 * 火花的省节点写法：每个火花先转好角度（静态），再沿自己的竖轴平移（动画）——一条动画值驱动全部火花，
 * 远近分三组共用三条插值。一朵 20~24 个火花，动画节点十个左右。
 */
function Burst({ x, y, radius, count, delay, hue, icon, giftId, onDone }: {
  x: number; y: number; radius: number; count: number; delay: number; hue: number;
  icon?: string; giftId: string; onDone: () => void;
}) {
  const fly = useAnimatedValue(0);
  const pop = useAnimatedValue(0);
  const ring = useAnimatedValue(0.2);
  const doneRef = useRef(onDone);
  doneRef.current = onDone;

  useEffect(() => {
    const a = Animated.parallel([
      Animated.timing(fly, { ...NATIVE, toValue: 1, duration: 1000, delay, easing: Easing.out(Easing.cubic) }),
      Animated.timing(pop, { ...NATIVE, toValue: 1, duration: 460, delay }),
      Animated.timing(ring, { ...NATIVE, toValue: 3.4, duration: 900, delay, easing: Easing.out(Easing.cubic) }),
    ]);
    a.start(({ finished }) => {
      if (finished) doneRef.current();
    });
    return () => a.stop();
  }, [fly, pop, ring, delay]);

  const m = useMemo(
    () => ({
      far: fly.interpolate({ inputRange: [0, 1], outputRange: [0, -radius] }),
      mid: fly.interpolate({ inputRange: [0, 1], outputRange: [0, -radius * 0.72] }),
      near: fly.interpolate({ inputRange: [0, 1], outputRange: [0, -radius * 0.46] }),
      // 轮到它之前是看不见的（fly = 0 时透明度 0）
      sparkOpacity: fly.interpolate({ inputRange: [0, 0.03, 0.5, 1], outputRange: [0, 1, 1, 0] }),
      ringOpacity: ring.interpolate({ inputRange: [0.2, 0.9, 3.4], outputRange: [0, 0.85, 0] }),
      popScale: pop.interpolate({ inputRange: [0, 0.35, 1], outputRange: [0.2, 1.35, 1] }),
      popOpacity: pop.interpolate({ inputRange: [0, 0.2, 0.75, 1], outputRange: [0, 1, 1, 0] }),
    }),
    [fly, ring, pop, radius],
  );
  const reach = [m.far, m.mid, m.near];

  // 炸点 (x, y) 是一个 0×0 的点，每样东西用负偏移把中心对到点上（不靠父容器的对齐规则）
  return (
    <View style={[styles.burst, { left: x, top: y }]}>
      <Animated.View style={[styles.burstFlash, { opacity: m.ringOpacity, transform: [{ scale: m.popScale }] }]}>
        <Glow color="#fff7c2" strength={1.4} />
      </Animated.View>
      {Array.from({ length: count }, (_, i) => {
        // 三种火花轮着来：圆点 / 长条 / 短条
        const kind = i % 3;
        const w = kind === 0 ? 6 : kind === 1 ? 4 : 3;
        const h = kind === 0 ? 6 : kind === 1 ? 14 : 10;
        return (
          <Animated.View
            key={i}
            style={[
              styles.spark,
              {
                width: w,
                height: h,
                marginLeft: -w / 2,
                marginTop: -h / 2,
                borderRadius: w / 2,
                backgroundColor: SPARK_COLORS[(i * 5 + hue) % SPARK_COLORS.length],
                opacity: m.sparkOpacity,
                transform: [{ rotate: `${(360 / count) * i + (i % 2) * 6}deg` }, { translateY: reach[kind] }],
              },
            ]}
          />
        );
      })}
      <Animated.View style={[styles.burstRing, { opacity: m.ringOpacity, transform: [{ scale: ring }] }]} />
      <Animated.View style={[styles.burstCore, { opacity: m.popOpacity, transform: [{ scale: m.popScale }] }]}>
        <GiftGlyph giftId={giftId} icon={icon} size={40} />
      </Animated.View>
    </View>
  );
}

/** 多轮烟花：按时间表一轮一轮挂上去，每朵放完就卸掉——没到点的不占节点 */
function Fireworks({ rounds, count, hue, icon, giftId }: {
  rounds: { at: number; x: number; y: number; radius: number }[]; count: number; hue: number; icon?: string; giftId: string;
}) {
  const [live, setLive] = useState<number[]>([]);
  useEffect(() => {
    const timers = rounds.map((r, i) => setTimeout(() => setLive((prev) => [...prev, i]), r.at));
    return () => timers.forEach((t) => clearTimeout(t));
  }, [rounds]);
  return (
    <>
      {live.map((i) => {
        const r = rounds[i];
        return (
          <Burst
            key={i}
            x={r.x}
            y={r.y}
            radius={r.radius}
            count={count}
            delay={0}
            hue={hue + i}
            icon={icon}
            giftId={giftId}
            onDone={() => setLive((prev) => prev.filter((x) => x !== i))}
          />
        );
      })}
    </>
  );
}

/* ---------------- 中档：三队礼物横穿 + 光效横幅 ---------------- */

/** 三条道在播放器里的高度和出发时间（越晚出发的越靠下） */
const CONVOY = [
  { lane: 0.24, delay: 0 },
  { lane: 0.56, delay: 340 },
  { lane: 0.86, delay: 680 },
];
/** 一队礼物里各个的大小：中间的最大，像一支车队 */
const CONVOY_SIZES = [30, 38, 48, 38, 30];

/** 一队：整队共用一个位移值，后面拖一道光带；单数道从右往左 */
function ConvoyLane({ fx, index, y, bob }: { fx: FxItem; index: number; y: number; bob: Interp }) {
  const { width: W } = useWindowDimensions();
  const x = useAnimatedValue(0);
  const ltr = index % 2 === 0;
  useEffect(() => {
    const a = Animated.timing(x, { ...NATIVE, toValue: 1, duration: 1900, delay: CONVOY[index].delay, easing: Easing.inOut(Easing.cubic) });
    a.start();
    return () => a.stop();
  }, [x, index]);
  const shift = useMemo(
    () => x.interpolate({ inputRange: [0, 1], outputRange: ltr ? [-320, W + 320] : [W + 320, -320] }),
    [x, ltr, W],
  );
  return (
    <Animated.View
      style={[styles.convoy, { top: y, flexDirection: ltr ? "row" : "row-reverse", transform: [{ translateX: shift }, { translateY: bob }] }]}
    >
      <View style={[styles.streak, { width: 64, opacity: 0.65 }]} />
      {CONVOY_SIZES.map((s, i) => (
        <GiftGlyph key={i} giftId={fx.giftId} icon={fx.icon} size={s} />
      ))}
    </Animated.View>
  );
}

/** 中档（fireworks）：三队礼物横穿播放器 + 发送者名字的光效横幅 */
function ConvoyFx({ fx, bannerTop, done }: ShowInner) {
  const { width: W } = useWindowDimensions();
  const playerH = (W * 9) / 16;
  const { t, run } = useShow(TIER_MS.fireworks, done);
  // 一上一下的小颠簸：全队共用一条插值
  const bob = useMemo(() => zigzag(t, 16, 5), [t]);
  return (
    <>
      {CONVOY.map((c, i) => (
        <ConvoyLane key={i} fx={fx} index={i} y={playerH * c.lane - 24} bob={bob} />
      ))}
      <Banner fx={fx} top={bannerTop} tone="blue" t={t} run={run} />
    </>
  );
}

/* ---------------- 大档：全屏烟花 ---------------- */

/** 大档（rocket）：全屏烟花，一轮接一轮（5 轮、多色火花）+ 横幅 */
function PyroFx({ fx, bannerTop, done }: ShowInner) {
  const { width: W, height: H } = useWindowDimensions();
  const playerH = (W * 9) / 16;
  const { t, run } = useShow(TIER_MS.rocket, done);
  // 炸点铺在弹幕区那一带：上沿压到横幅下面一点，下沿给底部输入栏留出地方
  const rounds = useMemo(
    () => planRounds(fx.uid, 5, W, Math.max(playerH + 110, bannerTop + 90), H - 140, 640, W * 0.3),
    [fx.uid, W, H, playerH, bannerTop],
  );
  return (
    <>
      <Fireworks rounds={rounds} count={20} hue={1} icon={fx.icon} giftId={fx.giftId} />
      <Banner fx={fx} top={bannerTop} tone="violet" t={t} run={run} />
    </>
  );
}

/* ---------------- 特大档：火箭升空 + 尾焰 + 屏幕震动 + 金色大横幅 ---------------- */

/** 发射架上的冲击波：一圈金边扩散着淡出 */
function LaunchRing({ x, y, delay }: { x: number; y: number; delay: number }) {
  const ring = useAnimatedValue(0.2);
  useEffect(() => {
    const a = Animated.timing(ring, { ...NATIVE, toValue: 6, duration: 900, delay, easing: Easing.out(Easing.cubic) });
    a.start();
    return () => a.stop();
  }, [ring, delay]);
  const opacity = useMemo(() => ring.interpolate({ inputRange: [0.2, 1.2, 6], outputRange: [0, 0.8, 0] }), [ring]);
  return (
    <View style={[styles.burst, { left: x, top: y }]}>
      <Animated.View style={[styles.launchRing, { opacity, transform: [{ scale: ring }] }]} />
    </View>
  );
}

/** 升空时的速度线：一道白光从下往上窜，窜到头再来 */
function SpeedLine({ x, delay, duration }: { x: number; delay: number; duration: number }) {
  const y = useAnimatedValue(340);
  useEffect(() => {
    const a = forever(Animated.timing(y, { ...NATIVE, toValue: -640, duration, delay, easing: Easing.in(Easing.quad) }));
    a.start();
    return () => a.stop();
  }, [y, delay, duration]);
  // inputRange 必须从小到大（从下往上窜：340 是起点，-640 是终点）
  const opacity = useMemo(
    () => y.interpolate({ inputRange: [-640, -300, 160, 340], outputRange: [0, 0.7, 0.7, 0] }),
    [y],
  );
  return <Animated.View style={[styles.speedLine, { left: x, opacity, transform: [{ translateY: y }] }]} />;
}

/** 尾焰里掉下来的火星：往下飘、越飘越淡，循环到火箭出屏 */
function Ember({ x, delay, duration }: { x: number; delay: number; duration: number }) {
  const v = useAnimatedValue(0);
  useEffect(() => {
    const a = Animated.loop(
      Animated.timing(v, { ...NATIVE, toValue: 1, duration, delay, easing: Easing.in(Easing.quad) }),
      { iterations: 6 },
    );
    a.start();
    return () => a.stop();
  }, [v, delay, duration]);
  const m = useMemo(
    () => ({
      y: v.interpolate({ inputRange: [0, 1], outputRange: [12, 96] }),
      opacity: v.interpolate({ inputRange: [0, 1], outputRange: [0.95, 0] }),
    }),
    [v],
  );
  return (
    <Animated.View
      style={[styles.ember, { left: x, opacity: m.opacity, transform: [{ translateY: m.y }] }]}
    />
  );
}

const ROCKET_LINES = [-52, 44, -26, 66];
const ROCKET_EMBERS = [-16, 6, -4, 18, -22, 12];

/** 特大档（carteam）：火箭驮着礼物升空 + 尾焰 + 屏幕震动 + 金色大横幅 */
function RocketFx({ fx, bannerTop, done }: ShowInner) {
  const { width: W, height: H } = useWindowDimensions();
  const { t, run } = useShow(TIER_MS.carteam, done);
  const show = useAnimatedValue(0); // 0 = 缩着，1 = 站上发射架
  const rise = useAnimatedValue(0); // 0 = 发射架，1 = 冲出屏幕顶
  const flame = useAnimatedValue(0);
  // 发射架的高度：整列火箭的顶在这里，火箭 + 火焰大约 200 高，落在屏幕下半截
  const padTop = H * 0.6;
  const padX = W / 2;
  const padY = padTop + 176;

  useEffect(() => {
    // 火箭弹上发射架
    run(Animated.spring(show, { ...NATIVE, toValue: 1, friction: 5, tension: 90 }));
    // 升空：先慢后快，2.4 秒冲出屏幕
    run(Animated.timing(rise, { ...NATIVE, toValue: 1, duration: 2400, delay: 380, easing: Easing.in(Easing.cubic) }));
    // 尾焰抖动：一跳一跳的，闪得越乱越像火
    run(Animated.loop(Animated.timing(flame, { ...NATIVE, toValue: 1, duration: 110, easing: Easing.linear }), { iterations: 22 }));
    // 屏幕震动：点火后抖两轮（正着抖一遍，倒着再抖一遍，两头都是 0）
    run(
      Animated.sequence([
        Animated.timing(shakeValue, { ...NATIVE, toValue: 1, duration: 560, delay: 300, easing: Easing.linear }),
        Animated.timing(shakeValue, { ...NATIVE, toValue: 0, duration: 560, delay: 160, easing: Easing.linear }),
      ]),
    );
  }, [run, show, rise, flame]);

  // 卸载（退出直播间 / 被更高档顶掉）时把页面扳正：动画上面已经停了，这里把位移归零
  useEffect(() => () => shakeValue.setValue(0), []);

  const m = useMemo(
    () => ({
      pop: show.interpolate({ inputRange: [0, 1], outputRange: [0.3, 1] }),
      riseY: rise.interpolate({ inputRange: [0, 1], outputRange: [padTop, -H * 0.5] }),
      flameY: flame.interpolate({ inputRange: [0, 1], outputRange: [1, 1.7] }),
      flameO: flame.interpolate({ inputRange: [0, 1], outputRange: [1, 0.55] }),
      // 点火那一瞬整屏闪一层金光
      flash: t.interpolate({ inputRange: [0, 0.06, 0.16, 0.3], outputRange: [0, 0.9, 0, 0], extrapolateRight: "clamp" }),
    }),
    [show, rise, flame, t, padTop, H],
  );

  return (
    <>
      <Animated.View style={[styles.flash, { opacity: m.flash }]} />
      {ROCKET_LINES.map((dx, i) => (
        <SpeedLine key={i} x={padX + dx} delay={380 + i * 110} duration={460 + i * 50} />
      ))}
      {[380, 560, 740].map((d) => (
        <LaunchRing key={d} x={padX} y={padY} delay={d} />
      ))}
      <Animated.View style={[styles.rocketCol, { left: padX, transform: [{ translateY: m.riseY }, { scale: m.pop }] }]}>
        <GiftGlyph giftId={fx.giftId} icon={fx.icon} size={54} />
        <Text allowFontScaling={false} style={styles.rocketEmoji}>🚀</Text>
        <Animated.View style={[styles.flameWrap, { opacity: m.flameO, transform: [{ scaleY: m.flameY }] }]}>
          <Text allowFontScaling={false} style={styles.flameEmoji}>🔥</Text>
        </Animated.View>
        {ROCKET_EMBERS.map((dx, i) => (
          <Ember key={i} x={dx} delay={i * 90} duration={520 + i * 40} />
        ))}
      </Animated.View>
      <Banner fx={fx} top={bannerTop} tone="gold" t={t} run={run} big />
    </>
  );
}

/* ---------------- 顶格：全屏盛典 ---------------- */

/** 金币雨里的一枚：从屏幕顶上掉到底下，头上淡入、快落地时淡出 */
function Coin({ x, delay, duration, H, size, emoji, tilt }: {
  x: number; delay: number; duration: number; H: number; size: number; emoji: string; tilt: number;
}) {
  const y = useAnimatedValue(-60);
  useEffect(() => {
    const a = Animated.timing(y, { ...NATIVE, toValue: H + 60, duration, delay, easing: Easing.in(Easing.quad) });
    a.start();
    return () => a.stop();
  }, [y, H, duration, delay]);
  const opacity = useMemo(
    () => y.interpolate({ inputRange: [-60, 0, H * 0.86, H + 60], outputRange: [0, 1, 1, 0] }),
    [y, H],
  );
  return (
    <Animated.View style={[styles.coin, { left: x, opacity, transform: [{ translateY: y }, { rotate: `${tilt}deg` }] }]}>
      <Text allowFontScaling={false} style={[styles.glyph, { fontSize: size, lineHeight: size * 1.2 }]}>
        {emoji}
      </Text>
    </Animated.View>
  );
}

/** 金币雨用的 emoji：都是老字符，安卓 7 以上都有（🪙 要安卓 10 才有，不保险） */
const COINS = ["💰", "✨", "💎", "💰", "⭐"];
const COIN_COUNT = 18;

/** 顶格（epic）：多轮烟花 + 金币雨 + 巨型横幅 + 连击数 */
function EpicFx({ fx, bannerTop, done }: ShowInner) {
  const { width: W, height: H } = useWindowDimensions();
  const playerH = (W * 9) / 16;
  const { t, run } = useShow(TIER_MS.epic, done);
  const rounds = useMemo(
    () => planRounds(fx.uid, 7, W, Math.max(playerH + 110, bannerTop + 130), H - 140, 560, W * 0.34),
    [fx.uid, W, H, playerH, bannerTop],
  );
  const coins = useMemo(
    () =>
      Array.from({ length: COIN_COUNT }, (_, i) => ({
        x: 8 + (W - 44) * seeded(fx.uid + 7, i),
        // 最晚出发的也要在整场结束前落地
        delay: seeded(fx.uid + 7, i + 30) * 1900,
        duration: 2300 + seeded(fx.uid + 7, i + 60) * 1300,
        size: 22 + seeded(fx.uid + 7, i + 90) * 20,
        emoji: COINS[i % COINS.length],
        tilt: seeded(fx.uid + 7, i + 120) * 60 - 30,
      })),
    [fx.uid, W],
  );
  // 底部金光一明一暗地呼吸
  const glow = useAnimatedValue(0);
  useEffect(() => {
    run(forever(Animated.timing(glow, { ...NATIVE, toValue: 1, duration: 1100, easing: Easing.linear })));
  }, [run, glow]);
  const m = useMemo(
    () => ({
      pulse: glow.interpolate({ inputRange: [0, 0.5, 1], outputRange: [0.25, 0.6, 0.25] }),
      // 整层跟着主时间轴进场 / 退场，别一上来就硬闪出来
      fade: t.interpolate({ inputRange: [0, 0.08, 0.9, 1], outputRange: [0, 1, 1, 0] }),
    }),
    [glow, t],
  );

  return (
    <>
      {/* 底部金光：一个只露出顶上一截的大圆，看着像地平线在发光 */}
      <Animated.View style={[styles.epicDome, { top: H - W * 0.5, opacity: m.fade }]}>
        <Animated.View style={[StyleSheet.absoluteFill, styles.epicDomeInner, { opacity: m.pulse }]} />
      </Animated.View>
      <Fireworks rounds={rounds} count={24} hue={3} icon={fx.icon} giftId={fx.giftId} />
      {coins.map((c, i) => (
        <Coin key={i} {...c} H={H} />
      ))}
      <Banner fx={fx} top={bannerTop} tone="gold" t={t} run={run} giant />
    </>
  );
}

/* ---------------- 总装 ---------------- */

interface ShowInner {
  fx: FxItem;
  /** 横幅的上沿（弹幕区顶上）：不盖住信息条那一行的返回键 */
  bannerTop: number;
  done: () => void;
}

/** 大档分发：档位名沿用网页（阈值一致），播什么动画按文件头的分档来 */
const ShowFx = memo(function ShowFx({
  fx, bannerTop, onDone,
}: Omit<ShowInner, "done"> & { onDone: (uid: number) => void }) {
  const inner: ShowInner = { fx, bannerTop, done: () => onDone(fx.uid) };
  switch (fx.tier) {
    case "fireworks":
      return <ConvoyFx {...inner} />;
    case "rocket":
      return <PyroFx {...inner} />;
    case "carteam":
      return <RocketFx {...inner} />;
    default:
      return <EpicFx {...inner} />;
  }
});

/**
 * 礼物特效覆盖层。RoomScreen 用 ref 调 push（socket 回调里经 ref 调，不用把处理函数绑进重连 effect 的依赖），
 * bannerTop 传弹幕区的顶：大横幅固定在那儿，盖不到返回键。
 */
export default function GiftFxOverlay({ ref, bannerTop }: { ref?: React.Ref<GiftFxHandle>; bannerTop: number }) {
  const { items, push, remove } = useFxQueue();
  useImperativeHandle(ref, () => ({ push }), [push]);
  const current = items.find((it) => it.slot === "current");
  return (
    // 不接触摸；读屏软件也跳过这一层（纯装饰），免得金币、烟花这些 emoji 抢走焦点、挡住下面的按钮
    <View
      pointerEvents="none"
      accessibilityElementsHidden
      importantForAccessibility="no-hide-descendants"
      style={styles.layer}
    >
      {items
        .filter((it) => it.slot === "small")
        .map((fx) => (
          <TrailFx key={fx.uid} fx={fx} lane={fx.uid} />
        ))}
      {current ? <ShowFx key={current.uid} fx={current} bannerTop={bannerTop} onDone={remove} /> : null}
    </View>
  );
}

const styles = StyleSheet.create({
  layer: { position: "absolute", top: 0, left: 0, right: 0, bottom: 0, zIndex: 60, elevation: 60 },
  /** 拖尾 / 光带的落点：left 从 0 起，靠 translateX 挪；里面内容以落点为中心 */
  spot: { position: "absolute", left: 0, alignItems: "center", justifyContent: "center" },
  glyph: { color: "#fff", textAlign: "center" },
  glowLayer: { position: "absolute", top: 0, left: 0, right: 0, bottom: 0, borderRadius: 999 },
  streak: { height: 3, borderRadius: 2, backgroundColor: "rgba(255,255,255,.8)" },
  /* 横幅 */
  bannerWrap: { position: "absolute", left: 14, right: 64, alignItems: "center" },
  /** 巨型横幅铺满一整行（右边不留给渐变尾巴） */
  bannerWrapGiant: { left: 14, right: 14 },
  bannerStack: { maxWidth: "100%" },
  bannerStackGiant: { alignSelf: "stretch" },
  bannerHaloNear: { position: "absolute", left: -12, right: -12, top: -7, bottom: -7, borderRadius: 999 },
  bannerHaloFar: { position: "absolute", left: -30, right: -30, top: -16, bottom: -16, borderRadius: 999 },
  bannerTailNear: { position: "absolute", right: -26, top: 7, bottom: 7, width: 64, borderRadius: 999 },
  bannerTailFar: { position: "absolute", right: -48, top: 13, bottom: 13, width: 96, borderRadius: 999 },
  bannerCore: {
    flexDirection: "row",
    alignItems: "center",
    maxWidth: "100%",
    paddingLeft: 8,
    paddingRight: 12,
    paddingVertical: 7,
    borderRadius: 999,
    borderWidth: 1.5,
    gap: 8,
  },
  bannerCoreBig: { paddingLeft: 10, paddingRight: 16, paddingVertical: 10, borderWidth: 2, gap: 10 },
  bannerCoreGiant: { flexDirection: "column", paddingHorizontal: 16, paddingVertical: 12, borderRadius: 22, borderWidth: 2, gap: 6 },
  bannerShine: { position: "absolute", top: 0, left: 0, right: 0, bottom: 0, borderRadius: 999, overflow: "hidden" },
  bannerShineGiant: { borderRadius: 22 },
  bannerSweep: { position: "absolute", top: -20, bottom: -20, left: 0, width: 34, backgroundColor: "rgba(255,255,255,.26)" },
  bannerText: { color: "#fff", fontSize: 14, fontWeight: "700", flexShrink: 1 },
  bannerTextBig: { fontSize: 16 },
  bannerName: { color: "#ffe9a8", fontWeight: "800" },
  bannerCount: { fontSize: 18, fontWeight: "800", fontStyle: "italic" },
  bannerCountBig: { fontSize: 26 },
  combo: { backgroundColor: "#ff453a", borderRadius: 999, paddingHorizontal: 7, paddingVertical: 2 },
  comboText: { color: "#fff", fontSize: 12, fontWeight: "800" },
  comboGiant: { paddingHorizontal: 12, paddingVertical: 6 },
  comboTextGiant: { fontSize: 16 },
  epicKicker: { color: "#ffe9a8", fontSize: 12, fontWeight: "700", letterSpacing: 6 },
  epicRow: { flexDirection: "row", alignItems: "center", justifyContent: "center", gap: 10, maxWidth: "100%" },
  epicCount: { fontSize: 46, fontWeight: "900", fontStyle: "italic", textShadowColor: "#ffb800", textShadowOffset: { width: 0, height: 2 }, textShadowRadius: 10 },
  epicValue: { color: "#ffe9a8", fontSize: 14, fontWeight: "700" },
  /* 烟花：炸点是一个 0×0 的点，每样东西用负偏移把中心对到点上（缩放的原点又是各自的中心） */
  burst: { position: "absolute", width: 0, height: 0 },
  spark: { position: "absolute", left: 0, top: 0 },
  burstRing: { position: "absolute", left: -22, top: -22, width: 44, height: 44, borderRadius: 22, borderWidth: 2, borderColor: "#ffd60a" },
  burstCore: { position: "absolute", left: -24, top: -24, width: 48, height: 48, alignItems: "center", justifyContent: "center" },
  burstFlash: { position: "absolute", left: -55, top: -55, width: 110, height: 110 },
  /* 中档：横穿的礼物队列 */
  convoy: { position: "absolute", left: 0, alignItems: "center", gap: 6 },
  /* 特大档：火箭 */
  flash: { position: "absolute", top: 0, left: 0, right: 0, bottom: 0, backgroundColor: "rgba(255,200,61,.2)" },
  speedLine: { position: "absolute", top: 0, width: 2, height: 150, borderRadius: 1, backgroundColor: "rgba(255,255,255,.85)" },
  launchRing: { position: "absolute", left: -30, top: -30, width: 60, height: 60, borderRadius: 30, borderWidth: 3, borderColor: "#ffd60a" },
  /** 火箭列：宽度 0，礼物图标和 🚀 靠父容器的 alignItems 居中到 x 上；下面几样是绝对定位，各自给好偏移 */
  rocketCol: { position: "absolute", top: 0, width: 0, alignItems: "center" },
  rocketEmoji: { fontSize: 84, lineHeight: 92 },
  /**
   * 尾焰：缩放的原点是这个盒子的中心。盒子中心线故意放在火苗的上沿（paddingTop = 高度的一半），
   * 这样 scaleY 变大时火苗只往下长、不会往上烧到火箭。
   */
  flameWrap: { position: "absolute", top: 100, left: -40, width: 80, height: 104, paddingTop: 52, alignItems: "center" },
  flameEmoji: { fontSize: 44, lineHeight: 50 },
  ember: { position: "absolute", top: 190, width: 5, height: 5, marginLeft: -2.5, borderRadius: 3, backgroundColor: "#ffb800" },
  /* 顶格：盛典 */
  coin: { position: "absolute", top: 0, left: 0 },
  epicDome: { position: "absolute", left: "-40%", width: "180%", aspectRatio: 1, borderRadius: 999, overflow: "hidden" },
  epicDomeInner: { backgroundColor: "#ffb800" },
});
