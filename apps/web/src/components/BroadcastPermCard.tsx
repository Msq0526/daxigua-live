import { useCallback, useEffect, useState } from "react";
import { useAuth } from "../context/AuthContext";
import { post } from "../lib/api";

interface Application {
  id: string;
  status: "pending" | "approved" | "rejected";
  note: string;
  rejectReason: string;
  reviewedAt: number;
  createdAt: number;
}

/**
 * 开播权限申请卡片：无 broadcast 权限的用户在 Home（创建直播间卡片位置）
 * 与 Dashboard 顶部看到，按钮 → POST /broadcast/apply → 展示申请状态。
 */
export default function BroadcastPermCard({ compact = false }: { compact?: boolean }) {
  const { refresh } = useAuth();
  const [app, setApp] = useState<Application | null>(null);
  const [note, setNote] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [msg, setMsg] = useState("");

  const load = useCallback(() => {
    getMy()
      .then((r) => setApp(r))
      .catch(() => undefined);
  }, []);

  useEffect(() => {
    load();
  }, [load]);

  const apply = async () => {
    if (busy) return;
    setBusy(true);
    setError("");
    setMsg("");
    try {
      await post("/broadcast/apply", { note: note.trim() || undefined });
      setMsg("申请已提交，等待管理员审核");
      load();
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  };

  const statusView = () => {
    if (!app) return null;
    if (app.status === "pending") {
      return (
        <p className="muted small" style={{ margin: "8px 0 0" }}>
          ⏳ 审核中，请耐心等待管理员处理
        </p>
      );
    }
    if (app.status === "approved") {
      return (
        <p className="small" style={{ margin: "8px 0 0", color: "var(--ok, #30a46c)" }}>
          ✅ 已通过，现在可以创建直播间开播了（若未生效请刷新页面）
        </p>
      );
    }
    return (
      <p className="small" style={{ margin: "8px 0 0", color: "var(--danger, #e5484d)" }}>
        ❌ 已拒绝{app.rejectReason ? `：${app.rejectReason}` : ""}
        <button className="btn btn-sm" style={{ marginLeft: 10 }} onClick={apply} disabled={busy}>
          重新申请
        </button>
      </p>
    );
  };

  return (
    <div className="card">
      <h2 style={compact ? { fontSize: 18 } : undefined}>🎬 开播权限申请</h2>
      <p className="muted small" style={{ margin: "6px 0 12px" }}>
        开播需管理员授权。提交申请后，管理员审核通过即可创建直播间并推流开播。
      </p>
      {!app || app.status === "rejected" ? (
        <div style={{ display: "grid", gap: 10 }}>
          <div className="field" style={{ marginBottom: 0 }}>
            <label>留言（可选，给管理员说明开播用途）</label>
            <input
              className="input"
              maxLength={255}
              placeholder="例如：想开播娱乐内容…"
              value={note}
              onChange={(e) => setNote(e.target.value)}
            />
          </div>
          <button className="btn btn-primary" disabled={busy} onClick={apply}>
            {busy ? "提交中…" : "向管理员申请开播权限"}
          </button>
        </div>
      ) : (
        <p className="muted small" style={{ margin: 0 }}>
          你已提交过申请（{new Date(app.createdAt).toLocaleString()}）
        </p>
      )}
      {error && <div className="alert alert-error" style={{ marginTop: 10 }}>{error}</div>}
      {msg && <div className="alert alert-success" style={{ marginTop: 10 }}>{msg}</div>}
      {statusView()}
      {app?.status === "approved" && (
        <button className="btn btn-sm" style={{ marginTop: 10 }} onClick={() => void refresh()}>
          刷新权限
        </button>
      )}
    </div>
  );
}

async function getMy(): Promise<Application | null> {
  const { get } = await import("../lib/api");
  return get<Application | null>("/broadcast/my");
}
