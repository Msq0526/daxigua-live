import { useEffect, useRef, useState } from "react";
import { useLocation } from "react-router-dom";
import { get } from "../lib/api";

interface PublicConfig {
  customerServiceQq?: string;
  customerServiceHours?: string;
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

/** 路由感知：react-router 导航不触发 popstate 之外的整页刷新，这里订阅 location 变化 */
function usePathname(): string {
  const location = useLocation();
  return location.pathname;
}

/** 全站客服悬浮窗：右下角悬浮球 + 客服二维码弹窗（公开 /system/config 下发 QQ/工时，自定义二维码优先）
 *  1. 管理后台（/admin/**）不渲染——后台是管理功能，客服弹窗还会盖住内容源页右上角的操作按钮；
 *  2. 默认收起，点悬浮球展开——此前默认展开，新会话一进来就盖住页面右侧内容。 */
export default function CustomerServiceWidget() {
  const isMobile = useIsMobile();
  const pathname = usePathname();
  const [qq, setQq] = useState("");
  const [hours, setHours] = useState("9:00-24:00");
  const [csQrUrl, setCsQrUrl] = useState("");
  const [open, setOpen] = useState(false);
  const [qrDataUrl, setQrDataUrl] = useState("");
  const qrBoxRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    get<PublicConfig>("/system/config")
      .then((r) => {
        setQq((r.customerServiceQq ?? "").trim());
        setHours((r.customerServiceHours ?? "").trim() || "9:00-24:00");
      })
      .catch(() => undefined);
    // 后台上传的自定义客服二维码（302 -> 静态图；204 = 未上传，回退 QQ 生成）
    fetch("/api/cs/qr", { method: "HEAD" })
      .then((r) => setCsQrUrl(r.ok && r.status !== 204 ? "/api/cs/qr" : ""))
      .catch(() => setCsQrUrl(""));
  }, []);

  // QQ 加好友链接生成二维码（复用项目 qrcode 依赖，同 AppDownload）；有自定义二维码图时跳过
  useEffect(() => {
    if (!open || !qq || csQrUrl) return;
    const url = `http://wpa.qq.com/msgrd?v=3&uin=${encodeURIComponent(qq)}&site=qq&menu=yes`;
    import("qrcode")
      .then((QR) => QR.toDataURL(url, { width: QR_SIZE, margin: 1 }))
      .then((dataUrl) => setQrDataUrl(dataUrl))
      .catch(() => setQrDataUrl(""));
  }, [open, qq, csQrUrl]);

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

  // hooks 之后的条件渲染：管理后台不渲染客服（提前 return 会打乱 hook 顺序）
  if (pathname.startsWith("/admin")) return null;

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
          {qq || csQrUrl ? (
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
                  {csQrUrl ? (
                    <img
                      key={csQrUrl}
                      src={csQrUrl}
                      alt="客服二维码"
                      width={QR_SIZE}
                      height={QR_SIZE}
                      style={{ display: "block", objectFit: "contain" }}
                    />
                  ) : qrDataUrl ? (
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
                {csQrUrl ? "扫码联系客服" : "扫码添加客服 QQ"}
              </p>
              {!csQrUrl && qq && (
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
              )}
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
            工作时间 {hours}
          </p>
        </div>
      )}
    </>
  );
}
