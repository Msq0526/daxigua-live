import { useRef, useState, type ChangeEvent, type KeyboardEvent } from "react";

interface Props {
  onSearch: (query: string) => void;
  placeholder?: string;
}

/**
 * 搜索框：输入防抖 300ms 触发，回车立即触发；清除按钮重置。
 * 空串表示清除搜索（回退到全量列表）。
 * 仅用现有 class（.input/.muted）+ 内联样式，不引入新 CSS。
 */
export default function SearchBox({ onSearch, placeholder = "搜索直播间…" }: Props) {
  const [value, setValue] = useState("");
  const timer = useRef<number | undefined>(undefined);

  const fire = (v: string) => onSearch(v.trim());

  const schedule = (v: string) => {
    if (timer.current) window.clearTimeout(timer.current);
    timer.current = window.setTimeout(() => fire(v), 300);
  };

  const onChange = (e: ChangeEvent<HTMLInputElement>) => {
    const v = e.target.value;
    setValue(v);
    schedule(v);
  };

  const onKeyDown = (e: KeyboardEvent<HTMLInputElement>) => {
    if (e.key === "Enter") {
      if (timer.current) window.clearTimeout(timer.current);
      fire(value);
    }
  };

  const clear = () => {
    if (timer.current) window.clearTimeout(timer.current);
    setValue("");
    fire("");
  };

  return (
    <div style={{ position: "relative", flex: 1, minWidth: 200, maxWidth: 420 }}>
      <span
        aria-hidden
        style={{
          position: "absolute",
          left: 12,
          top: "50%",
          transform: "translateY(-50%)",
          fontSize: 14,
          pointerEvents: "none",
          opacity: 0.6,
        }}
      >
        🔍
      </span>
      <input
        className="input"
        value={value}
        onChange={onChange}
        onKeyDown={onKeyDown}
        placeholder={placeholder}
        aria-label={placeholder}
        type="search"
        style={{ paddingLeft: 36, paddingRight: value ? 32 : 14 }}
      />
      {value && (
        <button
          type="button"
          onClick={clear}
          aria-label="清除搜索"
          style={{
            position: "absolute",
            right: 8,
            top: "50%",
            transform: "translateY(-50%)",
            border: "none",
            background: "rgba(var(--fg-rgb), 0.08)",
            color: "var(--text-dim)",
            width: 20,
            height: 20,
            borderRadius: "50%",
            fontSize: 11,
            cursor: "pointer",
            lineHeight: 1,
          }}
        >
          ✕
        </button>
      )}
    </div>
  );
}
