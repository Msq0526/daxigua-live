import { useEffect, useState } from "react";
import { get, post } from "../lib/api";

interface Balance {
  coins: number;
  totalRecharged: number;
  totalWithdrawn: number;
}

/** 公开配置里和提现有关的项：充值比例（1 元 = N 币）、最低提现（币）、手续费（%） */
interface WithdrawConfig {
  coinRatio?: number;
  minWithdrawal?: number;
  withdrawalFee?: number;
  currencyName?: string;
}

export default function Withdrawal() {
  const [balance, setBalance] = useState<Balance | null>(null);
  const [cfg, setCfg] = useState<WithdrawConfig>({});
  const [payeeId, setPayeeId] = useState("");
  const [payeeName, setPayeeName] = useState("");
  const [amount, setAmount] = useState(0);
  const [msg, setMsg] = useState("");
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);

  const load = () => {
    get<Balance>("/balance").then(setBalance).catch(() => undefined);
    get<{ payeeId?: string; payeeName?: string }>("/withdrawal/distribute")
      .then((d) => {
        setPayeeId(d?.payeeId ?? "");
        setPayeeName(d?.payeeName ?? "");
      })
      .catch(() => undefined);
    get<WithdrawConfig>("/system/config")
      .then(setCfg)
      .catch(() => undefined);
  };

  useEffect(() => {
    load();
  }, []);

  const onSave = async () => {
    setError("");
    try {
      await post("/withdrawal/distribute", { payeeId, payeeName });
      setMsg("收款账户已保存");
      load();
    } catch (e) {
      setError((e as Error).message);
    }
  };

  const onWithdraw = async () => {
    if (busy) return;
    setError("");
    setMsg("");
    setBusy(true);
    try {
      const r = await post<{ id: string }>("/withdrawal/request", { amount });
      setMsg(`提现申请已提交（单号 ${r.id}），等待审核`);
      setAmount(0);
      load();
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  };

  // 换算预览：币 ÷ 充值比例 = 元；与后端 requestWithdrawal 的算法一致（整数运算后向下取整到分）
  const rate = cfg.coinRatio && cfg.coinRatio > 0 ? cfg.coinRatio : 100;
  const feePct = Number.isFinite(cfg.withdrawalFee) ? Number(cfg.withdrawalFee) : 20;
  const min = Number.isFinite(cfg.minWithdrawal) ? Number(cfg.minWithdrawal) : 10;
  const grossYuan = Math.floor((Number(amount) * 100) / rate) / 100;
  const feeYuan = Math.round(grossYuan * feePct) / 100;
  const netYuan = Math.round((grossYuan - feeYuan) * 100) / 100;
  const coinName = cfg.currencyName || "西瓜币";
  const amountValid =
    Number.isInteger(Number(amount)) && Number(amount) >= min && Number(amount) <= (balance?.coins ?? 0);

  return (
    <div className="container">
      <div style={{ maxWidth: 480, margin: "24px auto 0" }}>
        <div className="balance-card green">
          <div className="flex between">
            <div>
              <span className="small" style={{ opacity: 0.85 }}>
                可提现余额
              </span>
              <div className="balance-num">
                💰 {balance?.coins ?? 0}
                <span className="balance-unit">{coinName}</span>
              </div>
            </div>
            <div style={{ textAlign: "right" }}>
              <span className="small" style={{ opacity: 0.85 }}>
                累计已提现
              </span>
              <div style={{ fontSize: 22, fontWeight: 700 }}>
                {balance?.totalWithdrawn ?? 0}
                <span className="balance-unit">{coinName}</span>
              </div>
            </div>
          </div>
        </div>

        {error && <div className="alert alert-error" style={{ marginTop: 16 }}>{error}</div>}
        {msg && <div className="alert alert-success" style={{ marginTop: 16 }}>{msg}</div>}

        <div className="card" style={{ marginTop: 16 }}>
          <h3 style={{ fontSize: 16 }}>🏦 收款账户</h3>
          <div className="field">
            <label>收款人 ID</label>
            <input
              className="input"
              placeholder="支付平台收款账号"
              value={payeeId}
              onChange={(e) => setPayeeId(e.target.value)}
            />
          </div>
          <div className="field">
            <label>收款人名称</label>
            <input
              className="input"
              placeholder="真实姓名或账户名"
              value={payeeName}
              onChange={(e) => setPayeeName(e.target.value)}
            />
          </div>
          <button className="btn" style={{ width: "100%" }} onClick={onSave}>
            保存收款账户
          </button>
        </div>

        <div className="card" style={{ marginTop: 16 }}>
          <h3 style={{ fontSize: 16 }}>💸 申请提现</h3>
          <div className="field">
            <label>提现金额（{coinName}）</label>
            <input
              className="input"
              type="number"
              placeholder={`最低 ${min} ${coinName}`}
              value={amount || ""}
              onChange={(e) => setAmount(Number(e.target.value))}
            />
          </div>
          <p className="small muted" style={{ margin: "0 0 14px" }}>
            1 元 = {rate} {coinName}；平台收取 {feePct}% 手续费，审核通过后到账
          </p>
          {Number(amount) > 0 ? (
            <p className="small" style={{ margin: "0 0 14px" }}>
              本次提现 {Number(amount)} {coinName} ≈ {grossYuan.toFixed(2)} 元，手续费 {feeYuan.toFixed(2)} 元，
              实际到账 <strong>{netYuan.toFixed(2)} 元</strong>
            </p>
          ) : null}
          <button
            className="btn btn-primary"
            style={{ width: "100%", opacity: busy || !amountValid ? 0.6 : 1 }}
            disabled={busy || !amountValid}
            onClick={onWithdraw}
          >
            {busy ? "提交中…" : "申请提现"}
          </button>
          {Number(amount) > 0 && !amountValid ? (
            <p className="small" style={{ margin: "8px 0 0", color: "var(--danger, #f87171)" }}>
              请输入不低于 {min} 的整数，且不超过可提现余额
            </p>
          ) : null}
        </div>
      </div>
    </div>
  );
}
