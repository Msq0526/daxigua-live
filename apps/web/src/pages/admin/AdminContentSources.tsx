import { useCallback, useEffect, useState } from "react";
import Modal from "../../components/Modal";
import { ApiError, del, get, post, put } from "../../lib/api";

/**
 * 内容源管理（合并页）：🎬 影视点播 / 📺 外部直播源 / 🤖 TVBox 订阅 三 tab。
 * 由原 AdminVod（/admin/vod）与 ExternalSources（/external）迁入重做 UI：
 * 玻璃拟态卡片 + 弹窗表单 + 封面实时预览 + 接口错误友好中文提示。
 */

/** 接口错误 → 友好中文（修复 not_authenticated 等英文码裸露在表单里的问题） */
function friendlyError(e: unknown): string {
  if (e instanceof ApiError) {
    if (e.code === 401) return "登录态已过期，请重新登录";
    if (e.code === 403) return "暂无权限执行该操作（需管理员）";
    if (e.code === 404) return "数据不存在或已被删除";
    if (e.message === "网络错误") return "网络异常，请稍后重试";
    return e.message;
  }
  if (e instanceof Error && e.message) return e.message;
  return "操作失败，请稍后重试";
}

/** 复制到剪贴板；clipboard API 不可用时回落 execCommand */
async function copyText(text: string): Promise<boolean> {
  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch {
    try {
      const ta = document.createElement("textarea");
      ta.value = text;
      ta.style.position = "fixed";
      ta.style.opacity = "0";
      document.body.appendChild(ta);
      ta.select();
      const ok = document.execCommand("copy");
      document.body.removeChild(ta);
      return ok;
    } catch {
      return false;
    }
  }
}

/** 成功提示条：自动消失 */
function useFlash(): [string, (t: string) => void] {
  const [msg, setMsg] = useState("");
  const flash = useCallback((t: string) => {
    setMsg(t);
    window.setTimeout(() => setMsg(""), 2500);
  }, []);
  return [msg, flash];
}

/* ---------------- tab a) 影视点播 ---------------- */

interface VodRow {
  id: string;
  name: string;
  url: string;
  cover: string | null;
  category: string;
  sort: number;
  playCount: number;
}

interface VodFormState {
  id: string;
  name: string;
  url: string;
  cover: string;
  category: string;
  sort: string;
}

const VOD_EMPTY: VodFormState = { id: "", name: "", url: "", cover: "", category: "电视剧", sort: "0" };

