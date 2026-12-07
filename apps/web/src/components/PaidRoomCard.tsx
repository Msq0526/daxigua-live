import { useCallback, useEffect, useState } from "react";
import { useParams } from "react-router-dom";
import { get, post } from "../lib/api";

interface PaidToggleResult {
  isPaid: boolean;
  pricePerMinCoins: number;
}

const DEFAULT_PRICE = 10;

/**
 * 💰 付费直播卡片（房间级，仅房主/admin 可操作）。
 *
 * 挂载方式：传入 roomId 直接渲染 <PaidRoomCard roomId="..." />；
 * 不传 roomId 时自动发现：优先取当前路由的 /room/:roomId 参数，
 * 否则回退到本人房间列表（GET /room/list?mine=true）的第一个房间。
 *
 * 打开时通过 GET /api/room/get 回读 isPaid/pricePerMinCoins（字段未就绪时容错为默认值）；
 * 保存调 POST /api/room/:roomId/paid-toggle，成功后回读比对，失败/权限不足时给出明确提示。
 *
 * compact：嵌在别的表单 / 弹窗里用（「我的 → 房间设置」弹窗），不带卡片外框。
 */
export default function PaidRoomCard({ roomId, compact = false }: { roomId?: string; compact?: boolean }) {
  const route = useParams();
  const routeRoomId = typeof route.roomId === "string" ? route.roomId : "";

  const [effectiveRoomId, setEffectiveRoomId] = useState(roomId ?? "");
  const [enabled, setEnabled] = useState(false);
  const [price, setPrice] = useState(String(DEFAULT_PRICE));
  const [msg, setMsg] = useState<{ text: string; ok: boolean } | null>(null);
  const [saving, setSaving] = useState(false);
  const [loaded, setLoaded] = useState(false);

  /** 从 GET /room/get 回读当前付费状态（新字段未就绪时静默保持默认） */
  const loadStatus = useCallback(async (id: string) => {
    try {
      const r = await get<{ isPaid?: boolean; pricePerMinCoins?: number }>(
        `/room/get?roomId=${id}`,
      );
      if (typeof r.isPaid === "boolean") setEnabled(r.isPaid);
      if (Number.isFinite(r.pricePerMinCoins) && (r.pricePerMinCoins ?? 0) > 0) {
        setPrice(String(r.pricePerMinCoins));
      }
    } catch {
      // 房间不存在 / 接口暂无该字段：容错跳过
    } finally {
      setLoaded(true);
    }
  }, []);

  // roomId 解析优先级：props > 路由参数 > 本人房间列表第一个
  useEffect(() => {
    if (roomId) {
      setEffectiveRoomId(roomId);
      return;
    }
    if (routeRoomId) {
      setEffectiveRoomId(routeRoomId);
      return;
    }
    let cancelled = false;
    get<{ id: string }[]>("/room/list?mine=true")
      .then((rooms) => {
        if (!cancelled && rooms.length > 0) setEffectiveRoomId(rooms[0].id);
      })
      .catch(() => undefined);
    return () => {
      cancelled = true;
    };
  }, [roomId, routeRoomId]);

  useEffect(() => {
    if (effectiveRoomId) void loadStatus(effectiveRoomId);
  }, [effectiveRoomId, loadStatus]);

  const save = async () => {
    if (!effectiveRoomId) {
      setMsg({ text: "未找到房间：请先在「我的房间」创建房间", ok: false });
      return;
    }
    const n = Number(price);
    if (!Number.isInteger(n) || n < 1 || n > 1000) {
      setMsg({ text: "每分钟价格需为 1~1000 的整数（币/分钟）", ok: false });
      return;
    }
    setSaving(true);
    setMsg(null);
    try {
      const r = await post<PaidToggleResult>(
        `/room/${encodeURIComponent(effectiveRoomId)}/paid-toggle`,
        { enabled, pricePerMinCoins: n },
      );
      // 保存后回读，确认服务端确实落库
      await loadStatus(effectiveRoomId);
      const readBack = await get<{ isPaid?: boolean; pricePerMinCoins?: number }>(
        `/room/get?roomId=${effectiveRoomId}`,
      ).catch(() => null);
      const same =
        readBack === null ||
        (readBack.isPaid === undefined && readBack.pricePerMinCoins === undefined) ||
        (readBack.isPaid === r.isPaid &&
          (readBack.pricePerMinCoins === undefined || readBack.pricePerMinCoins === r.pricePerMinCoins));
      setMsg({
        text: same
          ? `已保存：付费直播${r.isPaid ? "已开启" : "已关闭"}，价格 ${r.pricePerMinCoins} 币/分钟`
          : "已提交，但回读值与提交值不一致，请刷新页面确认",
        ok: same,
      });
    } catch (e) {
      setMsg({ text: (e as Error).message || "保存失败", ok: false });
    } finally {
      setSaving(false);
    }
  };

  const body = (
    <>
      <h3 style={compact ? { fontSize: 15, margin: "0 0 6px" } : undefined}>💰 付费直播</h3>
      <p className="muted small" style={{ margin: "0 0 12px" }}>
        开启后观众进入你的直播间将按分钟扣费，收益计入你的账户。
        {!compact && <>房间：{effectiveRoomId || "（未绑定）"}</>}
      </p>
      {msg && (
        <div className={`alert ${msg.ok ? "alert-success" : "alert-error"}`}>{msg.text}</div>
      )}
      <div className="grid grid-2">
        <div className="field">
          <label>是否开启付费直播</label>
          <select
            className="select"
            value={enabled ? "true" : "false"}
            onChange={(e) => setEnabled(e.target.value === "true")}
          >
            <option value="false">关闭（观众免费观看）</option>
            <option value="true">开启（观众按分钟扣费，你收钱）</option>
          </select>
        </div>
        <div className="field">
          <label>每分钟价格（币/分钟，1~1000）</label>
          <input
            className="input"
            type="number"
            min={1}
            max={1000}
            inputMode="numeric"
            value={price}
            disabled={!enabled}
            onChange={(e) => setPrice(e.target.value)}
            placeholder={String(DEFAULT_PRICE)}
          />
        </div>
      </div>
      <button className="btn btn-primary" onClick={save} disabled={saving || (!effectiveRoomId && loaded)}>
        {saving ? "保存中…" : "保存付费直播设置"}
      </button>
    </>
  );

  if (compact) {
    return (
      <div style={{ borderTop: "1px solid var(--border)", marginTop: 14, paddingTop: 12 }}>{body}</div>
    );
  }
  return (
    <div className="card" style={{ gridColumn: "1 / -1" }}>
      {body}
    </div>
  );
}
