import { VideoView, useVideoPlayer, type VideoPlayerStatus } from "expo-video";
import React, { useEffect, useRef } from "react";
import { AppState, StyleSheet, Text, View } from "react-native";

interface Props {
  /** HLS(m3u8) 播放地址 */
  src?: string;
  /** 是否在播（用于显示占位；在播时播放器报错 / 画面不动会自动恢复） */
  live?: boolean;
  /** 暂停（付费墙拦停：缓冲里的分片不能再出声） */
  paused?: boolean;
  /**
   * 原生控制条（播放 / 进度 / 全屏）。主播放器开着；
   * 麦位 / 私密通话的小窗关掉——那颗大播放按钮在小窗里既挡画面又没有意义。
   */
  controls?: boolean;
}

/**
 * 报错后的重试间隔：从 2.5 秒起，连续失败一次加 2.5 秒，最长 10 秒；播起来过就恢复到 2.5 秒。
 * 不设次数上限：以前最多 20 次（约 50 秒）就不再重试，主播那边几十秒后才恢复的流永远等不到。
 */
const RETRY_MS_MIN = 2500;
const RETRY_MS_MAX = 10_000;
const RETRY_MS_STEP = 2500;
/**
 * 播出过之后，画面多久不前进算卡住。缓冲本身不触发重载：起播 / 网络抖一下，缓冲两三秒就好；
 * 连着 6 秒位置都不动，才是真的卡住了（播放器自己不会再恢复）。
 */
const STALL_MS = 6000;
/**
 * 刚换源、还没出过画面时的超时：弱网下起播本来就要好几秒，比中途卡住放宽一些
 * （也要大于最长的重试间隔，不然会和报错重试抢着重载）。
 */
const STARTUP_MS = 15_000;
/** 卡住检测的采样间隔 */
const WATCH_MS = 1000;