function VodPanel() {
  const [rows, setRows] = useState<VodRow[]>([]);
  const [loading, setLoading] = useState(true);
  const [err, setErr] = useState("");
  const [flashMsg, flash] = useFlash();
  const [modalOpen, setModalOpen] = useState(false);
  const [editing, setEditing] = useState(false);
  const [form, setForm] = useState<VodFormState>(VOD_EMPTY);
  const [formErr, setFormErr] = useState("");
  const [coverBad, setCoverBad] = useState(false);
  const [busy, setBusy] = useState(false);

  const reload = useCallback(() => {
    setLoading(true);
    get<VodRow[]>("/admin/vod/list")
      .then((r) => {
        setRows(r);
        setErr("");
      })
      .catch((e: unknown) => setErr(friendlyError(e)))
      .finally(() => setLoading(false));
  }, []);

  useEffect(() => {
    reload();
  }, [reload]);

  const openCreate = () => {
    setEditing(false);
    setForm(VOD_EMPTY);
    setFormErr("");
    setCoverBad(false);
    setModalOpen(true);
  };

  const openEdit = (r: VodRow) => {
    setEditing(true);
    setForm({
      id: r.id,
      name: r.name,
      url: r.url,
      cover: r.cover ?? "",
      category: r.category,
      sort: String(r.sort),
    });
    setFormErr("");
    setCoverBad(false);
    setModalOpen(true);
  };

  const submit = async () => {
    if (busy) return;
    if (!form.name.trim()) {
      setFormErr("请填写影片名称");
      return;
    }
    if (!/^https?:\/\//i.test(form.url.trim())) {
      setFormErr("播放地址需以 http(s):// 开头");
      return;
    }
    setBusy(true);
    setFormErr("");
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
        flash("已保存修改");
      } else {
        await post("/admin/vod/create", body);
        flash("已添加影片");
      }
      setModalOpen(false);
      reload();
    } catch (e) {
      setFormErr(friendlyError(e));
    } finally {
      setBusy(false);
    }
  };

  const remove = async (r: VodRow) => {
    if (!window.confirm(`确认删除影片「${r.name}」？`)) return;
    try {
      await del("/admin/vod/delete", { id: r.id });
      flash("已删除");
      reload();
    } catch (e) {
      setErr(friendlyError(e));
    }
  };

  return (
    <div>
      {/* 说明条 */}
      <div
        className="card"
        style={{
          padding: "12px 18px",
          marginBottom: 16,
          display: "flex",
          alignItems: "center",
          gap: 10,
          borderLeft: "3px solid var(--accent)",
        }}
      >
        <span style={{ fontSize: 18 }}>🎬</span>
        <span className="small">
          点播影片库：用户在「影视」页选片观看，<strong>会员专享</strong>；播放地址仅会员观看时按需下发，
          播放量自动计入广场「热门影视」榜。
        </span>
      </div>

      <div className="flex between" style={{ marginBottom: 14, alignItems: "center" }}>
        <span className="badge">{loading ? "加载中…" : `${rows.length} 部影片`}</span>
        <button className="btn btn-primary" onClick={openCreate}>
          ＋ 新增影片
        </button>
      </div>

      {err && <div className="alert alert-error">{err}</div>}
      {flashMsg && <div className="alert alert-success">{flashMsg}</div>}

      {!loading && rows.length === 0 && !err ? (
        <div className="empty" style={{ padding: "48px 0" }}>
          <div style={{ fontSize: 40, marginBottom: 10 }}>🎞️</div>
          <p style={{ margin: 0 }}>暂无影片，点右上角「新增影片」添加第一条点播内容</p>
        </div>
      ) : (
        <div
          style={{
            display: "grid",
            gridTemplateColumns: "repeat(auto-fill, minmax(210px, 1fr))",
            gap: 14,
          }}
        >
          {rows.map((r) => (
            <div key={r.id} className="card" style={{ padding: 0, overflow: "hidden" }}>
              <div
                style={{
                  position: "relative",
                  aspectRatio: "16 / 9",
                  background: "rgba(0,0,0,.35)",
                  display: "flex",
                  alignItems: "center",
                  justifyContent: "center",
                }}
              >
                {r.cover ? (
                  <img
                    src={r.cover}
                    alt={r.name}
                    loading="lazy"
                    style={{ width: "100%", height: "100%", objectFit: "cover" }}
                    onError={(ev) => {
                      (ev.target as HTMLImageElement).style.display = "none";
                    }}
                  />
                ) : null}
                {!r.cover ? <span style={{ fontSize: 32 }}>🎞️</span> : null}
                <span
                  className="badge"
                  style={{ position: "absolute", top: 8, left: 8, background: "rgba(0,0,0,.6)" }}
                >
                  {r.category || "未分类"}
                </span>
                {r.playCount > 0 ? (
                  <span
                    className="badge"
                    style={{ position: "absolute", bottom: 8, right: 8, background: "rgba(0,0,0,.6)" }}
                  >
                    ▶ {r.playCount}
                  </span>
                ) : null}
              </div>
              <div style={{ padding: "12px 14px" }}>
                <div
                  style={{
                    fontWeight: 600,
                    fontSize: 14,
                    marginBottom: 6,
                    overflow: "hidden",
                    textOverflow: "ellipsis",
                    whiteSpace: "nowrap",
                  }}
                  title={r.name}
                >
                  {r.name}
                </div>
                <div className="flex between" style={{ alignItems: "center" }}>
                  <span className="muted small">排序 {r.sort}</span>
                  <span className="flex" style={{ gap: 6 }}>
                    <button className="btn btn-sm" onClick={() => openEdit(r)}>
                      编辑
                    </button>
                    <button className="btn btn-sm btn-danger" onClick={() => void remove(r)}>
                      删除
                    </button>
                  </span>
                </div>
              </div>
            </div>
          ))}
        </div>
      )}

      {modalOpen && (
        <Modal title={editing ? "编辑影片" : "新增影片"} onClose={() => setModalOpen(false)} width={480}>
          {formErr && <div className="alert alert-error">{formErr}</div>}
          <div className="field">
            <label>影片名称 *</label>
            <input
              className="input"
              value={form.name}
              maxLength={128}
              placeholder="如：Big Buck Bunny"
              onChange={(e) => setForm({ ...form, name: e.target.value })}
            />
          </div>
          <div className="field">
            <label>播放地址 *（https:// 开头的 m3u8 / mp4 直连源）</label>
            <input
              className="input"
              value={form.url}
              maxLength={512}
              placeholder="https://example.com/video.m3u8"
              onChange={(e) => setForm({ ...form, url: e.target.value })}
            />
          </div>
          <div className="field">
            <label>封面图 URL（可空，填入后实时预览）</label>
            <input
              className="input"
              value={form.cover}
              maxLength={512}
              placeholder="https://example.com/poster.jpg"
              onChange={(e) => {
                setForm({ ...form, cover: e.target.value });
                setCoverBad(false);
              }}
            />
            {form.cover.trim() ? (
              <div
                style={{
                  marginTop: 8,
                  aspectRatio: "16 / 9",
                  borderRadius: 10,
                  overflow: "hidden",
                  background: "rgba(0,0,0,.35)",
                  display: "flex",
                  alignItems: "center",
                  justifyContent: "center",
                }}
              >
                {coverBad ? (
                  <span className="muted small">封面无法加载，请检查 URL</span>
                ) : (
                  <img
                    src={form.cover.trim()}
                    alt="封面预览"
                    style={{ width: "100%", height: "100%", objectFit: "cover" }}
                    onError={() => setCoverBad(true)}
                  />
                )}
              </div>
            ) : null}
          </div>
          <div style={{ display: "flex", gap: 12 }}>
            <div className="field" style={{ flex: 1 }}>
              <label>分类</label>
              <input
                className="input"
                value={form.category}
                maxLength={32}
                placeholder="电视剧 / 电影 / 综艺…"
                onChange={(e) => setForm({ ...form, category: e.target.value })}
              />
            </div>
            <div className="field" style={{ width: 120 }}>
              <label>排序（小的在前）</label>
              <input
                className="input"
                type="number"
                value={form.sort}
                onChange={(e) => setForm({ ...form, sort: e.target.value })}
              />
            </div>
          </div>
          <div className="flex" style={{ gap: 10, marginTop: 4 }}>
            <button className="btn btn-primary" disabled={busy} onClick={() => void submit()}>
              {busy ? "保存中…" : editing ? "保存修改" : "添加"}
            </button>
            <button className="btn" onClick={() => setModalOpen(false)}>
              取消
            </button>
          </div>
        </Modal>
      )}
    </div>
  );
}

