import { memo, useEffect, useState } from "react";
import { serverNow } from "../lib/api";

export interface LotteryInfo {
  id: string;
  title: string;
  winnerCount: number;
  endsAt: number;
  drawn: boolean;
  participants: number;
  winners?: string[];
  /** 奖品类型：mic=免费连麦 1 次 */
  prize?: "mic";
}

export interface LotteryStatus {
  freeLeft: number;
  used: number;
  dailyFree: number;
  price: number;
  nextCost: number;
}

function LotteryPanel({
  lottery,
  status,
  isOwner,
  isLoggedIn,
  onJoin,
  onDraw,
  onCreate,
}: {
  lottery: LotteryInfo | null;
  status: LotteryStatus | null;
  isOwner: boolean;
  isLoggedIn: boolean;
  onJoin: (id: string) => void;
  onDraw: (id: string) => void;
  onCreate: (title: string, winnerCount: number, durationSec: number) => void;
}) {
  const [title, setTitle] = useState("幸运抽奖");
  const [winnerCount, setWinnerCount] = useState(1);
  const [durationSec, setDurationSec] = useState(60);
  const [now, setNow] = useState(serverNow);

  useEffect(() => {
    const t = setInterval(() => setNow(serverNow()), 1000);
    return () => clearInterval(t);
  }, []);

  const remaining = lottery ? Math.max(0, Math.ceil((lottery.endsAt - now) / 1000)) : 0;
  const prizeLabel = lottery?.prize === "mic" ? "免费连麦 ×1" : "神秘奖励";

  return (
    <div className="card lottery-card">
      <div className="lottery-head">
        <h3>🎰 抽奖</h3>
        <span className="lottery-prize-badge">奖品：{prizeLabel}</span>
      </div>
      {lottery ? (
        <div>
          <div className="flex between">
            <b>{lottery.title}</b>
            <span className="badge">👥 {lottery.participants}</span>
          </div>
          <p className="small" style={{ margin: "6px 0 10px" }}>
            {lottery.drawn ? (
              <span className="badge badge-ok">已开奖 · 中奖 {lottery.winnerCount} 人</span>
            ) : (
              <span className="badge badge-warn">
                ⏳ 剩余 {remaining}s · 中奖 {lottery.winnerCount} 人
              </span>
            )}
          </p>
          {lottery.winners && lottery.winners.length > 0 && (
            <p className="small" style={{ color: "var(--green)" }}>
              中奖者：{lottery.winners.join("、")}
            </p>
          )}
          <div className="flex">
            {!lottery.drawn && isLoggedIn && (
              <button className="btn btn-sm btn-primary" onClick={() => onJoin(lottery.id)}>
                参与
              </button>
            )}
            {!lottery.drawn && isOwner && (
              <button className="btn btn-sm" onClick={() => onDraw(lottery.id)}>
                开奖
              </button>
            )}
          </div>
        </div>
      ) : (
        <div className="muted small" style={{ padding: "8px 0" }}>
          暂无进行中的抽奖
        </div>
      )}
      {isOwner && (
        <div className="flex wrap" style={{ marginTop: 12, gap: 8 }}>
          <input
            className="input"
            style={{ flex: 1, minWidth: 110 }}
            title="抽奖标题"
            placeholder="标题"
            value={title}
            onChange={(e) => setTitle(e.target.value)}
          />
          <input
            className="input"
            style={{ width: 64 }}
            type="number"
            title="中奖人数"
            placeholder="人数"
            value={winnerCount}
            onChange={(e) => setWinnerCount(Number(e.target.value))}
          />
          <input
            className="input"
            style={{ width: 64 }}
            type="number"
            title="时长（秒）"
            placeholder="秒"
            value={durationSec}
            onChange={(e) => setDurationSec(Number(e.target.value))}
          />
          <button className="btn btn-sm btn-primary" onClick={() => onCreate(title, winnerCount, durationSec)}>
            发起
          </button>
        </div>
      )}
      {isOwner && status && (
        <p className="small lottery-quota" style={{ marginTop: 10 }}>
          {status.freeLeft > 0 ? (
            <>
              今日免费 <b>{status.freeLeft}</b>/{status.dailyFree} 次，剩余 {status.freeLeft} 次后每次{" "}
              <b>{status.price}</b> 币
            </>
          ) : (
            <>
              今日免费次数已用完，下次发起需 <b>{status.price}</b> 币
            </>
          )}
        </p>
      )}
    </div>
  );
}

/** 弹幕高频重渲染时跳过（props 稳定引用由 Room useCallback 保证） */
export default memo(LotteryPanel);
