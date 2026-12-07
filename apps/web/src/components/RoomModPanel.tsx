import { useCallback, useEffect, useState } from "react";
import { get, post, serverNow } from "../lib/api";
import Modal from "./Modal";

interface Moderator {
  id: string;
  name: string;
  avatarUrl?: string;
}

interface MutedUser {
  identity: string;
  name: string;
  /** 到期时间（ms）；0 = 永久；-1 = 本场（下播自动解除） */
  expiresAt: number;
}

interface BlacklistedUser {
  identity: string;
  name: string;
}

interface LogEntry {
  actorId: string;
  action: string;
  detail?: { identity?: string; name?: string; durationSec?: number; reason?: string };
  ts: number;
}

const ACTION_LABELS: Record<string, string> = {
  add_moderator: "任命房管",
  remove_moderator: "撤销房管",
  mute: "禁言",
  unmute: "解除禁言",
  auto_mute: "自动禁言（刷屏 / 违禁）",
  kick: "踢出",
  blacklist: "拉黑",
  unblacklist: "解除拉黑",
};

/** 禁言时长（秒）：10 分钟 / 1 小时 / 本场（-1，下播自动解除）/ 永久（0） */
const MUTE_CHOICES: Array<[label: string, sec: number]> = [
  ["10 分钟", 600],
  ["1 小时", 3600],
  ["本场", -1],
  ["永久", 0],
];

function fmtTime(ts: number): string {
  return new Date(ts).toLocaleString("zh-CN", { hour12: false });
}

function fmtDuration(sec: number | undefined): string {
  if (!sec || sec < 0) return sec === -1 ? "本场" : "永久";
  if (sec % 3600 === 0) return `${sec / 3600} 小时`;
  if (sec % 60 === 0) return `${sec / 60} 分钟`;
  return `${sec} 秒`;
}

function fmtRemaining(expiresAt: number): string {
  if (expiresAt === 0) return "永久";
  if (expiresAt === -1) return "本场";
  const s = Math.max(0, Math.round((expiresAt - serverNow()) / 1000));
  if (s >= 3600) return `剩 ${Math.ceil(s / 3600)} 小时`;
  if (s >= 60) return `剩 ${Math.ceil(s / 60)} 分钟`;
  return `剩 ${s} 秒`;
}

function fmtDetail(e: LogEntry): string {
  const d = e.detail;
  if (!d) return "";
  const who = d.name || d.identity || "";
  const parts: string[] = [];
  if (who) parts.push(who);
  if (d.durationSec !== undefined) parts.push(fmtDuration(d.durationSec));
  if (d.reason) parts.push(d.reason);
  return parts.join(" · ");
}

/**
 * 房间管理面板：禁言名单、黑名单、房管、操作日志。
 * 房主 / 房管都能禁言、踢出、拉黑观众；只有房主能任命和撤销房管。
 */