/* ---------------- tab b) 外部直播源（自动建房） ---------------- */

interface ExternalSource {
  id: string;
  roomId: string;
  sourceUrl: string;
  status: "pulling" | "stopped" | "error";
  createdAt: number;
  playbackUrl: string;
  whepUrl?: string;
  roomTitle?: string;
  roomStatus?: string;
}

const EXT_STATUS_TEXT: Record<ExternalSource["status"], string> = {
  pulling: "拉流中",
  stopped: "已停止",
  error: "异常",
};

function ExternalPanel() {
  const [sources, setSources] = useState<ExternalSource[]>([]);
  const [loading, setLoading] = useState(true);
  const [err, setErr] = useState("");
  const [flashMsg, flash] = useFlash();
  const [modalOpen, setModalOpen] = useState(false);
  const [name, setName] = useState("");
  const [sourceUrl, setSourceUrl] = useState("");
  const [consent, setConsent] = useState(false);
  const [formErr, setFormErr] = useState("");
  const [submitting, setSubmitting] = useState(false);

  const reload = useCallback(() => {
    get<ExternalSource[]>("/external/sources")
      .then((r) => {
        setSources(r);
        setErr("");
        setLoading(false);
      })
      .catch((e: unknown) => {
        setErr(friendlyError(e));
        setLoading(false);
      });
  }, []);

  useEffect(() => {
    reload();
  }, [reload]);

  const openCreate = () => {
    setName("");
    setSourceUrl("");
    setConsent(false);
    setFormErr("");
    setModalOpen(true);
  };

  const submit = async () => {
    if (submitting) return;
    if (!name.trim()) {
      setFormErr("请填写源名称（将作为直播间标题）");
      return;
    }
    if (!/^(https?|rtmps?):\/\//i.test(sourceUrl.trim())) {
      setFormErr("源地址需以 http(s):// 或 rtmp(s):// 开头");
      return;
    }
    if (!consent) {
      setFormErr("必须勾选「本人自愿上传自己的直播源」");
      return;
    }
    setSubmitting(true);
    setFormErr("");
    try {
      await post("/external/sources", { name: name.trim(), sourceUrl: sourceUrl.trim(), consent: true });
      flash("已添加并开始拉流，直播间已同步出现在直播广场");
      setModalOpen(false);
      reload();
    } catch (e) {
      setFormErr(friendlyError(e));
    } finally {
      setSubmitting(false);
    }
  };

  const stop = async (id: string) => {
    try {
      await post("/external/sources/stop", { id });
      flash("已停止拉流，对应直播间已下线");
      reload();
    } catch (e) {
      setErr(friendlyError(e));
    }
  };

  const copyUrl = async (text: string) => {
    const ok = await copyText(text);
    if (ok) flash("已复制");
  };

  return (
    <div>
      {/* 说明条 */}
      <div
        className="card"
        style={{
          padding: "12px 18px",
          marginBottom: 16,
          display: "flex",
          alignItems: "center",
          gap: 10,
          borderLeft: "3px solid var(--accent)",
        }}
      >
        <span style={{ fontSize: 18 }}>📺</span>
        <span className="small">
          填源名称与第三方直播流地址（RTMP / FLV / HLS），平台<strong>自动创建对应直播间</strong>并拉流——
          观众在<strong>直播广场</strong>直接看到该直播间；停止拉流即下线。
        </span>
      </div>

      <div className="flex between" style={{ marginBottom: 14, alignItems: "center" }}>
        <span className="badge">{loading ? "加载中…" : `${sources.length} 个直播源`}</span>
        <button className="btn btn-primary" onClick={openCreate}>
          ＋ 添加直播源
        </button>
      </div>

      {err && <div className="alert alert-error">{err}</div>}
      {flashMsg && <div className="alert alert-success">{flashMsg}</div>}

      {loading ? (
        <div className="empty">加载中…</div>
      ) : sources.length === 0 ? (
        <div className="empty" style={{ padding: "40px 0" }}>
          还没有直播源，点「添加直播源」创建第一个直播间
        </div>
      ) : (
        <div style={{ display: "grid", gap: 12 }}>
          {sources.map((s) => (
            <div key={s.id} className="card">
              <div
                className="flex between"
                style={{ gap: 12, flexWrap: "wrap", alignItems: "flex-start" }}
              >
                <div style={{ minWidth: 0, flex: 1 }}>
                  <div className="flex" style={{ gap: 8, alignItems: "center", marginBottom: 6, flexWrap: "wrap" }}>
                    {s.status === "pulling" ? (
                      <span className="badge badge-live">LIVE · {EXT_STATUS_TEXT[s.status]}</span>
                    ) : (
                      <span className={`badge ${s.status === "error" ? "badge-warn" : ""}`}>
                        {EXT_STATUS_TEXT[s.status]}
                      </span>
                    )}
                    <b style={{ fontSize: 14 }}>{s.roomTitle || "（房间已删除）"}</b>
                    <span className="muted small">
                      {s.roomStatus === "active" ? "直播中" : s.roomStatus === "connected" ? "连接中" : "未开播"}
                    </span>
                  </div>
                  <div className="small" style={{ wordBreak: "break-all" }}>
                    源地址：{s.sourceUrl}
                  </div>
                  <div className="small muted" style={{ wordBreak: "break-all", marginTop: 4 }}>
                    播放地址：{s.playbackUrl}
                    {s.whepUrl ? ` ｜ WHEP：${s.whepUrl}` : ""}
                  </div>
                </div>
                <div className="flex" style={{ gap: 8 }}>
                  <button className="btn btn-sm" onClick={() => void copyUrl(s.playbackUrl)}>
                    复制播放地址
                  </button>
                  {s.status === "pulling" && (
                    <button className="btn btn-sm btn-danger" onClick={() => void stop(s.id)}>
                      停止
                    </button>
                  )}
                </div>
              </div>
            </div>
          ))}
        </div>
      )}

      {modalOpen && (
        <Modal title="添加直播源（自动创建直播间）" onClose={() => setModalOpen(false)} width={480}>
          {formErr && <div className="alert alert-error">{formErr}</div>}
          <div className="field">
            <label>源名称 *（将作为直播间标题）</label>
            <input
              className="input"
              value={name}
              maxLength={120}
              placeholder="例如：星空体育台"
              onChange={(e) => setName(e.target.value)}
            />
          </div>
          <div className="field">
            <label>源地址 *（http(s):// 或 rtmp(s):// 的直播流）</label>
            <input
              className="input"
              value={sourceUrl}
              maxLength={512}
              placeholder="例如 https://example.com/live/stream.m3u8 或 rtmp://…"
              onChange={(e) => setSourceUrl(e.target.value)}
            />
          </div>
          <label
            className="small"
            style={{ display: "flex", alignItems: "center", gap: 8, marginBottom: 14 }}
          >
            <input
              type="checkbox"
              checked={consent}
              onChange={(e) => setConsent(e.target.checked)}
            />
            本人自愿上传自己的直播源（必勾）
          </label>
          <div className="flex" style={{ gap: 10 }}>
            <button
              className="btn btn-primary"
              disabled={submitting}
              onClick={() => void submit()}
            >
              {submitting ? "提交中…" : "添加并开始拉流"}
            </button>
            <button className="btn" onClick={() => setModalOpen(false)}>
              取消
            </button>
          </div>
        </Modal>
      )}
    </div>
  );
}

