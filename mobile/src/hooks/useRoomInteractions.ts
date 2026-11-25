import { useCallback, useEffect, useState } from "react";
import { micApi, pvApi, serverNow, type MicInfo, type PvBusy, type PvCallView } from "../api/client";

/** 秒 → m:ss */
export function mmss(sec: number): string {
  const s = Math.max(0, Math.floor(sec));
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, "0")}`;
}

/** 距离某个时间点还剩多少秒（不小于 0）；默认按服务器时间算，手机时钟不准也不受影响 */
export function secondsUntil(expiresAt?: number, now = serverNow()): number {
  if (!expiresAt) return 0;
  return Math.max(0, Math.ceil((expiresAt - now) / 1000));
}

/** 需要倒计时的期间每秒刷新一次「服务器时间」（不需要时不计时） */
export function useTicker(active: boolean): number {
  const [now, setNow] = useState(serverNow);
  useEffect(() => {
    if (!active) return;
    setNow(serverNow());
    const t = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(t);
  }, [active]);
  return now;
}

/* ---------------- 私密通话（房间内的视图 + 操作） ---------------- */

type PvOwnerActiveCall = NonNullable<PvCallView["ownerView"]>["active"];

/** 发起通话前可以选的设备开关 */
export interface CallDeviceOptions {
  mic: boolean;
  camera: boolean;
}

export interface PvCallState {
  view: PvCallView | null;
  /** 主播是否正在私密通话中（全房间公开；进房时房间接口给初值，之后靠 pv.busy 房间事件 / 轮询更新） */
  hostBusy: PvBusy | null;
  /** 请求进行中 */
  acting: boolean;
  error: string;
  /** 发起前选好的设备开关（通话页建连时用） */
  devices: CallDeviceOptions;
  setDevices: (patch: Partial<CallDeviceOptions>) => void;
  /** 我正在通话中：发起者看 myCall，主播看 ownerView.active */
  myActive: PvCallView["myCall"];
  ownerActive: PvOwnerActiveCall;
  inCall: boolean;
  /** 主播的待审批列表 */
  pending: { id: string; userName: string; minutes?: number }[];
  /** 我（发起者）有待审批的申请 */
  myPending: PvCallView["myCall"];
  /** 房间事件（pv.updated）到达时调一下，立即拿到最新状态 */
  refresh: () => void;
  /** 房间事件 pv.busy：主播进入 / 结束通话 */
  onBusyEvent: (msg: PvBusy & { roomId?: string }) => void;
  apply: (packageIndex: number) => void;
  /** 挂断 / 取消（双方都可；pending 取消全额退款） */
  end: (callId: string) => void;
  approve: (callId: string, ok: boolean) => void;
  clearError: () => void;
}

/**
 * 直播间里的私密通话：进房拉一次 + 每 5 秒轮询 + 事件到达时 refresh()。
 * 服务端按身份裁剪——发起者拿到自己这路的推流地址，主播拿到审批队列和对方的画面地址，
 * 其他观众只有「能不能发起」。流地址只在接通后才下发。
 */
export function usePvCall(
  roomId: string,
  enabled: boolean,
  initialBusy?: PvBusy | null,
): PvCallState {
  const [view, setView] = useState<PvCallView | null>(null);
  const [hostBusy, setHostBusy] = useState<PvBusy | null>(initialBusy ?? null);
  const [acting, setActing] = useState(false);
  const [error, setError] = useState("");
  const [devices, setDevicesState] = useState<CallDeviceOptions>({ mic: true, camera: true });

  // 进房 / 换房间：以房间接口给的初值为准
  const initialInCall = initialBusy?.inCall;
  const initialExpires = initialBusy?.expiresAt;
  useEffect(() => {
    setHostBusy(initialInCall ? { inCall: true, expiresAt: initialExpires } : null);
  }, [roomId, initialInCall, initialExpires]);

  const refresh = useCallback(() => {
    if (!roomId) return;
    pvApi
      .list(roomId)
      .then((r) => {
        setView(r);
        if (r.busy?.inCall) setHostBusy(r.busy);
      })
      .catch(() => undefined);
  }, [roomId]);

  useEffect(() => {
    setView(null);
    if (!enabled) return;
    let cancelled = false;
    const pull = () => {
      pvApi
        .list(roomId)
        .then((r) => {
          if (cancelled) return;
          setView(r);
          if (r.busy?.inCall) setHostBusy(r.busy);
        })
        .catch(() => undefined);
    };
    pull();
    const t = setInterval(pull, 5000);
    return () => {
      cancelled = true;
      clearInterval(t);
    };
  }, [enabled, roomId]);

  const onBusyEvent = useCallback(
    (msg: PvBusy & { roomId?: string }) => {
      if (msg?.roomId && msg.roomId !== roomId) return;
      setHostBusy(msg && msg.inCall ? { inCall: true, expiresAt: msg.expiresAt, minutes: msg.minutes, startedAt: msg.startedAt } : null);
    },
    [roomId],
  );

  const run = useCallback(
    async (fn: () => Promise<unknown>) => {
      setActing(true);
      setError("");
      try {
        await fn();
      } catch (e) {
        setError((e as Error).message);
      } finally {
        setActing(false);
      }
      refresh();
    },
    [refresh],
  );

  const apply = useCallback(
    (packageIndex: number) => {
      // 收费走服务端（选档一次性扣费，资金托管）；显示名由服务端取库里的值
      void run(() => pvApi.apply(roomId, packageIndex));
    },
    [roomId, run],
  );
  const end = useCallback(
    (callId: string) => {
      void run(() => pvApi.end(callId));
    },
    [run],
  );
  const approve = useCallback(
    (callId: string, ok: boolean) => {
      void run(() => pvApi[ok ? "approve" : "reject"](callId));
    },
    [run],
  );

  const myActive = view?.myCall?.status === "active" ? view.myCall : null;
  const ownerActive = view?.isOwner ? (view.ownerView?.active ?? null) : null;

  return {
    view,
    hostBusy,
    acting,
    error,
    devices,
    setDevices: (patch) => setDevicesState((d) => ({ ...d, ...patch })),
    myActive,
    ownerActive,
    inCall: !!(myActive || ownerActive),
    pending: view?.isOwner ? (view.ownerView?.pending ?? []) : [],
    myPending: view?.myCall?.status === "pending" ? view.myCall : null,
    refresh,
    onBusyEvent,
    apply,
    end,
    approve,
    clearError: () => setError(""),
  };
}

/* ---------------- 连麦 ---------------- */

export interface MicState {
  info: MicInfo | null;
  busy: boolean;
  error: string;
  /** 麦位信息刷新（mic.updated 事件 / 自己操作后） */
  refresh: () => void;
  apply: () => void;
  /** 下麦 / 取消申请（待审批时取消自动退款） */
  end: (applicationId: string) => void;
  approve: (applicationId: string, ok: boolean) => void;
}

/** 房间麦位：谁在麦上、排队名单（仅房主）、我的申请 */
export function useMic(roomId: string, enabled: boolean): MicState {
  const [info, setInfo] = useState<MicInfo | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");

  const refresh = useCallback(() => {
    if (!roomId) return;
    micApi
      .list(roomId)
      .then(setInfo)
      .catch(() => undefined);
  }, [roomId]);

  useEffect(() => {
    setInfo(null);
    if (!enabled) return;
    refresh();
  }, [enabled, refresh]);

  const run = useCallback(
    async (fn: () => Promise<unknown>) => {
      setBusy(true);
      setError("");
      try {
        await fn();
      } catch (e) {
        setError((e as Error).message);
      } finally {
        setBusy(false);
      }
      refresh();
    },
    [refresh],
  );

  return {
    info,
    busy,
    error,
    refresh,
    apply: () => void run(() => micApi.apply(roomId)),
    end: (applicationId) => void run(() => micApi.end(applicationId)),
    approve: (applicationId, ok) => void run(() => micApi[ok ? "approve" : "reject"](applicationId)),
  };
}
