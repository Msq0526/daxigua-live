import { useEffect, useMemo, useState } from "react";
import { compileSensitiveWord, maskSensitive } from "@starlive/shared";
import { useAuth } from "../../context/AuthContext";
import { get, post } from "../../lib/api";
import { auditActionLabel, formatAuditDetail } from "./audit-labels";
import AdminMoments from "./AdminMoments";
import { hasAdminPerm } from "./permission-labels";

interface AuditEntry {
  action: string;
  adminId: string;
  /** 服务端批量补的管理员昵称 / 用户名（老接口没有这两个字段时回退 adminId） */
  adminName?: string;
  adminUsername?: string;
  detail?: unknown;
  ts: number;
}

export default function AdminAudit() {
  const [entries, setEntries] = useState<AuditEntry[]>([]);

  useEffect(() => {
    get<AuditEntry[]>("/admin/audit").then(setEntries).catch(() => undefined);
  }, []);

  return (
    <div>
      <h2>操作日志</h2>
      <table className="table">
        <thead>
          <tr>
            <th>时间</th>
            <th>管理员</th>
            <th>操作</th>
            <th>详情</th>
          </tr>
        </thead>
        <tbody>
          {entries.map((e, i) => {
            const parts = formatAuditDetail(e.detail);
            return (
              <tr key={i}>
                <td>{new Date(e.ts).toLocaleString()}</td>
                <td style={{ maxWidth: 180, overflowWrap: "anywhere" }}>
                  <div>{e.adminName || e.adminUsername || "—"}</div>
                  {e.adminUsername && e.adminUsername !== e.adminName && (
                    <div className="muted small">@{e.adminUsername}</div>
                  )}
                  <div className="muted small" style={{ fontSize: 11 }}>
                    {e.adminId}
                  </div>
                </td>
                <td>
                  {auditActionLabel(e.action)}
                  <br />
                  <span className="muted" style={{ fontSize: 11 }}>{e.action}</span>
                </td>
                <td className="small muted" style={{ maxWidth: 360, wordBreak: "break-all" }}>
                  {parts.length === 0 ? (
                    "—"
                  ) : (
                    <>
                      {parts.slice(0, 4).map((s, j) => (
                        <div key={j}>{s}</div>
                      ))}
                      {parts.length > 4 && (
                        <details>
                          <summary style={{ cursor: "pointer" }}>展开全部 {parts.length} 项</summary>
                          {parts.slice(4).map((s, j) => (
                            <div key={j}>{s}</div>
                          ))}
                        </details>
                      )}
                    </>
                  )}
                </td>
              </tr>
            );
          })}
        </tbody>
      </table>
    </div>
  );
}

/** 「试一试」的默认例句：覆盖关键字、单字、正则三种写法 */
const SAMPLE_DEFAULT = "加我微信 abc12345 一起玩，傻蛋";

/** 正在输入的那条词条能不能用；能用的话（连同已有词条）一起参与预览 */
function previewOf(sample: string, words: string[], pending: string) {
  const trimmed = pending.trim();
  const pendingCheck = trimmed ? compileSensitiveWord(trimmed) : null;
  const all = pendingCheck?.ok ? [...words, pendingCheck.source] : words;
  return {
    error: pendingCheck && !pendingCheck.ok ? pendingCheck.error : "",
    ...maskSensitive(sample.slice(0, 30), all),
  };
}

