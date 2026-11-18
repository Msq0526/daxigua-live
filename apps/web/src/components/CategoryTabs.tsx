/**
 * 广场四标签（用户拍板）：全部 / 娱乐直播 / 热门直播 / 精彩直播。
 * 固定标签，不再从 /system/config 的 categories 读取（避免老配置「热门影视」回潮）。
 * value 与后端 /room/plaza 的 tab 参数一一对应：
 *   ""（全部）/ "entertainment" / "hot" / "wonderful"
 */
export const PLAZA_TABS = [
  { label: "全部", key: "" },
  { label: "娱乐直播", key: "entertainment" },
  { label: "热门直播", key: "hot" },
  { label: "精彩直播", key: "wonderful" },
] as const;

export type PlazaTabKey = (typeof PLAZA_TABS)[number]["key"];

interface Props {
  value: string;
  onChange: (value: string) => void;
}

export default function CategoryTabs({ value, onChange }: Props) {
  return (
    <div className="chips" role="tablist" aria-label="广场分区">
      {PLAZA_TABS.map((t) => (
        <button
          type="button"
          key={t.key}
          className={`chip${value === t.key ? " active" : ""}`}
          onClick={() => onChange(t.key)}
          role="tab"
          aria-selected={value === t.key}
        >
          {t.label}
        </button>
      ))}
    </div>
  );
}
