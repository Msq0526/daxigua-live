import { useEffect, useRef, useState } from "react";
import { get } from "../lib/api";

interface PublicConfig {
  customerServiceQq?: string;
}

const CLOSED_KEY = "cs_widget_closed";
const QR_SIZE = 220;

/** 小屏（<768px）：悬浮球 48px、弹窗宽度收窄 */
function useIsMobile(): boolean {
  const [mobile, setMobile] = useState(
    () => typeof window !== "undefined" && window.matchMedia("(max-width: 767px)").matches,
  );
  useEffect(() => {
    const mq = window.matchMedia("(max-width: 767px)");
    const onChange = (e: MediaQueryListEvent) => setMobile(e.matches);
    mq.addEventListener("change", onChange);
    return () => mq.removeEventListener("change", onChange);
  }, []);
  return mobile;
}

function wasClosedThisSession(): boolean {
  try {
    return sessionStorage.getItem(CLOSED_KEY) === "1";
  } catch {
    return false;
  }
}

/** 全站客服悬浮窗：右下角悬浮球 + QQ 二维码弹窗（公开 /system/config 下发客服 QQ） */
export default function CustomerServiceWidget() {
  const isMobile = useIsMobile();
  const [qq, setQq] = useState("");
  const [open, setOpen] = useState(() => !wasClosedThisSession());
  const [qrDataUrl, setQrDataUrl] = useState("");
  const qrBoxRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    get<PublicConfig>("/system/config")
      .then((r) => setQq((r.customerServiceQq ?? "").trim()))
      .catch(() => undefined);
  }, []);

  // QQ 加好友链接生成二维码（复用项目 qrcode 依赖，同 AppDownload）
  useEffect(() => {
    if (!open || !qq) return;
    const url = `http://wpa.qq.com/msgrd?v=3&uin=${encodeURIComponent(qq)}&site=qq&menu=yes`;
    import("qrcode")
      .then((QR) => QR.toDataURL(url, { width: QR_SIZE, margin: 1 }))
      .then((dataUrl) => setQrDataUrl(dataUrl))
      .catch(() => setQrDataUrl(""));
  }, [open, qq]);

  const close = () => {
    setOpen(false);
    try {
      sessionStorage.setItem(CLOSED_KEY, "1");
    } catch {
      /* 隐私模式忽略 */
    }
  };

  const openPanel = () => {
    setOpen(true);
    try {
      sessionStorage.removeItem(CLOSED_KEY);
    } catch {
      /* 忽略 */
    }
  };

  const ballSize = isMobile ? 48 : 56;
  const panelWidth = isMobile ? "min(320px, calc(100vw - 32px))" : 320;
  const ballStyle: React.CSSProperties = {
    position: "fixed",
    right: isMobile ? 16 : 24,
    bottom: isMobile ? 16 : 24,
    width: ballSize,
    height: ballSize,
    borderRadius: "50%",
    border: "1px solid var(--glass-border)",
    background: "linear-gradient(135deg, rgba(230,162,60,.92), rgba(244,63,94,.88))",
    boxShadow: "0 8px 24px rgba(0,0,0,.45)",
    display: "flex",
    alignItems: "center",
    justifyContent: "center",
    fontSize: isMobile ? 22 : 26,
    cursor: "pointer",
    userSelect: "none",
    zIndex: 1000,
    transition: "transform .15s ease",
  };

  return (
    <>
      <div
        style={ballStyle}
        title="客服中心"
        onClick={() => (open ? close() : openPanel())}
        onMouseEnter={(e) => (e.currentTarget.style.transform = "scale(1.08)")}
        onMouseLeave={(e) => (e.currentTarget.style.transform = "scale(1)")}
      >
        <span role="img" aria-label="客服">💬</span>
      </div>
      {open && (
        <div
          className="card"
          ref={qrBoxRef}
          style={{
            position: "fixed",
            right: isMobile ? 16 : 24,
            bottom: (isMobile ? 16 : 24) + ballSize + 12,
            width: panelWidth,
            borderRadius: 16,
            background: "var(--glass-thick, var(--glass))",
            backdropFilter: "var(--glass-blur)",
            WebkitBackdropFilter: "var(--glass-blur)",
            boxShadow: "var(--glass-shadow)",
            border: "1px solid var(--glass-border)",
            padding: 16,
            zIndex: 1001,
          }}
        >
          <div
            style={{
              display: "flex",
              alignItems: "center",
              justifyContent: "space-between",
              marginBottom: 12,
            }}
          >
            <strong style={{ fontSize: 15 }}>💬 客服中心</strong>
            <button
              className="btn btn-sm"
              aria-label="关闭客服弹窗"
              onClick={close}
              style={{ width: 28, height: 28, padding: 0, lineHeight: 1, borderRadius: 8 }}
            >
              ✕
            </button>
          </div>
          {qq ? (
            <>
              <div style={{ display: "flex", justifyContent: "center" }}>
                <div
                  style={{
                    width: QR_SIZE + 20,
                    height: QR_SIZE + 20,
                    background: "#fff",
                    borderRadius: 10,
                    display: "flex",
                    alignItems: "center",
                    justifyContent: "center",
                  }}
                >
                  {qrDataUrl ? (
                    <img
                      src={qrDataUrl}
                      alt="客服 QQ 二维码"
                      width={QR_SIZE}
                      height={QR_SIZE}
                      style={{ display: "block" }}
                    />
                  ) : (
                    <span style={{ color: "#666", fontSize: 13 }}>二维码生成中…</span>
                  )}
                </div>
              </div>
              <p
                style={{
                  margin: "12px 0 4px",
                  textAlign: "center",
                  fontSize: 14,
                  color: "var(--text)",
                }}
              >
                扫码添加客服 QQ
              </p>
              <p
                style={{
                  margin: 0,
                  textAlign: "center",
                  fontSize: 14,
                  fontWeight: 600,
                  color: "var(--accent)",
                  letterSpacing: 1,
                }}
              >
                QQ：{qq}
              </p>
            </>
          ) : (
            <div
              style={{
                width: "100%",
                height: QR_SIZE + 20,
                borderRadius: 10,
                border: "1px dashed var(--border)",
                display: "flex",
                alignItems: "center",
                justifyContent: "center",
                color: "var(--text-dim)",
                fontSize: 14,
              }}
            >
              客服暂未上线
            </div>
          )}
          <p
            style={{
              margin: "12px 0 0",
              textAlign: "center",
              fontSize: 12,
              color: "var(--text-dim)",
              borderTop: "1px solid var(--border)",
              paddingTop: 10,
            }}
          >
            工作时间 9:00-24:00
          </p>
        </div>
      )}
    </>
  );
}