export function AdminModeration() {
  const { user, isSuperAdmin } = useAuth();
  const canMoments = isSuperAdmin || hasAdminPerm(user?.permissions, "moderation.moments");
  const [words, setWords] = useState<string[]>([]);
  const [reports, setReports] = useState<Array<Record<string, string>>>([]);
  const [newWord, setNewWord] = useState("");
  const [wordError, setWordError] = useState("");
  const [adding, setAdding] = useState(false);
  const [sample, setSample] = useState(SAMPLE_DEFAULT);
  // 试跑只拿 30 个字（弹幕最长就 30 个字）：万一有人写了很慢的正则，也不会把这一页卡死
  const preview = useMemo(() => previewOf(sample, words, newWord), [sample, words, newWord]);

  const load = () => {
    get<string[]>("/admin/sensitive-words").then(setWords).catch(() => undefined);
    get<Array<Record<string, string>>>("/admin/reports").then(setReports).catch(() => undefined);
  };

  useEffect(() => {
    void load();
  }, []);

  const addWord = async () => {
    if (!newWord.trim() || adding) return;
    setAdding(true);
    setWordError("");
    try {
      await post("/admin/sensitive-word-add", { word: newWord.trim() });
      setNewWord("");
      load();
    } catch (e) {
      // 服务端拒绝了（正则写法不对 / 会卡死服务器 / 已有条数到上限），把它给的原因显示出来
      setWordError((e as Error).message || "添加失败");
    } finally {
      setAdding(false);
    }
  };

  const removeWord = async (word: string) => {
    if (!window.confirm(`删除敏感词「${word}」？`)) return;
    await post("/admin/sensitive-word-remove", { word });
    load();
  };

  const processReport = async (reportId: string, action: "resolve" | "dismiss") => {
    await post("/admin/report-process", { reportId, action });
    load();
  };

  return (
    <div>
      <h2>内容治理</h2>
      <div className="grid grid-2">
        <div className="card">
          <h3>敏感词</h3>
          <p className="small muted" style={{ marginTop: 0 }}>
            弹幕里命中的内容会替换成 ***，消息照常发出。两种写法：
            <br />
            <b>关键字</b>：不分大小写，包含就算命中，单个字也可以，例如「傻蛋」。
            <br />
            <b>正则</b>：两头加斜线，例如 <code>{"/微信\s*[0-9]{5,}/i"}</code>（标志支持 i / m / s / u）。
          </p>
          <div className="flex" style={{ marginBottom: 8 }}>
            <input
              className="input"
              value={newWord}
              maxLength={120}
              onChange={(e) => {
                setNewWord(e.target.value);
                setWordError("");
              }}
              onKeyDown={(e) => {
                if (e.key === "Enter") void addWord();
              }}
              placeholder="关键字，或者 /正则/i"
            />
            <button className="btn btn-primary" disabled={adding} onClick={() => void addWord()}>
              {adding ? "添加中…" : "添加"}
            </button>
          </div>
          {(wordError || preview.error) && (
            <div className="alert alert-error" style={{ marginBottom: 8 }}>
              {wordError || preview.error}
            </div>
          )}
          {words.length === 0 ? (
            <p className="muted small" style={{ margin: 0 }}>还没有敏感词</p>
          ) : (
            <>
              <div className="muted small" style={{ marginBottom: 6 }}>
                共 {words.length} 条（点一下删除）：
              </div>
              <div className="flex wrap">
                {words.map((w) => (
                  <span
                    className="badge"
                    key={w}
                    style={{ cursor: "pointer" }}
                    title="点击删除"
                    onClick={() => void removeWord(w)}
                  >
                    {w} ✕
                  </span>
                ))}
              </div>
            </>
          )}
          {/* 试一试：实时看替换效果（和发弹幕时用的是同一套规则） */}
          <div className="small" style={{ marginTop: 14 }}>
            试一试：
            <input
              className="input"
              style={{ marginTop: 4 }}
              value={sample}
              maxLength={60}
              onChange={(e) => setSample(e.target.value)}
              placeholder="输入一句话，看命中后是什么样"
            />
            <div style={{ marginTop: 6 }}>
              替换后：<b>{preview.text}</b>
              <span className="muted" style={{ marginLeft: 8 }}>
                {preview.hits > 0 ? `命中 ${preview.hits} 处` : "没有命中"}
              </span>
            </div>
          </div>
        </div>
        <div className="card">
          <h3>举报处理</h3>
          <table className="table">
            <thead>
              <tr>
                <th>举报人</th>
                <th>被举报人</th>
                <th>房间</th>
                <th>原因</th>
                <th>时间</th>
                <th>状态</th>
                <th>操作</th>
              </tr>
            </thead>
            <tbody>
              {reports.map((r) => (
                <tr key={r.id}>
                  <td className="small" style={{ maxWidth: 150, overflowWrap: "anywhere" }}>
                    <div>{r.reporterName || r.reporterUsername || r.reporterId || "—"}</div>
                    {r.reporterUsername && r.reporterUsername !== r.reporterName && (
                      <div className="muted small">@{r.reporterUsername}</div>
                    )}
                  </td>
                  <td className="small" style={{ maxWidth: 150, overflowWrap: "anywhere" }}>
                    <div>{r.targetName || r.targetUsername || r.targetUserId || "—"}</div>
                    {r.targetUsername && r.targetUsername !== r.targetName && (
                      <div className="muted small">@{r.targetUsername}</div>
                    )}
                  </td>
                  <td className="small" style={{ maxWidth: 150, overflowWrap: "anywhere" }}>
                    {r.roomTitle || r.roomId || "—"}
                  </td>
                  <td className="small">{r.reason}</td>
                  <td className="small muted">
                    {r.createdAt ? new Date(Number(r.createdAt)).toLocaleString() : "—"}
                  </td>
                  <td>
                    <span className="badge">
                      {r.status === "pending"
                        ? "待处理"
                        : r.status === "resolved"
                          ? "已处理"
                          : r.status === "dismissed"
                            ? "已驳回"
                            : r.status}
                    </span>
                  </td>
                  <td>
                    {r.status === "pending" && (
                      <div className="flex">
                        <button className="btn btn-sm" onClick={() => processReport(r.id, "resolve")}>处理</button>
                        <button className="btn btn-sm" onClick={() => processReport(r.id, "dismiss")}>驳回</button>
                      </div>
                    )}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </div>
      {canMoments && <AdminMoments />}
    </div>
  );
}
