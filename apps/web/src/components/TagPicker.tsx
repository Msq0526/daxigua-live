import { get } from "../lib/api";

/** 标签（后端 /admin/tags list 投影） */
export interface TagRow {
  id: string;
  name: string;
  builtin: boolean;
}

/** 拉标签列表（admin 接口，带 builtin 标记；失败静默空列表不打断表单） */
export async function fetchAdminTags(): Promise<TagRow[]> {
  try {
    return await get<TagRow[]>("/admin/tags/list");
  } catch {
    return [];
  }
}

interface Props {
  /** 已选标签 id（受控） */
  selected: string[];
  onChange: (ids: string[]) => void;
  /** 可选标签列表（父组件拉好传入，避免同页多个选择器重复请求） */
  tags: TagRow[];
  /** 是否禁用（提交中） */
  disabled?: boolean;
}

/**
 * 所属标签多选（可多选也可不选）：点选/取消 chip。
 * 无任何标签时显示占位提示（管理员先在「标签管理」里建）。
 */
export default function TagPicker({ selected, onChange, tags, disabled }: Props) {
  const toggle = (id: string) => {
    if (disabled) return;
    onChange(selected.includes(id) ? selected.filter((x) => x !== id) : [...selected, id]);
  };

  if (tags.length === 0) {
    return (
      <p className="muted small" style={{ margin: "6px 0 0" }}>
        暂无标签，可先在下方「标签管理」中创建
      </p>
    );
  }

  return (
    <div className="flex" style={{ gap: 8, flexWrap: "wrap" }}>
      {tags.map((t) => (
        <button
          key={t.id}
          type="button"
          disabled={disabled}
          className={selected.includes(t.id) ? "btn btn-sm btn-primary" : "btn btn-sm"}
          onClick={() => toggle(t.id)}
        >
          {t.name}
        </button>
      ))}
      {selected.length > 0 && (
        <button type="button" className="btn btn-sm" disabled={disabled} onClick={() => onChange([])}>
          清空
        </button>
      )}
    </div>
  );
}

/** 标签 id → 名称 映射（列表展示用） */
export function tagNamesOf(tags: TagRow[], ids: string[] | undefined): string {
  if (!ids || ids.length === 0) return "";
  const map = new Map(tags.map((t) => [t.id, t.name]));
  return ids.map((id) => map.get(id) ?? "").filter(Boolean).join("、");
}
