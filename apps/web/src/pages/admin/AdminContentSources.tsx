import { useCallback, useEffect, useState } from "react";
import { Link } from "react-router-dom";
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

/* ---------------- tab b) 外部直播源 ---------------- */

interface AdminRoom {
  id: string;
  title: string;
  status: string;
  banned: number;
}

interface ExternalSource {
  id: string;
  roomId: string;
  sourceUrl: string;
  status: "pulling" | "stopped" | "error";
  createdAt: number;
  playbackUrl: string;
  whepUrl?: string;
}

const EXT_STATUS_TEXT: Record<ExternalSource["status"], string> = {
  pulling: "拉流中",
  stopped: "已停止",
  error: "异常",
};

function ExternalPanel() {
  const [rooms, setRooms] = useState<AdminRoom[]>([]);
  const [roomId, setRoomId] = useState("");
  const [sources, setSources] = useState<ExternalSource[]>([]);
  const [loading, setLoading] = useState(true);
  const [err, setErr] = useState("");
  const [flashMsg, flash] = useFlash();
  const [modalOpen, setModalOpen] = useState(false);
  const [formRoomId, setFormRoomId] = useState("");
  const [sourceUrl, setSourceUrl] = useState("");
  const [consent, setConsent] = useState(false);
  const [formErr, setFormErr] = useState("");
  const [submitting, setSubmitting] = useState(false);

  useEffect(() => {
    get<AdminRoom[]>("/admin/rooms")
      .then((list) => {
        setRooms(list);
        if (list.length > 0) setRoomId((cur) => cur || list[0].id);
        setLoading(false);
      })
      .catch((e: unknown) => {
        setErr(friendlyError(e));
        setLoading(false);
      });
  }, []);

  const loadSources = useCallback((rid: string) => {
    if (!rid) {
      setSources([]);
      return;
    }
    get<ExternalSource[]>(`/external/sources?roomId=${encodeURIComponent(rid)}`)
      .then((r) => {
        setSources(r);
        setErr("");
      })
      .catch((e: unknown) => setErr(friendlyError(e)));
  }, []);

  useEffect(() => {
    loadSources(roomId);
  }, [roomId, loadSources]);

  const openCreate = () => {
    setFormRoomId(roomId || rooms[0]?.id || "");
    setSourceUrl("");
    setConsent(false);
    setFormErr("");
    setModalOpen(true);
  };

  const submit = async () => {
    if (submitting) return;
    if (!formRoomId) {
      setFormErr("请选择要绑定直播流的房间");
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
      await post("/external/sources", { roomId: formRoomId, sourceUrl: sourceUrl.trim(), consent: true });
      flash("已开始拉流，观众稍后可在直播广场看到该房间");
      setModalOpen(false);
      setRoomId(formRoomId);
      loadSources(formRoomId);
    } catch (e) {
      setFormErr(friendlyError(e));
    } finally {
      setSubmitting(false);
    }
  };

  const stop = async (id: string) => {
    try {
      await post("/external/sources/stop", { id });
      flash("已停止拉流");
      loadSources(roomId);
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
          填第三方直播流地址（RTMP / FLV / HLS）绑定到房间，平台自动拉流——观众在<strong>直播广场</strong>
          直接看到该直播间。
        </span>
      </div>

      <div className="flex between" style={{ marginBottom: 14, alignItems: "center", gap: 12, flexWrap: "wrap" }}>
        <div className="flex" style={{ gap: 10, alignItems: "center" }}>
          <span className="small" style={{ color: "var(--text-dim)" }}>查看房间</span>
          <select
            className="input"
            style={{ width: 280 }}
            value={roomId}
            onChange={(e) => setRoomId(e.target.value)}
          >
            {rooms.map((r) => (
              <option key={r.id} value={r.id}>
                {r.title}
                {r.banned ? "（已封禁）" : r.status === "active" ? "（直播中）" : ""}
              </option>
            ))}
            {rooms.length === 0 ? <option value="">（暂无房间）</option> : null}
          </select>
        </div>
        <button className="btn btn-primary" onClick={openCreate} disabled={rooms.length === 0}>
          ＋ 添加直播源
        </button>
      </div>

      {err && <div className="alert alert-error">{err}</div>}
      {flashMsg && <div className="alert alert-success">{flashMsg}</div>}

      {loading ? (
        <div className="empty">加载中…</div>
      ) : rooms.length === 0 ? (
        <div className="empty" style={{ padding: "40px 0" }}>
          平台还没有任何房间，无法绑定外部直播源
        </div>
      ) : sources.length === 0 ? (
        <div className="empty" style={{ padding: "40px 0" }}>
          该房间还没有绑定直播源，点「添加直播源」试试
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
                  <div className="flex" style={{ gap: 8, alignItems: "center", marginBottom: 6 }}>
                    {s.status === "pulling" ? (
                      <span className="badge badge-live">LIVE · {EXT_STATUS_TEXT[s.status]}</span>
                    ) : (
                      <span className={`badge ${s.status === "error" ? "badge-warn" : ""}`}>
                        {EXT_STATUS_TEXT[s.status]}
                      </span>
                    )}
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
        <Modal title="添加外部直播源" onClose={() => setModalOpen(false)} width={480}>
          {formErr && <div className="alert alert-error">{formErr}</div>}
          <div className="field">
            <label>绑定房间 *</label>
            <select
              className="input"
              value={formRoomId}
              onChange={(e) => setFormRoomId(e.target.value)}
            >
              {rooms.map((r) => (
                <option key={r.id} value={r.id}>
                  {r.title}
                  {r.banned ? "（已封禁）" : ""}
                </option>
              ))}
            </select>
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
              {submitting ? "提交中…" : "开始拉流"}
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

/* ---------------- tab c) TVBox 订阅 ---------------- */

interface TvboxMyUrl {
  token: string;
  expiresAt: number;
  txtUrl: string;
  m3uUrl: string;
  configUrl: string;
  member: boolean;
}

interface ConfigEntry {
  key: string;
  url: string;
  desc: string;
}

function TvboxPanel() {
  const [myUrl, setMyUrl] = useState<TvboxMyUrl | null>(null);
  const [err, setErr] = useState("");
  const [qrs, setQrs] = useState<string[]>(["", "", ""]);
  const [copied, setCopied] = useState("");
  const [flashMsg, flash] = useFlash();

  useEffect(() => {
    get<TvboxMyUrl>("/tvbox/my-url")
      .then((r) => {
        setMyUrl(r);
        setErr("");
      })
      .catch((e: unknown) => setErr(friendlyError(e)));
  }, []);

  // 三个配置地址各生成一枚二维码（白底，手机/电视扫码直接填源）
  useEffect(() => {
    if (!myUrl) return;
    let alive = true;
    const urls = [myUrl.txtUrl, myUrl.m3uUrl, myUrl.configUrl];
    void Promise.all(
      urls.map((u) =>
        import("qrcode")
          .then((QR) => QR.toDataURL(u, { width: 220, margin: 1 }))
          .catch(() => ""),
      ),
    ).then((list) => {
      if (alive) setQrs(list);
    });
    return () => {
      alive = false;
    };
  }, [myUrl]);

  const entries: ConfigEntry[] = myUrl
    ? [
        { key: "live.txt", url: myUrl.txtUrl, desc: "TVBox 直播源 txt 格式，兼容大多数壳" },
        { key: "live.m3u", url: myUrl.m3uUrl, desc: "M3U 格式，OK影视 / 影视仓通用" },
        { key: "config.json", url: myUrl.configUrl, desc: "TVBox 完整配置（填一个地址全配好）" },
      ]
    : [];

  const onCopy = async (key: string, url: string) => {
    const ok = await copyText(url);
    if (ok) {
      setCopied(key);
      flash("已复制订阅地址");
      window.setTimeout(() => setCopied(""), 1500);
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
          TVBox 订阅<strong>无需添加任何内容</strong>：房间开播即自动成为频道，下播自动消失；
          会员用个人专属订阅地址在 TVBox / OK影视 壳上观看全部在播频道。
        </span>
      </div>

      {err && <div className="alert alert-error">{err}</div>}
      {flashMsg && <div className="alert alert-success">{flashMsg}</div>}

      {!myUrl && !err ? <div className="empty">正在获取订阅地址…</div> : null}

      {myUrl && !myUrl.member ? (
        <div className="alert alert-warn">
          当前账号会员未生效——TVBox 订阅地址需会员才可拉取（壳上会提示「订阅失败」）。
          会员说明见「电视频道」页（<Link to="/tv">/tv</Link>）。
        </div>
      ) : null}

      {myUrl && myUrl.member ? (
        <>
          <p className="muted small" style={{ margin: "0 0 14px" }}>
            以下三个地址任选其一填入 TVBox 壳即可，扫码免手输。地址含个人会员 token（30 天有效，到期
            {myUrl.expiresAt
              ? new Date(myUrl.expiresAt).toLocaleString("zh-CN", { hour12: false })
              : "—"}
            ），请勿外传；过期后回到本页重新复制即可（自动续期）。
          </p>
          <div className="grid grid-3">
            {entries.map((entry, i) => (
              <div className="card" key={entry.key} style={{ padding: 18 }}>
                <div className="flex between" style={{ alignItems: "center" }}>
                  <span className="badge badge-live">{entry.key}</span>
                  <button className="btn btn-sm" onClick={() => void onCopy(entry.key, entry.url)}>
                    {copied === entry.key ? "✅ 已复制" : "复制"}
                  </button>
                </div>
                <p
                  className="small"
                  style={{ margin: "12px 0", wordBreak: "break-all", userSelect: "all" }}
                >
                  {entry.url}
                </p>
                <p className="muted small" style={{ margin: "0 0 14px" }}>
                  {entry.desc}
                </p>
                <div
                  style={{
                    background: "#fff",
                    borderRadius: 10,
                    padding: 10,
                    width: 200,
                    height: 200,
                    margin: "0 auto",
                  }}
                >
                  {qrs[i] ? (
                    <img
                      src={qrs[i]}
                      alt={`${entry.key} 二维码`}
                      width={180}
                      height={180}
                      style={{ display: "block" }}
                    />
                  ) : (
                    <div
                      style={{
                        width: 180,
                        height: 180,
                        display: "flex",
                        alignItems: "center",
                        justifyContent: "center",
                        color: "#999",
                        fontSize: 13,
                      }}
                    >
                      生成中…
                    </div>
                  )}
                </div>
              </div>
            ))}
          </div>
          <p className="muted small" style={{ margin: "14px 0 0" }}>
            频道 = 当前在播的公开房间（密码房/私密房不进订阅）。手机/电视端接入步骤见
            <Link to="/tv">「电视频道」页</Link>的接入指南。
          </p>
        </>
      ) : null}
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
          <strong>📺 外部直播源</strong>：填第三方直播流地址（RTMP/FLV/HLS）绑定到房间自动拉流，成为一个直播间，出现在直播广场；
          <strong>🤖 TVBox 订阅</strong>：无需添加——开播的房间自动生成电视频道，会员凭个人订阅地址在 TVBox 壳观看。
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
