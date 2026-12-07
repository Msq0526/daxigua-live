import { genId } from "./audit";
import { q, q1 } from "./mysql";

export interface LiveSessionRow {
  id: string;
  room_id: string;
  owner_id: string;
  title: string | null;
  started_at: number;
  ended_at: number | null;
  gift_total: number;
  gift_count: number;
  status: "live" | "ended";
  meta: string | null;
}

/**
 * 开播：创建直播场次（幂等——同一房间同刻只允许一个 live 场次）。
 * 返回场次 id；若已有 live 场次则返回既有场次（不重复建）。
 */
export async function startLiveSession(roomId: string, ownerId: string, title?: string): Promise<string> {
  const existing = await q1<LiveSessionRow>(
    "SELECT id FROM live_sessions WHERE room_id=? AND status='live' LIMIT 1",
    [roomId],
  );
  if (existing) return (existing as LiveSessionRow).id;

  const id = genId("ls_");
  const now = Date.now();
  await q(
    `INSERT INTO live_sessions (id, room_id, owner_id, title, started_at, gift_total, gift_count, status, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, 0, 0, 'live', ?, ?)`,
    [id, roomId, ownerId, title ?? null, now, now, now],
  );
  return id;
}

/** 关播：封盘当前 live 场次（无则忽略）。 */
export async function endLiveSession(roomId: string): Promise<void> {
  const now = Date.now();
  await q(
    "UPDATE live_sessions SET status='ended', ended_at=?, updated_at=? WHERE room_id=? AND status='live'",
    [now, now, roomId],
  );
}

/** 收礼物：累加到该房间当前 live 场次（无 live 场次则忽略——开播前/关播后的礼物不入场次）。 */
export async function addGiftToLiveSession(roomId: string, amount: number): Promise<void> {
  if (amount <= 0) return;
  await q(
    `UPDATE live_sessions SET gift_total = gift_total + ?, gift_count = gift_count + 1, updated_at = ?
     WHERE room_id=? AND status='live'`,
    [amount, Date.now(), roomId],
  );
}

/** 主播的场次收益列表（按开始时间倒序）。 */
export async function listLiveSessions(
  ownerId: string,
  opts?: { page?: number; pageSize?: number },
): Promise<{ items: LiveSessionRow[]; total: number }> {
  // 分页参数可能来自查询串（NaN / 小数 / 超大值）：统一收敛到合法区间，避免拼出非法 LIMIT
  const rawPage = Number(opts?.page);
  const rawPageSize = Number(opts?.pageSize);
  const page = Number.isFinite(rawPage) ? Math.max(Math.floor(rawPage), 1) : 1;
  const pageSize = Number.isFinite(rawPageSize)
    ? Math.min(Math.max(Math.floor(rawPageSize), 1), 100)
    : 20;
  const offset = (page - 1) * pageSize;

  const totalRow = await q1<{ c: number }>(
    "SELECT COUNT(*) AS c FROM live_sessions WHERE owner_id=?",
    [ownerId],
  );
  const rows = await q<LiveSessionRow>(
    `SELECT id, room_id, owner_id, title, started_at, ended_at, gift_total, gift_count, status, meta
     FROM live_sessions WHERE owner_id=? ORDER BY started_at DESC LIMIT ? OFFSET ?`,
    [ownerId, pageSize, offset],
  );
  return { items: rows as LiveSessionRow[], total: Number((totalRow as { c: number }).c ?? 0) };
}

/* ---------------- 按时间范围汇总收益 ---------------- */

/** 上海时区（UTC+8，无夏令时）相对 UTC 的偏移；切天/切月不依赖进程 TZ 与设备时区 */
const SHANGHAI_OFFSET_MS = 8 * 3600_000;
const DAY_MS = 86400_000;

export interface EarningsRange {
  /** 起始毫秒（含） */
  from: number;
  /** 结束毫秒（不含） */
  to: number;
  /** 展示文案：某天 YYYY-MM-DD / 某月 YYYY-MM / 区间 YYYY-MM-DD ~ YYYY-MM-DD */
  label: string;
}

export interface LiveEarningsDaily {
  /** 上海时区下的日期 YYYY-MM-DD */
  date: string;
  coins: number;
  /** 当天开播的场次数 */
  sessionCount: number;
  giftCount: number;
}

export interface LiveEarningsSession {
  id: string;
  roomId: string;
  title: string | null;
  startedAt: number;
  endedAt: number | null;
  /** 已结束场次为 ended_at - started_at；仍在播的按当前时间算 */
  durationSeconds: number;
  coins: number;
  giftCount: number;
  status: "live" | "ended";
}

export interface LiveEarningsSummary {
  from: number;
  to: number;
  label: string;
  totalCoins: number;
  sessionCount: number;
  giftCount: number;
  /** 平均每场（四舍五入，场次为 0 时是 0） */
  avgCoins: number;
  /** 按开播日期（上海时区）汇总，只含当天有场次的日期 */
  daily: LiveEarningsDaily[];
  /** 场次明细，按开始时间倒序 */
  sessions: LiveEarningsSession[];
}

const pad2 = (n: number): string => String(n).padStart(2, "0");

/** 毫秒时间戳 → 上海时区日期 YYYY-MM-DD */
export function shanghaiDateKey(ms: number): string {
  const d = new Date(ms + SHANGHAI_OFFSET_MS);
  return `${d.getUTCFullYear()}-${pad2(d.getUTCMonth() + 1)}-${pad2(d.getUTCDate())}`;
}

/** 上海时区某天 00:00 的毫秒时间戳 */
function shanghaiDayStart(year: number, month: number, day: number): number {
  return Date.UTC(year, month - 1, day) - SHANGHAI_OFFSET_MS;
}

