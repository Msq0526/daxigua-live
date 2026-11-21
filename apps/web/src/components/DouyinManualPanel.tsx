import { useEffect, useRef, useState } from "react";
import { get, post } from "../lib/api";

/**
 * 抖音直播接入面板（降级方案）：
 * 抖音无公开直播间列表接口（列表 API 全部要求登录态 + 风控签名，curl 实测 444/url doesn't match），
 * 无法像虎牙/斗鱼/B站那样一键遍历；改为「批量粘贴直播间直链」：
 *   - 每行一个 https://live.douyin.com/{房间号}
 *   - 前端逐行解析去重 → 服务端逐个 POST /external/{platform}/batch-add 排队解析建房
 *   - 进度条轮询 /external/douyin/auto-import/status?taskId=（复用遍历任务的进度协议）
 */

interface DouyinScanStatus {
  taskId: string;
  platform?: string;
  state: "running" | "done" | "error";
  scanned: number;
  added: number;
  skipped: number;
  failed: number;
  total?: number;
  current?: string;
  error?: string;
}

const DOUYIN_URL_RE = /^https?:\/\/(?:live\.)?douyin\.com\/(\d+)\s*$/i;

export default function DouyinManualPanel({ onChanged }: { onChanged?: () => void }) {
  const [text, setText] = useState("");
  const [running, setRunning] = useState(false);
  const [taskId, setTaskId] = useState<string | null>(null);
  const [status, setStatus] = useState<DouyinScanStatus | null>(null);
  const [error, setError] = useState("");
  const timer = useRef<number | null>(null);
  const mounted = useRef(true);

  useEffect(() => {
    mounted.current = true;
    void loadLast();
    return () => {
      mounted.current = false;
      if (timer.current !== null) window.clearInterval(timer.current);
    };
  }, []);

  const loadLast = async () => {
    try {
      const r = await get<{ last: DouyinScanStatus | null }>(`/external/douyin/auto-import/last`);
      if (!mounted.current) return;
      if (r.last && r.last.taskId) {
        setTaskId(r.last.taskId);
        setStatus(r.last);
        if (r.last.state === "running") {
          setRunning(true);
          startPolling(r.last.taskId);
        }
      }
    } catch {
      /* 首次使用无记录时静默 */
    }
  };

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
        const st = await get<DouyinScanStatus>(`/external/douyin/auto-import/status?taskId=${encodeURIComponent(id)}`);
        if (!mounted.current) return;
        setStatus(st);
        if (st.state === "done" || st.state === "error") {
          stopPolling();
          setRunning(false);
          if (st.state === "error" && st.error) setError(st.error);
          onChanged?.();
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

  /** 粘贴文本 → 去重后的直链列表 */
  const parseBatch = (): string[] => {
    const seen = new Set<string>();
    const urls: string[] = [];
    for (const line of text.split(/\r?\n/)) {
      const m = DOUYIN_URL_RE.exec(line.trim());
      if (!m) continue;
      const rid = m[1];
      if (seen.has(rid)) continue;
      seen.add(rid);
      urls.push(`https://live.douyin.com/${rid}`);
    }
    return urls;
  };

  const start = async () => {
    setError("");
    setStatus(null);
    const urls = parseBatch();
    if (urls.length === 0) {
      setError("未识别到有效的抖音直播间直链（每行一个 https://live.douyin.com/{房间号}）");
      return;
    }
    setRunning(true);
    try {
      const r = await post<{ taskId: string }>("/external/douyin/auto-import/batch-add", { urls });
      setTaskId(r.taskId);
      startPolling(r.taskId);
    } catch (e) {
      setRunning(false);
      setError((e as Error).message);
    }
  };

  const total = status?.total ?? 0;
  const pct = total > 0 ? Math.min(100, Math.round(((status?.scanned ?? 0) / total) * 100)) : 0;

  return (
    <div className="card">
      <div style={{ display: "grid", gap: 12 }}>
        <h3 style={{ margin: 0 }}>🎵 抖音直播接入（批量直链）</h3>
        <div className="small" style={{ color: "var(--danger, #e5484d)" }}>
          抖音无公开列表接口（风控限制），不支持一键遍历；请从抖音 App/网页复制直播间链接，
          每行一个粘贴到下面（格式 https://live.douyin.com/{`{房间号}`}),逐个解析建房。
        </div>
        <textarea
          style={{ width: "100%", minHeight: 120, fontFamily: "monospace", fontSize: 13 }}
          placeholder={"https://live.douyin.com/123456789\nhttps://live.douyin.com/987654321"}
          value={text}
          onChange={(e) => setText(e.target.value)}
          disabled={running}
        />
        <div className="flex" style={{ gap: 10, alignItems: "center", flexWrap: "wrap" }}>
          <button className="btn btn-sm btn-primary" onClick={start} disabled={running}>
            {running ? "接入中…" : `解析并接入（${parseBatch().length} 个有效直链）`}
          </button>
          {text && !running && (
            <button className="btn btn-sm" onClick={() => setText("")}>
              清空
            </button>
          )}
        </div>
        {error && <div style={{ color: "var(--danger, #e5484d)" }}>{error}</div>}
        {(running || status) && (
          <div className="small" style={{ display: "grid", gap: 6 }}>
            {status && (
              <>
                <div>
                  {status.state === "running" ? "任务进行中：" : "上次任务："}
                  已处理 <b>{status.scanned}</b> 个，新增 <b>{status.added}</b> 个，跳过{" "}
                  <b>{status.skipped}</b>（已存在/未开播），失败 <b>{status.failed}</b> 个
                  {total ? ` / 总计 ${total}` : ""}
                  {status.current ? ` ｜ 当前处理中：${status.current}` : ""}
                  {status.state === "done" ? " ✅ 完成" : ""}
                  {status.state === "error" ? " ❌ 出错" : ""}
                </div>
                <div style={{ background: "var(--bg-2, #eee)", borderRadius: 4, height: 6, overflow: "hidden" }}>
                  <div
                    style={{
                      width: `${pct}%`,
                      height: "100%",
                      background: "var(--accent)",
                      transition: "width .4s",
                    }}
                  />
                </div>
              </>
            )}
            {running && <div style={{ color: "var(--accent)" }}>正在逐个解析接入…</div>}
            {taskId && <div style={{ opacity: 0.6 }}>任务ID：{taskId}</div>}
          </div>
        )}
      </div>
    </div>
  );
}
