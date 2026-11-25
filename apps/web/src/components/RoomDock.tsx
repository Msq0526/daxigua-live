import { useEffect, useRef, type ReactNode } from "react";

export type DockPanel = "gift" | "mic" | "call" | "interact" | "rank" | "stream";

export interface DockItem {
  key: DockPanel;
  icon: string;
  label: string;
  /** 面板标题（打开时显示在弹层顶部） */
  title: string;
  /** 右上角小圆标：待处理数量等 */
  badge?: number;
  disabled?: boolean;
  hint?: string;
}

/**
 * 直播间功能栏：播放器下方只有一排入口，点哪个才弹出对应面板（同一时间只开一个）。
 * 直播间的功能不少（礼物 / 连麦 / 私密通话 / 红包 / 抽奖 / 榜单 / 推流信息），
 * 全部平铺在页面上又长又乱——收进这里，想用什么点什么。
 */
export default function RoomDock({
  items,
  active,
  onToggle,
  onClose,
  children,
}: {
  items: DockItem[];
  active: DockPanel | null;
  onToggle: (key: DockPanel) => void;
  onClose: () => void;
  children: ReactNode;
}) {
  const wrapRef = useRef<HTMLDivElement>(null);

  // 点到功能栏外面 / 按 Esc：收起面板
  useEffect(() => {
    if (!active) return;
    const onDown = (e: MouseEvent) => {
      if (wrapRef.current && !wrapRef.current.contains(e.target as Node)) onClose();
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") onClose();
    };
    // 用 mousedown 捕获阶段：点击别的入口时先收起再由按钮自己的点击打开新的
    document.addEventListener("mousedown", onDown, true);
    window.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("mousedown", onDown, true);
      window.removeEventListener("keydown", onKey);
    };
  }, [active, onClose]);

  const current = items.find((i) => i.key === active);

  return (
    <div className="room-dock-wrap" ref={wrapRef}>
      {active && current && (
        <div className="dock-popover" role="dialog" aria-label={current.title}>
          <div className="dock-popover-head">
            <span>
              <span className="dock-popover-icon">{current.icon}</span>
              {current.title}
            </span>
            <button type="button" className="modal-close" onClick={onClose} aria-label="收起">
              ✕
            </button>
          </div>
          <div className="dock-popover-body">{children}</div>
        </div>
      )}
      <div className="room-dock" role="toolbar" aria-label="直播间功能">
        {items.map((it) => (
          <button
            key={it.key}
            type="button"
            className={`dock-btn${active === it.key ? " active" : ""}`}
            disabled={it.disabled}
            title={it.hint}
            aria-pressed={active === it.key}
            onClick={() => onToggle(it.key)}
          >
            <span className="dock-icon">{it.icon}</span>
            <span className="dock-label">{it.label}</span>
            {!!it.badge && <span className="dock-badge">{it.badge > 99 ? "99+" : it.badge}</span>}
          </button>
        ))}
      </div>
    </div>
  );
}
