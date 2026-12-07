import { useState } from "react";
import { get, post } from "../lib/api";

/** 标签（后端 /admin/tags list 投影；rooms / vod 是这个标签下的直播间数 / 视频数，公开列表没有） */
export interface TagRow {
  id: string;
  name: string;
  builtin: boolean;
  rooms?: number;
  vod?: number;
}

/**
 * 拉标签列表（admin 接口，带 builtin 标记；失败静默空列表不打断表单）。
 * 管理列表要 rooms.tags 权限：只有上传视频权限（content.upload）的管理员拿不到，退回登录即可见的公开列表，
 * 否则给他传视频时选不了标签。
 */
export async function fetchAdminTags(): Promise<TagRow[]> {
  try {
    return await get<TagRow[]>("/admin/tags/list");
  } catch {
    try {
      return (await get<TagRow[]>("/tags/list")).map((t) => ({ ...t, builtin: false }));
    } catch {
      return [];
    }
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
  /** 标签变化后回调（新建标签成功后父组件刷新标签列表） */
  onTagsChanged?: (tags: TagRow[]) => void;
  /** 是否显示"新建标签"输入（默认 true） */
  allowCreate?: boolean;
}

/**
 * 所属标签多选（可多选也可不选）：点选/取消 chip + 就地新建标签。
 * 添加源时可直接在输入框里新建标签并自动勾选（用户拍板：标签全动态，不预置固定标签）。
 */
export default function TagPicker({
  selected,
  onChange,
  tags,
  disabled,
  onTagsChanged,
  allowCreate = true,
}: Props) {
  const [newName, setNewName] = useState("");
  const [creating, setCreating] = useState(false);
  const [createErr, setCreateErr] = useState("");

  const toggle = (id: string) => {
    if (disabled) return;
    onChange(selected.includes(id) ? selected.filter((x) => x !== id) : [...selected, id]);
  };

  const create = async () => {
    if (disabled || creating) return;
    const name = newName.trim();
    if (!name) {
      setCreateErr("请输入标签名");
      return;
    }
    setCreating(true);
    setCreateErr("");
    try {
      const row = await post<TagRow>("/admin/tags/create", { name });
      setNewName("");
      // 自动勾选新标签
      if (!selected.includes(row.id)) onChange([...selected, row.id]);
      // 通知父组件刷新标签列表
      if (onTagsChanged) {
        const fresh = await get<TagRow[]>("/admin/tags/list");
        onTagsChanged(fresh);
      }
      // 无回调时什么都不做（父组件刷新即可看到新标签）
    } catch {
      setCreateErr("创建失败，标签名可能已存在");
    } finally {
      setCreating(false);
    }
  };

  return (
    <div>
      {/* 已选 + 可选 chips */}
      {tags.length === 0 ? (
        <p className="muted small" style={{ margin: "6px 0 8px" }}>
          暂无标签，可在下方输入名称直接新建
        </p>
      ) : (
        <div className="flex" style={{ gap: 8, flexWrap: "wrap", marginBottom: 8 }}>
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
      )}

      {/* 就地新建标签 */}
      {allowCreate && (
        <div className="flex" style={{ gap: 8, alignItems: "center" }}>
          <input
            className="input"
            style={{ width: 180 }}
            value={newName}
            maxLength={64}
            placeholder="新标签名称，如：纪录片"
            disabled={disabled}
            onChange={(e) => {
              setNewName(e.target.value);
              setCreateErr("");
            }}
            onKeyDown={(e) => {
              if (e.key === "Enter") void create();
            }}
          />
          <button
            type="button"
            className="btn btn-sm"
            disabled={disabled || creating}
            onClick={() => void create()}
          >
            {creating ? "创建中…" : "＋ 新建标签"}
          </button>
        </div>
      )}
      {createErr && <p className="small" style={{ color: "var(--danger)", margin: "6px 0 0" }}>{createErr}</p>}
    </div>
  );
}

/** 标签 id → 名称 映射（列表展示用） */
export function tagNamesOf(tags: TagRow[], ids: string[] | undefined): string {
  if (!ids || ids.length === 0) return "";
  const map = new Map(tags.map((t) => [t.id, t.name]));
  return ids.map((id) => map.get(id) ?? "").filter(Boolean).join("、");
}
