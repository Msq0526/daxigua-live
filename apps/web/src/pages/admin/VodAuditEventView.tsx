import { formatVodAuditDetail, vodAuditActionLabel, vodAuditActorText, type VodAuditItem } from "./vod-audit-labels";

export function fmtAuditTime(ts: number): string {
  return ts ? new Date(ts).toLocaleString("zh-CN", { hour12: false }) : "—";
}

/** 单条审计事件：时间 / 动作 / 操作人 / 详情（供上传历史页和视频详情时间线共用） */
export default function VodAuditEventView({ event, compact = false }: { event: VodAuditItem; compact?: boolean }) {
  const lines = formatVodAuditDetail(event.detail);
  const actor = vodAuditActorText(event);
  const showMore = compact ? lines.slice(0, 4) : lines;
  return (
    <div className={compact ? "card" : undefined} style={compact ? { padding: "10px 12px", margin: 0 } : undefined}>
      <div className="flex wrap between" style={{ gap: 8, alignItems: "center" }}>
        <div className="flex wrap" style={{ gap: 8, alignItems: "center" }}>
          <b className="small">{vodAuditActionLabel(event.action)}</b>
          <span className="muted small">{fmtAuditTime(event.createdAt)}</span>
        </div>
        <span className="small">
          {actor}
          {event.actorUsername && event.actorUsername !== event.actorName && (
            <span className="muted"> @{event.actorUsername}</span>
          )}
          {event.ip && <span className="muted"> · {event.ip}</span>}
        </span>
      </div>
      {showMore.length > 0 && (
        <div className="small muted" style={{ marginTop: 6, display: "grid", gap: 3, wordBreak: "break-all" }}>
          {showMore.map((line, i) => (
            <div key={i}>{line}</div>
          ))}
          {compact && lines.length > 4 && (
            <details>
              <summary style={{ cursor: "pointer" }}>展开全部 {lines.length} 项</summary>
              {lines.slice(4).map((line, i) => (
                <div key={i}>{line}</div>
              ))}
            </details>
          )}
        </div>
      )}
    </div>
  );
}