export default function RoomModPanel({
  roomId,
  isOwner,
  canManage,
  onlineUsers,
  ownerId,
  onClose,
}: {
  roomId: string;
  isOwner: boolean;
  /** 能不能管观众（禁言 / 踢出 / 拉黑）：有内容治理权限的管理员可能不是房主 */
  canManage: boolean;
  onlineUsers: { id: string; name: string; avatarUrl?: string }[];
  ownerId: string;
  onClose: () => void;
}) {
  const [tab, setTab] = useState<"muted" | "blacklist" | "viewers" | "mods" | "log">("muted");
  const [moderators, setModerators] = useState<Moderator[]>([]);
  const [muted, setMuted] = useState<MutedUser[]>([]);
  const [blacklist, setBlacklist] = useState<BlacklistedUser[]>([]);
  const [log, setLog] = useState<LogEntry[]>([]);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const [busy, setBusy] = useState(false);
  /** 正在选禁言时长的那一位（身份） */
  const [choosing, setChoosing] = useState<string | null>(null);

  const load = useCallback(() => {
    get<Moderator[]>(`/room-moderators-list?roomId=${roomId}`)
      .then(setModerators)
      .catch(() => undefined);
    get<MutedUser[]>(`/room-muted-users?roomId=${roomId}`)
      .then(setMuted)
      .catch(() => undefined);
    get<BlacklistedUser[]>(`/room-blacklist?roomId=${roomId}`)
      .then(setBlacklist)
      .catch(() => undefined);
    get<LogEntry[]>(`/room-moderation-log?roomId=${roomId}`)
      .then(setLog)
      .catch(() => undefined);
  }, [roomId]);

  useEffect(() => {
    load();
  }, [load]);

  const run = async (fn: () => Promise<unknown>, doneMsg?: string) => {
    if (busy) return;
    setBusy(true);
    setError("");
    setNotice("");
    try {
      await fn();
      if (doneMsg) setNotice(doneMsg);
      setChoosing(null);
      load();
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  };

  const onUnmute = (identity: string) =>
    run(() => post("/room-user-unmute", { roomId, identity }), "已解除禁言");

  const onUnblacklist = (identity: string) =>
    run(() => post("/room-user-unblacklist", { roomId, identity }), "已解除拉黑");

  const onRemoveMod = (targetUserId: string) =>
    run(() => post("/room-moderators-manage", { roomId, targetUserId, action: "remove" }));

  const onAddMod = (targetUserId: string) =>
    run(() => post("/room-moderators-manage", { roomId, targetUserId, action: "add" }));

  const onMute = (u: { id: string; name: string }, sec: number) =>
    run(
      () => post("/room-user-mute", { roomId, userId: u.id, durationSec: sec }),
      `已禁言 ${u.name}（${fmtDuration(sec)}）`,
    );

  const onKick = (u: { id: string; name: string }) =>
    run(() => post("/room-user-kick", { roomId, userId: u.id }), `已把 ${u.name} 踢出直播间`);

  const onBlacklist = (u: { id: string; name: string }) => {
    if (!window.confirm(`拉黑 ${u.name}？对方将永远不能进入这个直播间。`)) return;
    void run(() => post("/room-user-blacklist", { roomId, userId: u.id }), `已拉黑 ${u.name}`);
  };

  const modIds = new Set(moderators.map((m) => m.id));
  // 日志里的操作人只显示名字（房主 / 房管名单里能查到的），查不到的不显示一串 ID
  const actorNameOf = (id: string) =>
    id === ownerId ? "房主" : (moderators.find((m) => m.id === id)?.name ?? "");
  // 可任命对象：在线注册用户中排除房主与已有房管
  const candidates = onlineUsers.filter((u) => u.id !== ownerId && !modIds.has(u.id));
  // 可以管的在线观众：房主和别的房管不能被操作
  const manageable = onlineUsers.filter((u) => u.id !== ownerId && !modIds.has(u.id));

  return (
    <Modal title="房间管理" width={520} onClose={onClose}>
      <div className="chips" style={{ marginBottom: 14 }}>
        {(
          [
            ["viewers", `在线观众（${manageable.length}）`],
            ["muted", `禁言中（${muted.length}）`],
            ["blacklist", `黑名单（${blacklist.length}）`],
            ["mods", `房管（${moderators.length}）`],
            ["log", "操作日志"],
          ] as const
        ).map(([key, label]) => (
          <button
            key={key}
            type="button"
            className={`chip ${tab === key ? "active" : ""}`}
            onClick={() => setTab(key)}
          >
            {label}
          </button>
        ))}
      </div>

      {error && <div className="alert alert-error">{error}</div>}
      {notice && <div className="alert alert-success">{notice}</div>}

      {tab === "viewers" && (
        <div className="flex-col" style={{ gap: 8, maxHeight: 380, overflowY: "auto" }}>
          <p className="small muted" style={{ margin: 0 }}>
            对在线观众禁言、踢出或拉黑（游客在聊天区点消息旁的 🛡️）。踢出后 10 分钟内不能再进，拉黑后永久不能进。
          </p>
          {manageable.length === 0 ? (
            <div className="empty small" style={{ padding: "16px 0" }}>
              当前没有可以管理的在线观众
            </div>
          ) : (
            manageable.map((u) => (
              <div className="flex-col" key={u.id} style={{ gap: 6 }}>
                <div className="flex between">
                  <span className="flex" style={{ gap: 8 }}>
                    <span className="avatar">{u.avatarUrl ? <img src={u.avatarUrl} alt="" /> : u.name?.[0] ?? "U"}</span>
                    {u.name}
                  </span>
                  {canManage && (
                    <span className="flex" style={{ gap: 6 }}>
                      <button className="btn btn-sm" disabled={busy} onClick={() => setChoosing(choosing === u.id ? null : u.id)}>
                        禁言
                      </button>
                      <button className="btn btn-sm" disabled={busy} onClick={() => void onKick(u)}>
                        踢出
                      </button>
                      <button className="btn btn-sm btn-danger" disabled={busy} onClick={() => onBlacklist(u)}>
                        拉黑
                      </button>
                    </span>
                  )}
                </div>
                {choosing === u.id && (
                  <div className="chips" style={{ marginBottom: 0 }}>
                    {MUTE_CHOICES.map(([label, sec]) => (
                      <button key={label} type="button" className="chip" disabled={busy} onClick={() => void onMute(u, sec)}>
                        {label}
                      </button>
                    ))}
                  </div>
                )}
              </div>
            ))
          )}
        </div>
      )}

      {tab === "muted" && (
        <div className="flex-col" style={{ gap: 8, maxHeight: 360, overflowY: "auto" }}>
          {muted.length === 0 ? (
            <div className="empty small" style={{ padding: "28px 0" }}>
              当前没有被禁言的人。到「在线观众」里操作，或在聊天区点消息旁的 🛡️。
            </div>
          ) : (
            muted.map((m) => (
              <div className="flex between" key={m.identity}>
                <span>
                  {m.name}
                  <span className="muted small" style={{ marginLeft: 8 }}>
                    {fmtRemaining(m.expiresAt)}
                  </span>
                </span>
                {canManage && (
                  <button className="btn btn-sm" disabled={busy} onClick={() => void onUnmute(m.identity)}>
                    解除禁言
                  </button>
                )}
              </div>
            ))
          )}
        </div>
      )}

      {tab === "blacklist" && (
        <div className="flex-col" style={{ gap: 8, maxHeight: 360, overflowY: "auto" }}>
          {blacklist.length === 0 ? (
            <div className="empty small" style={{ padding: "28px 0" }}>
              黑名单是空的
            </div>
          ) : (
            blacklist.map((b) => (
              <div className="flex between" key={b.identity}>
                <span>{b.name}</span>
                {canManage && (
                  <button className="btn btn-sm" disabled={busy} onClick={() => void onUnblacklist(b.identity)}>
                    解除拉黑
                  </button>
                )}
              </div>
            ))
          )}
        </div>
      )}

      {tab === "mods" && (
        <div className="flex-col" style={{ gap: 14, maxHeight: 360, overflowY: "auto" }}>
          <div>
            <p className="small muted" style={{ margin: "0 0 8px" }}>
              房管可以在这个直播间里禁言、踢出、拉黑观众；不能对房主、别的房管操作，也不能再任命别人。
            </p>
            {moderators.length === 0 ? (
              <div className="empty small" style={{ padding: "16px 0" }}>
                还没有房管
              </div>
            ) : (
              <div className="flex-col" style={{ gap: 8 }}>
                {moderators.map((m) => (
                  <div className="flex between" key={m.id}>
                    <span className="flex" style={{ gap: 8 }}>
                      <span className="avatar">
                        {m.avatarUrl ? <img src={m.avatarUrl} alt="" /> : m.name?.[0] ?? "U"}
                      </span>
                      {m.name}
                    </span>
                    {isOwner && (
                      <button
                        className="btn btn-sm btn-ghost"
                        disabled={busy}
                        onClick={() => void onRemoveMod(m.id)}
                      >
                        撤销
                      </button>
                    )}
                  </div>
                ))}
              </div>
            )}
          </div>
          {isOwner && (
            <div>
              <p className="small muted" style={{ margin: "0 0 8px" }}>
                从在线观众中任命（仅注册用户）
              </p>
              {candidates.length === 0 ? (
                <div className="empty small" style={{ padding: "12px 0" }}>
                  暂无可任命的在线观众
                </div>
              ) : (
                <div className="flex-col" style={{ gap: 8 }}>
                  {candidates.map((u) => (
                    <div className="flex between" key={u.id}>
                      <span className="flex" style={{ gap: 8 }}>
                        <span className="avatar">
                          {u.avatarUrl ? <img src={u.avatarUrl} alt="" /> : u.name?.[0] ?? "U"}
                        </span>
                        {u.name}
                      </span>
                      <button
                        className="btn btn-sm"
                        disabled={busy}
                        onClick={() => void onAddMod(u.id)}
                      >
                        设为房管
                      </button>
                    </div>
                  ))}
                </div>
              )}
            </div>
          )}
        </div>
      )}

      {tab === "log" && (
        <div className="flex-col" style={{ gap: 6, maxHeight: 360, overflowY: "auto" }}>
          {log.length === 0 ? (
            <div className="empty small" style={{ padding: "28px 0" }}>
              暂无管理操作记录
            </div>
          ) : (
            log.map((e, i) => (
              <div className="small" key={`${e.ts}_${i}`}>
                <span className="muted">{fmtTime(e.ts)}</span>
                <span style={{ margin: "0 6px" }}>{ACTION_LABELS[e.action] ?? e.action}</span>
                {e.actorId && e.actorId !== "system" && actorNameOf(e.actorId) && (
                  <span className="muted" style={{ marginRight: 6 }}>
                    {actorNameOf(e.actorId)} 操作
                  </span>
                )}
                <span className="muted">{fmtDetail(e)}</span>
              </div>
            ))
          )}
        </div>
      )}
    </Modal>
  );
}
