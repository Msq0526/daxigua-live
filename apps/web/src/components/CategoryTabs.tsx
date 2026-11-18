import { useEffect, useState } from "react";
import { get } from "../lib/api";

/** 后端未下发 categories 时的默认分区（当前拍板：娱乐直播 / 热门影视） */
const DEFAULT_CATEGORIES = ["娱乐直播", "热门影视"];

interface Props {
  value: string;
  onChange: (value: string) => void;
}

/**
 * 顶部分区 tab：从 /system/config 动态读取 categories（无则默认六分区）。
 * 点击「全部」清除过滤（value === ""）。
 */
export default function CategoryTabs({ value, onChange }: Props) {
  const [categories, setCategories] = useState<string[]>(DEFAULT_CATEGORIES);

  useEffect(() => {
    get<{ categories?: string[] }>("/system/config")
      .then((r) => {
        if (Array.isArray(r?.categories) && r.categories.length > 0) {
          setCategories(r.categories);
        }
      })
      .catch(() => undefined);
  }, []);

  return (
    <div className="chips" role="tablist" aria-label="分区筛选">
      <button
        type="button"
        className={`chip${value === "" ? " active" : ""}`}
        onClick={() => onChange("")}
        role="tab"
        aria-selected={value === ""}
      >
        全部
      </button>
      {categories.map((c) => (
        <button
          type="button"
          key={c}
          className={`chip${value === c ? " active" : ""}`}
          onClick={() => onChange(c)}
          role="tab"
          aria-selected={value === c}
        >
          {c}
        </button>
      ))}
    </div>
  );
}
