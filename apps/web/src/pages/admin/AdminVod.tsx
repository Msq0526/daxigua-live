import { useCallback, useEffect, useState } from "react";
import { del, get, post, put } from "../../lib/api";

/** 管理端行：管理员可见 url */
interface VodRow {
  id: string;
  name: string;
  url: string;
  cover: string | null;
  category: string;
  sort: number;
}

interface FormState {
  id: string;
  name: string;
  url: string;
  cover: string;
  category: string;
  sort: string;
}

const EMPTY: FormState = { id: "", name: "", url: "", cover: "", category: "电视剧", sort: "0" };

export default function AdminVod() {
  const [rows, setRows] = useState<VodRow[]>([]);
  const [form, setForm] = useState<FormState>(EMPTY);
  const [editing, setEditing] = useState(false);
  const [err, setErr] = useState("");
  const [msg, setMsg] = useState("");
  const [busy, setBusy] = useState(false);

  const reload = useCallback(() => {
    get<VodRow[]>("/admin/vod/list")
      .then(setRows)
      .catch((e: unknown) => setErr(e instanceof Error ? e.message : "加载失败"));
  }, []);

  useEffect(() => {
    reload();
  }, [reload]);

  const flash = (t: string) => {
    setMsg(t);
    setTimeout(() => setMsg(""), 2500);
  };

  const submit = async () => {
    if (busy) return;
    setErr("");
    setBusy(true);
    const body = {
      name: form.name.trim(),
      url: form.url.trim(),
      cover: form.cover.trim() || undefined,
      category: form.category.trim() || "电视剧",
      sort: Number(form.sort) || 0,
    };
    try {
      if (editing) {
        await put("/admin/vod/update", { id: form.id, ...body });
        flash("已保存");
      } else {
        await post("/admin/vod/create", body);
        flash("已添加");
      }
      setForm(EMPTY);
      setEditing(false);
      reload();
    } catch (e) {
      setErr(e instanceof Error ? e.message : "操作失败");
    } finally {
      setBusy(false);
    }
  };

  const edit = (r: VodRow) => {
    setEditing(true);
    setForm({
      id: r.id,
      name: r.name,
      url: r.url,
      cover: r.cover ?? "",
      category: r.category,
      sort: String(r.sort),
    });
    window.scrollTo({ top: 0, behavior: "smooth" });
  };

  const remove = async (r: VodRow) => {
    if (!window.confirm(`确认删除「${r.name}」？`)) return;
    try {
      await del("/admin/vod/delete", { id: r.id });
      flash("已删除");
      if (editing && form.id === r.id) {
        setEditing(false);
        setForm(EMPTY);
      }
      reload();
    } catch (e) {
      setErr(e instanceof Error ? e.message : "删除失败");
    }
  };

  return (
    <div>
      <h2>🎬 影视源管理</h2>
      <p className="muted">直连源（m3u8 / mp4），用户侧仅展示卡片，地址仅会员按需下发</p>

      <div className="card" style={{ maxWidth: 640, marginBottom: 20 }}>
        <h3 style={{ marginTop: 0 }}>{editing ? "编辑影视源" : "新增影视源"}</h3>
        <div style={{ display: "grid", gap: 10 }}>
          <label>
            名称 *
            <input
              value={form.name}
              onChange={(e) => setForm({ ...form, name: e.target.value })}
              placeholder="如：Big Buck Bunny"
              maxLength={128}
            />
          </label>
          <label>
            播放地址 *（https:// 开头的 m3u8 或 mp4）
            <input
              value={form.url}
              onChange={(e) => setForm({ ...form, url: e.target.value })}
              placeholder="https://example.com/video.m3u8"
              maxLength={512}
            />
          </label>
          <label>
            封面图 URL（可空）
            <input
              value={form.cover}
              onChange={(e) => setForm({ ...form, cover: e.target.value })}
              placeholder="https://example.com/poster.jpg"
              maxLength={512}
            />
          </label>
          <div style={{ display: "flex", gap: 10 }}>
            <label style={{ flex: 1 }}>
              分类
              <input
                value={form.category}
                onChange={(e) => setForm({ ...form, category: e.target.value })}
                placeholder="电视剧 / 电影 / 综艺…"
                maxLength={32}
              />
            </label>
            <label style={{ width: 120 }}>
              排序（小的在前）
              <input
                type="number"
                value={form.sort}
                onChange={(e) => setForm({ ...form, sort: e.target.value })}
              />
            </label>
          </div>
          <div style={{ display: "flex", gap: 10 }}>
            <button className="btn btn-primary" disabled={busy} onClick={() => void submit()}>
              {editing ? "保存修改" : "添加"}
            </button>
            {editing ? (
              <button
                className="btn"
                onClick={() => {
                  setEditing(false);
                  setForm(EMPTY);
                }}
              >
                取消编辑
              </button>
            ) : null}
          </div>
        </div>
        {err ? <p style={{ color: "#dc2626", marginBottom: 0 }}>{err}</p> : null}
        {msg ? <p style={{ color: "#16a34a", marginBottom: 0 }}>{msg}</p> : null}
      </div>

      <table className="table">
        <thead>
          <tr>
            <th>排序</th>
            <th>名称</th>
            <th>分类</th>
            <th>地址</th>
            <th>操作</th>
          </tr>
        </thead>
        <tbody>
          {rows.map((r) => (
            <tr key={r.id}>
              <td>{r.sort}</td>
              <td>{r.name}</td>
              <td>{r.category}</td>
              <td style={{ maxWidth: 260, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }} title={r.url}>
                {r.url}
              </td>
              <td>
                <button className="btn btn-sm" onClick={() => edit(r)}>
                  编辑
                </button>{" "}
                <button className="btn btn-sm btn-danger" onClick={() => void remove(r)}>
                  删除
                </button>
              </td>
            </tr>
          ))}
          {rows.length === 0 ? (
            <tr>
              <td colSpan={5} className="muted">
                暂无影视源
              </td>
            </tr>
          ) : null}
        </tbody>
      </table>
    </div>
  );
}
