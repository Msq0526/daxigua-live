import { useEffect, useState } from "react";
import { get, post } from "../../lib/api";

interface PvRecordingSide {
  id: string;
  side: string;
  url: string;
  duration: number;
  createdAt: number;
  size: number;
}

interface PvRecordingGroup {
  callId: string;
  roomId: string;
  roomTitle: string;
  userId: string;
  userName: string;
  ownerId: string;
  ownerName: string;
  createdAt: number;
  sides: PvRecordingSide[];
}

function fmtDuration(sec: number): string {
  if (!sec) return "—";
  const m = Math.floor(sec / 60);
  const s = Math.round(sec % 60);
  return m > 0 ? `${m} 分 ${s} 秒` : `${s} 秒`;
}

/**
 * 私密通话录像（自动录制）：仅持有 moderation.private_call 的管理员可见。
 * 每组为一次 1v1 通话，包含发起者与主播两路录像，页面内直接播放或下载。
 */
export default function AdminPvRecordings() {
  const [items, setItems] = useState<PvRecordingGroup[]>([]);
  const [keyword, setKeyword] = useState("");
  const [error, setError] = useState("");
  const [loading, setLoading] = useState(true);

  const load = () => {
    setLoading(true);
    get<PvRecordingGroup[]>("/admin/pv/recordings")
      .then((r) => {
        setItems(Array.isArray(r) ? r : []);
        setError("");
      })
      .catch((e) => setError((e as Error).message))
      .finally(() => setLoading(false));
  };

  useEffect(() => {
    void load();
  }, []);

  const remove = async (recordingId: string) => {
    if (!confirm("确认删除这条通话录像？文件会被物理删除，不可恢复")) return;
    try {
      await post("/admin/pv/recordings/delete", { recordingId });
      setError("");
      load();
    } catch (e) {
      setError((e as Error).message);
    }
  };

  const kw = keyword.trim().toLowerCase();
  const shown = kw
    ? items.filter(
        (g) =>
          g.callId.toLowerCase().includes(kw) ||
          g.roomId.toLowerCase().includes(kw) ||
          g.roomTitle.toLowerCase().includes(kw) ||
          g.userName.toLowerCase().includes(kw) ||
          g.ownerName.toLowerCase().includes(kw),
      )
    : items;

  return (
    <div>
      <div className="flex between" style={{ marginBottom: 14 }}>
        <div>
          <h2 style={{ margin: 0 }}>私密通话录像</h2>
          <p className="muted small" style={{ margin: "4px 0 0" }}>
            通话接通后自动录制双方画面；仅通话双方与有「监看私密通话」权限的管理员可查看。
          </p>
        </div>
        <div className="flex">
          <input
            className="input"
            style={{ width: 200 }}
            placeholder="🔍 搜索通话 / 房间 / 用户…"
            value={keyword}
            onChange={(e) => setKeyword(e.target.value)}
          />
          <button className="btn btn-sm btn-ghost" onClick={() => void load()}>
            ↻ 刷新
          </button>
        </div>
      </div>
      {error && <div className="alert alert-error">{error}</div>}
      {loading && <div className="muted small">加载中…</div>}
      {!loading && shown.length === 0 && (
        <div className="card">
          <div className="empty small" style={{ padding: "28px 0" }}>
            📭 暂无通话录像。私密通话接通后会自动录制，挂断后这里会出现回放。
          </div>
        </div>
      )}
      <div style={{ display: "grid", gap: 14 }}>
        {shown.map((g) => (
          <div className="card" key={g.callId}>
            <div className="flex between" style={{ marginBottom: 8 }}>
              <div style={{ minWidth: 0 }}>
                <div style={{ fontWeight: 600 }}>
                  {g.roomTitle || g.roomId} · {g.userName || g.userId || "发起者"} ↔{" "}
                  {g.ownerName || g.ownerId || "主播"}
                </div>
                <div className="muted small">
                  通话 {g.callId} · {new Date(g.createdAt).toLocaleString("zh-CN", { hour12: false })}
                </div>
              </div>
              <button className="btn btn-sm btn-ghost" onClick={() => void load()}>
                ↻
              </button>
            </div>
            <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(260px, 1fr))", gap: 12 }}>
              {g.sides.map((s) => (
                <div key={s.id}>
                  <div className="flex between" style={{ marginBottom: 4 }}>
                    <span style={{ fontSize: 12, fontWeight: 600 }}>
                      {s.side === "owner" ? "主播画面" : "发起者画面"} · {fmtDuration(s.duration)}
                    </span>
                    <div className="flex">
                      <a className="btn btn-sm" href={`${s.url}${s.url.includes("?") ? "&" : "?"}download=1`}>
                        下载
                      </a>
                      <button className="btn btn-sm btn-danger" onClick={() => void remove(s.id)}>
                        删除
                      </button>
                    </div>
                  </div>
                  <video
                    controls
                    preload="metadata"
                    playsInline
                    src={s.url}
                    style={{ width: "100%", maxHeight: 320, background: "#000", borderRadius: 8 }}
                  />
                </div>
              ))}
            </div>
          </div>
        ))}
      </div>
    </div>
  );
}