/* ---------------- tab c) TVBox 订阅源 ---------------- */

interface TvboxSubRow {
  id: string;
  name: string;
  subUrl: string;
  channelCount: number;
  createdBy: string | null;
  createdAt: number;
}

function TvboxPanel() {
  const [subs, setSubs] = useState<TvboxSubRow[]>([]);
  const [loading, setLoading] = useState(true);
  const [err, setErr] = useState("");
  const [flashMsg, flash] = useFlash();
  const [modalOpen, setModalOpen] = useState(false);
  const [name, setName] = useState("");
  const [subUrl, setSubUrl] = useState("");
  const [formErr, setFormErr] = useState("");
  const [submitting, setSubmitting] = useState(false);

  const reload = useCallback(() => {
    get<TvboxSubRow[]>("/tvbox/subs")
      .then((r) => {
        setSubs(r);
        setErr("");
        setLoading(false);
      })
      .catch((e: unknown) => {
        setErr(friendlyError(e));
        setLoading(false);
      });
  }, []);

  useEffect(() => {
    reload();
  }, [reload]);

  const openCreate = () => {
    setName("");
    setSubUrl("");
    setFormErr("");
    setModalOpen(true);
  };

  const submit = async () => {
    if (submitting) return;
    if (!name.trim()) {
      setFormErr("请填写订阅名称");
      return;
    }
    if (!/^https?:\/\//i.test(subUrl.trim())) {
      setFormErr("订阅地址需以 http(s):// 开头");
      return;
    }
    setSubmitting(true);
    setFormErr("");
    try {
      const r = await post<{ channelCount: number }>("/tvbox/subs", {
        name: name.trim(),
        subUrl: subUrl.trim(),
      });
      flash(`订阅成功：已导入 ${r.channelCount} 个频道到影视区`);
      setModalOpen(false);
      reload();
    } catch (e) {
      setFormErr(friendlyError(e));
    } finally {
      setSubmitting(false);
    }
  };

  const remove = async (s: TvboxSubRow) => {
    if (
      !window.confirm(
        `确认删除订阅「${s.name}」？其导入的 ${s.channelCount} 个频道直播间将一并删除。`,
      )
    )
      return;
    try {
      const r = await del<{ removedRooms: number }>("/tvbox/subs", { id: s.id });
      flash(`已删除订阅，连带移除 ${r.removedRooms} 个直播间`);
      reload();
    } catch (e) {
      setErr(friendlyError(e));
    }
  };

  return (
    <div>
      {/* 说明条 */}
      <div
        className="card"
        style={{
          padding: "12px 18px",
          marginBottom: 16,
          display: "flex",
          alignItems: "center",
          gap: 10,
          borderLeft: "3px solid var(--accent)",
        }}
      >
        <span style={{ fontSize: 18 }}>🤖</span>
        <span className="small">
          填 TVBox 订阅地址，服务端自动拉取解析（TXT / M3U / config.json 自动识别），
          每条频道<strong>自动创建一个直播间</strong>归入影视区；删除订阅时其生成的直播间一并删除。
        </span>
      </div>

      <div className="flex between" style={{ marginBottom: 14, alignItems: "center" }}>
        <span className="badge">{loading ? "加载中…" : `${subs.length} 个订阅源`}</span>
        <button className="btn btn-primary" onClick={openCreate}>
          ＋ 添加订阅源
        </button>
      </div>

      {err && <div className="alert alert-error">{err}</div>}
      {flashMsg && <div className="alert alert-success">{flashMsg}</div>}

      {loading ? (
        <div className="empty">加载中…</div>
      ) : subs.length === 0 ? (
        <div className="empty" style={{ padding: "40px 0" }}>
          还没有订阅源，点「添加订阅源」导入第一批频道
        </div>
      ) : (
        <div style={{ display: "grid", gap: 12 }}>
          {subs.map((s) => (
            <div key={s.id} className="card">
              <div
                className="flex between"
                style={{ gap: 12, flexWrap: "wrap", alignItems: "flex-start" }}
              >
                <div style={{ minWidth: 0, flex: 1 }}>
                  <div className="flex" style={{ gap: 8, alignItems: "center", marginBottom: 6, flexWrap: "wrap" }}>
                    <b style={{ fontSize: 14 }}>{s.name}</b>
                    <span className="badge badge-live">{s.channelCount} 个频道</span>
                    <span className="muted small">
                      {s.createdAt ? new Date(s.createdAt).toLocaleString("zh-CN", { hour12: false }) : "—"}
                    </span>
                  </div>
                  <div className="small muted" style={{ wordBreak: "break-all" }}>
                    {s.subUrl}
                  </div>
                </div>
                <button className="btn btn-sm btn-danger" onClick={() => void remove(s)}>
                  删除
                </button>
              </div>
            </div>
          ))}
        </div>
      )}

      {modalOpen && (
        <Modal title="添加 TVBox 订阅源" onClose={() => setModalOpen(false)} width={480}>
          {formErr && <div className="alert alert-error">{formErr}</div>}
          <div className="field">
            <label>订阅名称 *</label>
            <input
              className="input"
              value={name}
              maxLength={128}
              placeholder="例如：综合频道包"
              onChange={(e) => setName(e.target.value)}
            />
          </div>
          <div className="field">
            <label>订阅地址 *（http(s):// 的 TXT / M3U / config.json）</label>
            <input
              className="input"
              value={subUrl}
              maxLength={512}
              placeholder="例如 https://example.com/live.txt"
              onChange={(e) => setSubUrl(e.target.value)}
            />
          </div>
          <p className="muted small" style={{ margin: "0 0 14px" }}>
            提交后服务端立即拉取解析：TXT「名称,url」、M3U #EXTINF、config.json 三种格式自动识别，
            解析失败的行自动跳过；导入的频道将出现在直播广场影视区。
          </p>
          <div className="flex" style={{ gap: 10 }}>
            <button
              className="btn btn-primary"
              disabled={submitting}
              onClick={() => void submit()}
            >
              {submitting ? "拉取解析中…" : "添加订阅"}
            </button>
            <button className="btn" onClick={() => setModalOpen(false)}>
              取消
            </button>
          </div>
        </Modal>
      )}
    </div>
  );
}

