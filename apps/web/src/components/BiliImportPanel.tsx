import { useEffect, useRef, useState } from "react";
import { get, post } from "../lib/api";

/**
 * 一键遍历直播面板（多平台共享组件）：
 *   - 管理后台「内容源管理 → 虎牙🦌/斗鱼🐟/哔哩哔哩📺」tab 使用
 *   - 前台「免费直播」页使用（默认 bili，行为与旧版一致）
 * 点击后服务端后台任务自动：扫平台直播列表 → 确认在线 → 解析建源 → 建 redirect 房
 * → 建平台标签 → 自动推流；幂等跳过已接入；前端 2s 轮询进度。
 *
 * 抖音（douyin）不走本组件：无公开列表接口（风控），管理后台用 DouyinManualPanel 批量直链降级。
 */

export type ImportPlatformKey = "huya" | "douyu" | "douyin" | "bili";

interface BiliScanStatus {
  taskId: string;
  platform?: ImportPlatformKey;
  state: "running" | "done" | "error";
  scanned: number;
  added: number;
  skipped: number;
  failed: number;
  total?: number;
  current?: string;
  error?: string;
}

export interface ImportPanelProps {
  /** 平台 key（决定 API 路径与 Redis 快照） */
  platform: ImportPlatformKey;
  /** 平台展示名（虎牙/斗鱼/哔哩哔哩） */
  label: string;
  /** tab emoji */
  emoji?: string;
  /** 自动归入的标签名（提示文案用） */
  tagName?: string;
  onChanged?: () => void;
}

export default function BiliImportPanel({
  platform = "bili",
  label = "哔哩哔哩",
  emoji = "📺",
  tagName,
  onChanged,
}: ImportPanelProps) {
  const tag = tagName ?? label;
  const [running, setRunning] = useState(false);
  const [taskId, setTaskId] = useState<string | null>(null);
  const [status, setStatus] = useState<BiliScanStatus | null>(null);
  const [stats, setStats] = useState<{ total: number; pulling: number; error: number } | null>(null);
  const [error, setError] = useState("");
  const timer = useRef<number | null>(null);
  const mounted = useRef(true);

  const loadLast = async () => {
    try {
      const r = await get<{
        last: BiliScanStatus | null;
        stats: { total: number; pulling: number; error: number } | null;
      }>(`/external/${platform}/auto-import/last`);
      if (!mounted.current) return;
      setStats(r.stats);
      if (r.last && r.last.taskId) {
        setTaskId(r.last.taskId);
        setStatus(r.last);
        if (r.last.state === "running") {
          setRunning(true);
          startPolling(r.last.taskId);
        }
      }
    } catch {
      /* 首次使用无记录/无权限时静默 */
    }
  };

  useEffect(() => {
    mounted.current = true;
    void loadLast();
    return () => {
      mounted.current = false;
      if (timer.current !== null) window.clearInterval(timer.current);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [platform]);

  const stopPolling = () => {
    if (timer.current !== null) {
      window.clearInterval(timer.current);
      timer.current = null;
    }
  };

  const startPolling = (id: string) => {
    stopPolling();
    const poll = async () => {
      try {
        const st = await get<BiliScanStatus>(`/external/${platform}/auto-import/status?taskId=${encodeURIComponent(id)}`);
        if (!mounted.current) return;
        setStatus(st);
        if (st.state === "done" || st.state === "error") {
          stopPolling();
          setRunning(false);
          if (st.state === "error" && st.error) setError(st.error);
          onChanged?.();
          void refreshStats();
        }
      } catch (e) {
        if (!mounted.current) return;
        stopPolling();
        setRunning(false);
        setError((e as Error).message);
      }
    };
    poll();
    timer.current = window.setInterval(poll, 2000);
  };

  const start = async () => {
    setError("");
    setRunning(true);
    setStatus(null);
    try {
      const r = await post<{ taskId: string }>(`/external/${platform}/auto-import`, {});
      setTaskId(r.taskId);
      startPolling(r.taskId);
    } catch (e) {
      setRunning(false);
      setError((e as Error).message);
    }
  };

  const refreshStats = async () => {
    try {
      const r = await get<{ stats: { total: number; pulling: number; error: number } | null }>(
        `/external/${platform}/auto-import/last`,
      );
      if (mounted.current && r.stats) setStats(r.stats);
    } catch {
      /* 静默 */
    }
  };

  return (
    <div className="card">
      <div style={{ display: "grid", gap: 12 }}>
        <div className="flex" style={{ alignItems: "center", gap: 12, flexWrap: "wrap" }}>
          <h3 style={{ margin: 0 }}>{emoji} 一键遍历{label}直播</h3>
          <button className="btn btn-sm btn-primary" onClick={start} disabled={running}>
            {running ? "遍历中…" : `开始遍历${label}`}
          </button>
        </div>
        <div className="small" style={{ color: "var(--text-2)" }}>
          自动扫描 {label}公开直播列表（当前直播中的房间），确认在线后自动建源/建直播间（自动归入「{tag}」标签）并推流；
          已接入的房间自动跳过，可重复点击增量导入。
        </div>
        {error && <div style={{ color: "var(--danger, #e5484d)" }}>{error}</div>}
        {(running || status) && (
          <div className="small" style={{ display: "grid", gap: 4 }}>
            {status && (
              <div>
                {status.state === "running" ? "上次任务进行中：" : "上次任务："}
                已扫描 <b>{status.scanned}</b> 个房间，新增 <b>{status.added}</b> 个，跳过{" "}
                <b>{status.skipped}</b>（已存在/离线），失败 <b>{status.failed}</b> 个
                {status.total ? ` / 总计 ${status.total}` : ""}
                {status.current ? ` ｜ 当前处理中：${status.current}` : ""}
                {status.state === "done" ? " ✅ 完成" : ""}
                {status.state === "error" ? " ❌ 出错" : ""}
              </div>
            )}
            {running && <div style={{ color: "var(--accent)" }}>正在遍历…</div>}
            {taskId && <div style={{ opacity: 0.6 }}>任务ID：{taskId}</div>}
          </div>
        )}
        {stats && (
          <div className="small" style={{ color: "var(--text-2)" }}>
            已接入（这几个平台合计）：<b>{stats.total}</b> 个直播间（转推中 <b>{stats.pulling}</b> / 离线{" "}
            <b>{Math.max(stats.total - stats.pulling, 0)}</b>
            ）。离线的会在源恢复后自动重新拉起。
          </div>
        )}
      </div>
    </div>
  );
}
