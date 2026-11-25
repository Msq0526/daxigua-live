import { useCallback, useEffect, useState } from "react";
import { get, post } from "./api";
import { getSocket } from "./socket";
import type { PvBusy, PvOwnerActiveCall, PvView } from "./pv-types";

/** 发起通话前可以选的设备开关 */
export interface CallDeviceOptions {
  mic: boolean;
  camera: boolean;
}

export type PvAction = "apply" | "approve" | "reject" | "end";

/**
 * 直播间里的私密通话状态。
 * - busy：主播是否在通话中，对全房间公开（进房时房间接口给初值，之后靠 pv.busy 房间事件更新；游客也能看到）
 * - view：只有登录用户才有（/pv/list 需要登录）；通话双方 5 秒轮询 + pv.updated 事件即时刷新
 */
export function usePrivateCall(
  roomId: string,
  user: { id: string } | null,
  initialBusy: PvBusy | null | undefined,
) {
  const [view, setView] = useState<PvView | null>(null);
  const [busy, setBusy] = useState<PvBusy | null>(initialBusy ?? null);
  const [err, setErr] = useState("");
  const [acting, setActing] = useState(false);
  const loggedId = user?.id ?? null;

  const refresh = useCallback(async () => {
    if (!loggedId || !roomId) return;
    try {
      const r = await get<PvView>(`/pv/list?roomId=${encodeURIComponent(roomId)}`);
      setView(r);
      if (r.busy?.inCall) setBusy(r.busy);
    } catch {
      /* 未登录 / 网络抖动：下一轮再拉 */
    }
  }, [roomId, loggedId]);

  useEffect(() => {
    setView(null);
    if (!loggedId) return;
    void refresh();
    const t = setInterval(() => void refresh(), 5000);
    return () => clearInterval(t);
  }, [refresh, loggedId]);

  // 进房 / 换房间：以房间接口给的初值为准
  const initialInCall = initialBusy?.inCall;
  const initialExpires = initialBusy?.expiresAt;
  useEffect(() => {
    setBusy(initialInCall ? { inCall: true, expiresAt: initialExpires } : null);
  }, [roomId, initialInCall, initialExpires]);

  useEffect(() => {
    const socket = getSocket();
    const onUpdated = (m: { roomId?: string }) => {
      if (!m?.roomId || m.roomId === roomId) void refresh();
    };
    const onBusy = (m: (PvBusy & { roomId?: string }) | null) => {
      if (m?.roomId && m.roomId !== roomId) return;
      setBusy(m && m.inCall ? { inCall: true, expiresAt: m.expiresAt, minutes: m.minutes, startedAt: m.startedAt } : null);
    };
    socket.on("pv.updated", onUpdated);
    socket.on("pv.busy", onBusy);
    return () => {
      socket.off("pv.updated", onUpdated);
      socket.off("pv.busy", onBusy);
    };
  }, [roomId, refresh]);

  const act = useCallback(
    async (path: PvAction, body: Record<string, unknown>): Promise<boolean> => {
      setActing(true);
      setErr("");
      try {
        await post(`/pv/${path}`, body);
        await refresh();
        return true;
      } catch (e) {
        setErr(e instanceof Error ? e.message : "操作失败");
        return false;
      } finally {
        setActing(false);
      }
    },
    [refresh],
  );

  /** 我正在通话中：发起者看 myCall，主播看 ownerView.active */
  const myActive = view?.myCall?.status === "active" ? view.myCall : null;
  const ownerActive: PvOwnerActiveCall | null = view?.isOwner ? (view.ownerView?.active ?? null) : null;
  const inCall = !!(myActive || ownerActive);
  /** 主播的待审批列表 */
  const pending = view?.isOwner ? (view.ownerView?.pending ?? []) : [];
  /** 我（发起者）有待审批的申请 */
  const myPending = view?.myCall?.status === "pending" ? view.myCall : null;

  return { view, busy, err, acting, inCall, myActive, ownerActive, pending, myPending, refresh, act, clearErr: () => setErr("") };
}