/** 解析 YYYY-MM-DD；非法日期（如 2026-02-30）返回 null */
function parseDay(date: string): { year: number; month: number; day: number } | null {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(date.trim());
  if (!m) return null;
  const year = Number(m[1]);
  const month = Number(m[2]);
  const day = Number(m[3]);
  // 用 UTC 构造再比对，借用 Date 的溢出归一化识别 2 月 30 日这类非法日期
  const probe = new Date(Date.UTC(year, month - 1, day));
  if (
    probe.getUTCFullYear() !== year ||
    probe.getUTCMonth() !== month - 1 ||
    probe.getUTCDate() !== day
  ) {
    return null;
  }
  return { year, month, day };
}

/** 解析 YYYY-MM；非法月份返回 null */
function parseMonth(month: string): { year: number; month: number } | null {
  const m = /^(\d{4})-(\d{2})$/.exec(month.trim());
  if (!m) return null;
  const year = Number(m[1]);
  const mon = Number(m[2]);
  if (mon < 1 || mon > 12) return null;
  return { year, month: mon };
}

/** 指定某一天的范围（上海时区，[00:00, 次日 00:00)） */
export function earningsDayRange(date: string): EarningsRange | null {
  const d = parseDay(date);
  if (!d) return null;
  const from = shanghaiDayStart(d.year, d.month, d.day);
  return {
    from,
    to: from + DAY_MS,
    label: `${d.year}-${pad2(d.month)}-${pad2(d.day)}`,
  };
}

/** 指定某个自然月的范围（上海时区，[1 日 00:00, 次月 1 日 00:00)） */
export function earningsMonthRange(month: string): EarningsRange | null {
  const m = parseMonth(month);
  if (!m) return null;
  const from = shanghaiDayStart(m.year, m.month, 1);
  const next = new Date(Date.UTC(m.year, m.month, 1));
  const to = shanghaiDayStart(next.getUTCFullYear(), next.getUTCMonth() + 1, 1);
  return { from, to, label: `${m.year}-${pad2(m.month)}` };
}

/** 预设范围：今天 / 昨天 / 本月 / 上月（上海时区） */
export function earningsPresetRange(
  kind: "today" | "yesterday" | "month" | "lastMonth",
  now = Date.now(),
): EarningsRange {
  const parts = new Date(now + SHANGHAI_OFFSET_MS);
  const year = parts.getUTCFullYear();
  const month = parts.getUTCMonth() + 1;
  const day = parts.getUTCDate();
  const todayFrom = shanghaiDayStart(year, month, day);

  if (kind === "today") {
    return { from: todayFrom, to: todayFrom + DAY_MS, label: `${year}-${pad2(month)}-${pad2(day)}` };
  }
  if (kind === "yesterday") {
    const from = todayFrom - DAY_MS;
    return { from, to: todayFrom, label: shanghaiDateKey(from) };
  }
  if (kind === "month") {
    return earningsMonthRange(`${year}-${pad2(month)}`)!;
  }
  // lastMonth：当前月往前推一个月
  const prev = new Date(Date.UTC(year, month - 2, 1));
  return earningsMonthRange(
    `${prev.getUTCFullYear()}-${pad2(prev.getUTCMonth() + 1)}`,
  )!;
}

/**
 * 按时间范围汇总主播收益（以 MySQL live_sessions 为准，Redis 丢失不影响统计）。
 * 口径：按场次开播时间 started_at 落入 [from, to)；仍在播的场次也计入（时长按当前时间算）。
 */
export async function summarizeLiveEarnings(
  ownerId: string,
  range: EarningsRange,
  now = Date.now(),
): Promise<LiveEarningsSummary> {
  const rows = await q<LiveSessionRow>(
    `SELECT id, room_id, owner_id, title, started_at, ended_at, gift_total, gift_count, status, meta
     FROM live_sessions
     WHERE owner_id=? AND started_at >= ? AND started_at < ?
     ORDER BY started_at DESC`,
    [ownerId, range.from, range.to],
  );

  let totalCoins = 0;
  let giftCount = 0;
  const daily = new Map<string, LiveEarningsDaily>();
  const sessions: LiveEarningsSession[] = [];

  for (const row of rows) {
    const startedAt = Number(row.started_at) || 0;
    const endedAt = row.ended_at === null || row.ended_at === undefined ? null : Number(row.ended_at);
    const coins = Number(row.gift_total) || 0;
    const count = Number(row.gift_count) || 0;
    const durationSeconds = Math.max(0, Math.floor(((endedAt ?? now) - startedAt) / 1000));

    totalCoins += coins;
    giftCount += count;

    const date = shanghaiDateKey(startedAt);
    const day = daily.get(date) ?? { date, coins: 0, sessionCount: 0, giftCount: 0 };
    day.coins += coins;
    day.sessionCount += 1;
    day.giftCount += count;
    daily.set(date, day);

    sessions.push({
      id: row.id,
      roomId: row.room_id,
      title: row.title,
      startedAt,
      endedAt: endedAt && endedAt > 0 ? endedAt : null,
      durationSeconds,
      coins,
      giftCount: count,
      status: row.status === "live" ? "live" : "ended",
    });
  }

  const sessionCount = sessions.length;
  return {
    from: range.from,
    to: range.to,
    label: range.label,
    totalCoins,
    sessionCount,
    giftCount,
    avgCoins: sessionCount > 0 ? Math.round(totalCoins / sessionCount) : 0,
    daily: [...daily.values()].sort((a, b) => a.date.localeCompare(b.date)),
    sessions,
  };
}