/* ---------------- 合并页主体 ---------------- */

type TabKey = "vod" | "external" | "tvbox";

const TABS: { key: TabKey; label: string }[] = [
  { key: "vod", label: "🎬 影视点播" },
  { key: "external", label: "📺 外部直播源" },
  { key: "tvbox", label: "🤖 TVBox 订阅" },
];

export default function AdminContentSources() {
  const [tab, setTab] = useState<TabKey>("vod");

  return (
    <div>
      <h2>📦 内容源管理</h2>

      {/* 公共说明：三类内容源的区别 */}
      <div className="card" style={{ marginBottom: 18, padding: "14px 18px" }}>
        <p className="small" style={{ margin: 0, lineHeight: 1.9 }}>
          <strong>🎬 影视点播</strong>：管理员录入影片直连地址（m3u8/mp4），用户在「影视」页点播，会员专享，播放量计入热门榜；
          <strong>📺 外部直播源</strong>：填源名称与直播流地址（RTMP/FLV/HLS），平台自动创建直播间并拉流，出现在直播广场；
          <strong>🤖 TVBox 订阅</strong>：填订阅地址自动解析导入频道直播间（TXT/M3U/config.json），删除订阅时直播间一并删除。
        </p>
      </div>

      {/* tab 栏 */}
      <div className="flex" style={{ gap: 10, marginBottom: 18, flexWrap: "wrap" }}>
        {TABS.map((t) => (
          <button
            key={t.key}
            className={t.key === tab ? "btn btn-sm btn-primary" : "btn btn-sm"}
            onClick={() => setTab(t.key)}
          >
            {t.label}
          </button>
        ))}
      </div>

      {tab === "vod" && <VodPanel />}
      {tab === "external" && <ExternalPanel />}
      {tab === "tvbox" && <TvboxPanel />}
    </div>
  );
}
