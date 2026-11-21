import { useEffect, type ReactNode } from "react";
import { createPortal } from "react-dom";

/**
 * 弹窗组件：用 createPortal 挂到 document.body。
 * 为什么不能就地渲染：admin 页容器 .admin-content 带进入动画（page-in + fill-mode both），
 * 动画填充期间 computed transform 恒为 matrix 值 → CSS 规范下它会成为所有 fixed 后代的
 * containing block → modal-overlay 的 inset:0 变成"覆盖整个文档"，flex 居中的弹窗被
 * 推到文档中部（万级像素深处），视觉上只剩遮罩变暗、弹窗"黑屏"不可见。
 * Portal 到 body 直下脱离任何 transform 祖先，fixed 恢复视口定位。
 */
export default function Modal({
  title,
  onClose,
  children,
  width = 440,
}: {
  title: string;
  onClose: () => void;
  children: ReactNode;
  width?: number;
}) {
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => e.key === "Escape" && onClose();
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onClose]);

  return createPortal(
    <div className="modal-overlay" onClick={onClose}>
      <div className="modal" style={{ maxWidth: width }} onClick={(e) => e.stopPropagation()}>
        <div className="modal-head">
          <h3 style={{ margin: 0, fontSize: 17 }}>{title}</h3>
          <button className="modal-close" onClick={onClose} aria-label="关闭">
            ✕
          </button>
        </div>
        {children}
      </div>
    </div>,
    document.body,
  );
}
