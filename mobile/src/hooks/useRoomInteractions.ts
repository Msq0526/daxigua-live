import { useCallback, useEffect, useState } from "react";
import { micApi, pvApi, type MicInfo, type PvCallView } from "../api/client";

/* ---------------- 私密通话（房间内的视图 + 操作） ---------------- */

export interface PvCallState {
  view: PvCallView | null;
  busy: boolean;
  error: string;
  pickerOpen: boolean;
  setPickerOpen: (open: boolean) => void;
  /** 房间事件（pv.updated）到达时调一下，立即拿到最新状态 */
  refresh: () => void;
  apply: (packageIndex: number) => void;
  /** 挂断 / 取消（双方都可；pending 取消全额退款） */
  end: (callId: string) => void;
  approve: (callId: string, ok: boolean) => void;
}

/**
 * 房间里的私密通话：进房拉一次 + 每 5 秒轮询 + 事件到达时 refresh()。
 * 服务端按身份裁剪——发起者拿到自己这路的推流地址，主播拿到审批队列和对方的画面地址，
 * 其他观众只有「能不能发起」。流地址只在接通后才下发。
 */
export function usePvCall(roomId: string, enabled: boolean): PvCallState {
  const [view, setView] = useState<PvCallView | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [pickerOpen, setPickerOpen] = useState(false);

  const refresh = useCallback(() => {
    if (!roomId) return;
    pvApi
      .list(roomId)
      .then(setView)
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
          if (!cancelled) setView(r);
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

  const run = useCallback(async (fn: () => Promise<unknown>) => {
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
  }, [refresh]);

  const apply = useCallback(
    (packageIndex: number) => {
      // 收费走服务端（选档一次性扣费，资金托管）；显示名由服务端取库里的值
      void run(async () => {
        await pvApi.apply(roomId, packageIndex);
        setPickerOpen(false);
      });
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

  return { view, busy, error, pickerOpen, setPickerOpen, refresh, apply, end, approve };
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
