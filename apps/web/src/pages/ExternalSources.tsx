import { useEffect, useState } from "react";
import { Link } from "react-router-dom";
import { useAuth } from "../context/AuthContext";
import { get, post } from "../lib/api";
import BiliImportPanel from "../components/BiliImportPanel";

interface RoomItem {
  id: string;
  title: string;
}

interface ExternalSource {
  id: string;
  roomId: string;
  sourceUrl: string;
  status: "pulling" | "stopped" | "error";
  createdAt: number;
  playbackUrl: string;
  whepUrl?: string;
}

const STATUS_TEXT: Record<ExternalSource["status"], string> = {
  pulling: "拉流中",
  stopped: "已停止",
  error: "异常",
};

export default function ExternalSources() {
  const { user, isAdmin, hasUserPerm } = useAuth();
  const [rooms, setRooms] = useState<RoomItem[]>([]);
  const [roomId, setRoomId] = useState("");
  const [sourceUrl, setSourceUrl] = useState("");
  const [consent, setConsent] = useState(false);
  const [sources, setSources] = useState<ExternalSource[]>([]);
  const [error, setError] = useState("");
  const [msg, setMsg] = useState("");
  const [submitting, setSubmitting] = useState(false);
  const [resolved, setResolved] = useState<{
    sourceUrl: string;
    platform?: string;
    roomId?: string;
    reachable?: boolean;
    message?: string;
  } | null>(null);
  const [resolving, setResolving] = useState(false);

  useEffect(() => {
    get<RoomItem[]>("/room/list?mine=true")
      .then((list) => {
        setRooms(list);
        if (list.length > 0) setRoomId((cur) => cur || list[0].id);
      })
      .catch((e) => setError((e as Error).message));
  }, []);

  const loadSources = (rid: string) => {
    if (!rid) {
      setSources([]);
      return;
    }
    get<ExternalSource[]>(`/external/sources?roomId=${encodeURIComponent(rid)}`)
      .then(setSources)
      .catch((e) => setError((e as Error).message));
  };

  useEffect(() => {
    loadSources(roomId);
  }, [roomId]);

  const resolve = async () => {
    setError("");
    setMsg("");
    setResolved(null);
    if (!sourceUrl.trim()) {
      setError("请输入源地址");
      return;
    }
    setResolving(true);
    try {
      const r = await post<{
        sourceUrl: string;
        platform?: string;
        roomId?: string;
        reachable?: boolean;
        message?: string;
      }>("/external/resolve", { sourceUrl: sourceUrl.trim() });
      setResolved(r);
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setResolving(false);
    }
  };

  const submit = async () => {
    setError("");
    setMsg("");
    if (!roomId) {
      setError("请先选择房间");
      return;
    }
    if (!consent) {
      setError("必须勾选「本人自愿上传自己的直播源」");
      return;
    }
    setSubmitting(true);
    try {
      await post("/external/sources", { roomId, sourceUrl: sourceUrl.trim(), consent: true });
      setMsg("已开始拉流");
      setSourceUrl("");
      setConsent(false);
      loadSources(roomId);
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setSubmitting(false);
    }
  };

  const stop = async (id: string) => {
    setError("");
    try {
      await post("/external/sources/stop", { id });
      loadSources(roomId);
    } catch (e) {
      setError((e as Error).message);
    }
  };

  const copyText = (text: string) => {
    navigator.clipboard?.writeText(text).catch(() => undefined);
    setMsg("已复制播放地址");
  };

  // ---- 一键遍历B站直播（共享组件 BiliImportPanel，admin 内容源管理页同用） ----

  // 权限收口：仅管理员或持有 external_source 权限者可进入；其他人显示 403 卡片
  if (user && !isAdmin && !hasUserPerm("external_source")) {
    return (
      <div className="container" style={{ padding: "24px 16px" }}>
        <h2 style={{ marginBottom: 16 }}>免费直播</h2>
        <div className="status-page">
          <span className="status-icon">🚫</span>
          <h2>暂无添加免费直播源权限</h2>
          <p className="muted">该功能需管理员授权，如有需要请联系管理员开通</p>
          <Link className="btn btn-primary" to="/">
            返回首页
          </Link>
        </div>
      </div>
    );
  }

  return (
    <div className="container" style={{ padding: "24px 16px" }}>
      <h2 style={{ marginBottom: 16 }}>免费直播</h2>
      <p className="small" style={{ color: "var(--text-2)", marginBottom: 20 }}>
        把其他平台正在直播的视频源地址填到下面，平台会自动拉流转推到你自己的房间。
        <br />
        <b style={{ color: "var(--accent)" }}>B站</b>：可直接填直播间房间号（如 5050）或
        live.bilibili.com/5050 链接，平台自动解析成可播流。
      </p>

      {/* 一键遍历B站直播（共享组件；完成后刷新源列表） */}
      <div style={{ marginBottom: 20 }}>
        <BiliImportPanel platform="bili" label="哔哩哔哩" emoji="📺" onChanged={() => loadSources(roomId)} />
      </div>

      {error && <div className="card" style={{ color: "var(--danger, #e5484d)" }}>{error}</div>}
      {msg && <div className="card">{msg}</div>}

      <div className="card" style={{ marginBottom: 20 }}>
        <div style={{ display: "grid", gap: 12 }}>
          <label>
            <div className="small" style={{ marginBottom: 6 }}>我的房间</div>
            {rooms.length === 0 ? (
              <div className="small">你还没有房间，请先到「我的房间」创建。</div>
            ) : (
              <select
                className="input"
                value={roomId}
                onChange={(e) => setRoomId(e.target.value)}
              >
                {rooms.map((r) => (
                  <option key={r.id} value={r.id}>
                    {r.title}（{r.id}）
                  </option>
                ))}
              </select>
            )}
          </label>
          <label>
            <div className="small" style={{ marginBottom: 6 }}>源地址（http/https 或 rtmp 拉流地址）</div>
            <input
              className="input"
              placeholder="例如 B站房间号 5050、https://.../live.m3u8 或 rtmp://..."
              value={sourceUrl}
              onChange={(e) => setSourceUrl(e.target.value)}
            />
          </label>
          <div className="flex" style={{ gap: 8 }}>
            <button className="btn btn-sm" onClick={resolve} disabled={resolving || !sourceUrl.trim()}>
              {resolving ? "解析中…" : "解析预览"}
            </button>
            <button
              className="btn btn-sm btn-primary"
              onClick={submit}
              disabled={submitting || !consent || !roomId || !sourceUrl.trim()}
            >
              {submitting ? "提交中…" : "开始拉流"}
            </button>
          </div>
          {resolved && (
            <div
              className="small"
              style={{
                padding: "8px 10px",
                borderRadius: 8,
                background: resolved.reachable ? "rgba(46,160,67,0.08)" : "rgba(229,72,77,0.08)",
                color: resolved.reachable ? "var(--green, #2ea043)" : "var(--danger, #e5484d)",
                border: `1px solid ${resolved.reachable ? "rgba(46,160,67,0.3)" : "rgba(229,72,77,0.3)"}`,
              }}
            >
              <div>
                {resolved.platform === "bilibili" ? (
                  <>
                    B站房间 <b>{resolved.roomId}</b> 解析成功
                  </>
                ) : (
                  <>普通源地址</>
                )}
                ：{resolved.reachable ? "可达 ✅" : "不可达 ❌"} — {resolved.message}
              </div>
              <div style={{ wordBreak: "break-all", marginTop: 4, opacity: 0.75 }}>
                {resolved.sourceUrl.slice(0, 90)}…
              </div>
            </div>
          )}
          <label className="small" style={{ display: "flex", alignItems: "center", gap: 8 }}>
            <input
              type="checkbox"
              checked={consent}
              onChange={(e) => setConsent(e.target.checked)}
            />
            本人自愿上传自己的直播源
          </label>
        </div>
      </div>

      <h3 style={{ marginBottom: 12 }}>我的源</h3>
      {sources.length === 0 ? (
        <div className="card empty">还没有添加过免费直播源</div>
      ) : (
        <div style={{ display: "grid", gap: 12 }}>
          {sources.map((s) => (
            <div key={s.id} className="card">
              <div style={{ display: "flex", justifyContent: "space-between", gap: 12, flexWrap: "wrap" }}>
                <div style={{ minWidth: 0 }}>
                  <div className="small" style={{ wordBreak: "break-all" }}>
                    源：{s.sourceUrl}
                  </div>
                  <div className="small" style={{ color: "var(--text-2)", marginTop: 4 }}>
                    状态：{STATUS_TEXT[s.status] ?? s.status}
                  </div>
                  <div className="small" style={{ color: "var(--text-2)", wordBreak: "break-all" }}>
                    播放地址：{s.playbackUrl}
                    {s.whepUrl ? ` ｜ WHEP：${s.whepUrl}` : ""}
                  </div>
                </div>
                <div style={{ display: "flex", gap: 8, alignItems: "flex-start" }}>
                  <button className="btn btn-sm" onClick={() => copyText(s.playbackUrl)}>
                    复制播放地址
                  </button>
                  {s.status === "pulling" && (
                    <button className="btn btn-sm btn-danger" onClick={() => stop(s.id)}>
                      停止
                    </button>
                  )}
                </div>
              </div>
            </div>
          ))}
        </div>
      )}
    </div>
  );
}