export default function VideoPlayer({ src, live, paused = false, controls = true }: Props) {
  const player = useVideoPlayer(src ? { uri: src } : null, (p) => {
    p.loop = false;
    p.muted = false;
    p.play();
  });
  // 最新的属性值：定时器 / 事件回调里读（它们的闭包是建立时的）
  const srcRef = useRef(src);
  srcRef.current = src;
  const liveRef = useRef(live);
  liveRef.current = live;
  const pausedRef = useRef(paused);
  pausedRef.current = paused;
  /** 没被拦停、却处于暂停（原生控制条点了暂停 / 来电时系统收走了声音焦点）：重载后要保持暂停，不能替用户按播放 */
  const userPausedRef = useRef(false);
  /** 退到后台时播放器会被系统暂停，画面不前进是正常的：后台不做重载 */
  const foregroundRef = useRef(AppState.currentState !== "background");
  /** 自动恢复的状态。放 ref 里：定时器 / 事件回调和换源时的重置读写的都是同一份 */
  const recover = useRef({
    /** 当前这个源播出过画面没有（没播出过用起播超时，播出过用卡住超时） */
    played: false,
    /** 最近一次「画面在前进」的时刻 */
    progressAt: 0,
    /** 上次采样的播放位置（null = 下次采样只记不比，比如刚换过源） */
    lastTime: null as number | null,
    /** 当前的重试间隔 */
    delay: RETRY_MS_MIN,
    /** 排定的重试 */
    timer: null as ReturnType<typeof setTimeout> | null,
  }).current;

  // 换源 / 拦停状态变了：自动恢复从头算。加载本身不用管——useVideoPlayer 在源变化时会自己重新加载
  //（以前这里还手动 replace 一次，同一个源等于加载两遍）。
  useEffect(() => {
    recover.played = false;
    recover.progressAt = Date.now();
    recover.lastTime = null;
    recover.delay = RETRY_MS_MIN;
    if (recover.timer) {
      clearTimeout(recover.timer);
      recover.timer = null;
    }
    if (paused) player.pause();
    else if (src && !userPausedRef.current) player.play();
  }, [src, paused, player, recover]);

  // ---- 自动恢复：报错 → 隔一会儿重试；画面不前进 → 重新加载 ----
  // 以前只有播放器报错才重试，缓冲卡住（不报错）完全没人管，用户看到的就是「看几秒就卡住」。
  // 现在只要房间还在播就一直试着恢复；暂停中 / 退到后台 / 没在播时什么都不做（那几种情况画面不动是正常的）。
  useEffect(() => {
    let alive = true;

    /** 现在该不该恢复：没地址、没在播、被拦停、退到后台，这几种都不该 */
    const canRecover = () =>
      !!srcRef.current && !!liveRef.current && !pausedRef.current && foregroundRef.current;

    const clearTimer = () => {
      if (recover.timer) clearTimeout(recover.timer);
      recover.timer = null;
    };

    /** 重新加载当前的源：重新拉播放列表，卡住的连接 / 失效的分片都丢掉重来 */
    const reload = () => {
      const s = srcRef.current;
      if (!s) return;
      clearTimer();
      // 从「刚换源」重新数：还没出过画面
      recover.played = false;
      recover.progressAt = Date.now();
      recover.lastTime = null;
      try {
        // 不用 replace()：那个在 iOS 上是在 UI 线程同步加载的，expo-video 已经标了将废弃
        void player
          .replaceAsync({ uri: s })
          .then(() => {
            if (!alive) return; // 等待期间组件卸载了，播放器已经释放
            // 恢复到重载前的状态：之前在播就接着播，被暂停着的保持暂停。
            // 以等待结束时的最新状态为准：等待途中被拦停的，不能在这里又播起来
            if (!pausedRef.current && !userPausedRef.current) player.play();
            else player.pause();
          })
          .catch(() => {
            /* 这次换源没成：播放器会报错，状态事件那边接着重试 */
          });
      } catch {
        /* 播放器已释放 */
      }
    };

    /** 报错后按当前间隔排一次重试（已经排过就不重复排） */
    const scheduleRetry = () => {
      if (recover.timer) return;
      const delay = recover.delay;
      recover.delay = Math.min(delay + RETRY_MS_STEP, RETRY_MS_MAX);
      recover.timer = setTimeout(() => {
        recover.timer = null;
        // 排定之后才退到后台 / 被拦停的：这一次跳过，回到前台 / 解除拦停后由采样补上
        if (canRecover()) reload();
      }, delay);
    };

    /** 采样一次：看播放器现在的状态，决定要不要重载 */
    const check = () => {
      const now = Date.now();
      if (!canRecover()) {
        // 暂停中（付费墙拦停）/ 退到后台 / 没在播：画面不前进是正常的。把起点挪到现在，等该播的时候重新数
        recover.progressAt = now;
        recover.lastTime = null;
        return;
      }
      let status: VideoPlayerStatus;
      let playing: boolean;
      try {
        status = player.status;
        playing = player.playing;
      } catch {
        return; // 播放器已经释放（组件正在卸载）
      }
      if (status === "error") {
        scheduleRetry();
        return;
      }
      if (status === "readyToPlay" && !playing) {
        // 就绪但没在播 = 被暂停了（原生控制条 / 来电时系统收走了声音焦点）：不是卡住，也不该去动它
        userPausedRef.current = true;
        recover.progressAt = now;
        recover.lastTime = null;
        return;
      }
      if (playing) {
        userPausedRef.current = false;
        recover.played = true;
        // 播起来过：下次报错再从最短间隔开始重试
        recover.delay = RETRY_MS_MIN;
        recover.progressAt = now;
        recover.lastTime = null; // 在播的时候不比较位置；下次采样只记不比
        return;
      }
      // 没在播（缓冲中）：看播放位置跟上次采样比有没有变。读 currentTime 在 Android 上是一次跨线程的读，
      // 正常播放时用不到它，所以放到这里、只在没播的时候读。
      // 只看 currentTime 变大是不行的：重载后它会归零，Android 上直播的 currentTime 还是相对滑动窗口的，
      // 窗口滑动时会往回跳——所以是「变了」而不是「变大」。
      let time: number;
      try {
        time = player.currentTime;
      } catch {
        return; // 播放器已经释放（组件正在卸载）
      }
      const moved = recover.lastTime !== null && Math.abs(time - recover.lastTime) >= 0.05;
      recover.lastTime = time;
      if (moved) {
        recover.progressAt = now;
        return;
      }
      const limit = recover.played ? STALL_MS : STARTUP_MS;
      if (now - recover.progressAt < limit) return;
      console.warn(`[VideoPlayer] ${recover.played ? "画面" : "起播"} ${Math.round(limit / 1000)} 秒没动，重新加载`);
      reload();
    };

    // 播放器报错（源还没就绪 / 凭据被换掉 / 流断了）→ 隔一会儿重试。
    // 刚通过审批的麦位、刚接通的通话、刚开播的房间，对方的流几秒后才到，这时报的都是「源错误」：
    // 这不是真的失败，重试到流上来为止，否则会永远停在第一次失败的黑屏上。
    const sub = player.addListener("statusChange", (e) => {
      if (e.status !== "error" || !canRecover()) return;
      scheduleRetry();
    });

    const tick = setInterval(check, WATCH_MS);

    // 回到前台：播放器在后台被系统暂停过，显式恢复播放（之前是用户自己暂停的就不动）；
    // 后台里报的错当时没人处理，现在由采样补上
    const appSub = AppState.addEventListener("change", (next) => {
      const foreground = next !== "background";
      const wasForeground = foregroundRef.current;
      foregroundRef.current = foreground;
      if (!foreground || wasForeground) return;
      recover.progressAt = Date.now();
      recover.lastTime = null;
      if (canRecover() && !userPausedRef.current) player.play();
      check();
    });

    return () => {
      alive = false;
      sub.remove();
      appSub.remove();
      clearInterval(tick);
      clearTimer();
    };
  }, [player, recover]);

  if (!src) {
    return (
      <View style={[styles.box, styles.center]}>
        <Text style={styles.tip}>{live ? "直播源暂时不可用，请稍后重试" : "主播尚未开播"}</Text>
        <Text style={styles.sub}>开播后这里会自动播放</Text>
      </View>
    );
  }

  return (
    <View style={styles.box}>
      <VideoView
        style={StyleSheet.absoluteFill}
        player={player}
        contentFit="contain"
        nativeControls={controls}
      />
    </View>
  );
}

const styles = StyleSheet.create({
  box: { width: "100%", aspectRatio: 16 / 9, backgroundColor: "#000" },
  center: { alignItems: "center", justifyContent: "center" },
  tip: { color: "#e5e7eb", fontSize: 15 },
  sub: { color: "#6b7280", fontSize: 12, marginTop: 6 },
});
