import { useCallback, useEffect, useRef, useState } from "react";
import Modal from "../../components/Modal";
import BiliImportPanel from "../../components/BiliImportPanel";
import DouyinManualPanel from "../../components/DouyinManualPanel";
import TagPicker, { fetchAdminTags, tagNamesOf, type TagRow } from "../../components/TagPicker";
import { ApiError, del, get, post, put, uploadJsonImport, uploadMultipart } from "../../lib/api";

/**
 * 内容源管理（合并页）：🔗 直链内容（影视点播 + 外部直播源 合并）/ 🤖 TVBox 订阅 两 tab。
 * 直链内容 = 管理员填「名称+直链地址」的内容源，类型二选一：
 *   - 🎬 点播（mp4/m3u8 影片）：走 vod_sources，用户「影视」页观看，会员门禁不变
 *   - 🔴 直播（实时流）：走 external 自动建 redirect 房 + ffmpeg 拉流，弹幕/礼物封锁不变
 * 列表统一展示两类内容，类型 badge 区分；删除/编辑分别路由到 vod/external 既有接口。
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

/* ---------------- tab a) 直链内容（点播 + 直播 合并） ---------------- */

/** 点播行（vod_sources 投影，管理员可见 url + 所属标签） */
interface VodRow {
  id: string;
  name: string;
  url: string;
  cover: string | null;
  category: string;
  sort: number;
  playCount: number;
  tagIds?: string[];
}

/** 直播源行（external_sources 投影，附房间信息 + 所属标签） */
interface LiveRow {
  id: string;
  roomId: string;
  sourceUrl: string;
  status: "pulling" | "stopped" | "error";
  createdAt: number;
  playbackUrl: string;
  whepUrl?: string;
  roomTitle?: string;
  roomStatus?: string;
  tagIds?: string[];
}

type DirectKind = "vod" | "live";

/** 统一列表项：两类内容合并为同构视图 */
interface DirectItem {
  kind: DirectKind;
  id: string;
  name: string;
  url: string;
  cover: string | null;
  /** 点播：分类；直播：— */
  category: string;
  /** 点播：排序/播放量；直播：— */
  sort: number;
  playCount: number;
  /** 所属标签（两处接口都已下发 tagIds） */
  tagIds?: string[];
  /** 直播专用 */
  status?: LiveRow["status"];
  playbackUrl?: string;
  roomStatus?: string;
  createdAt?: number;
}

const LIVE_STATUS_TEXT: Record<LiveRow["status"], string> = {
  pulling: "拉流中",
  stopped: "已停止",
  error: "异常",
};

interface DirectFormState {
  id: string;
  kind: DirectKind;
  name: string;
  url: string;
  cover: string;
  category: string;
  sort: string;
  consent: boolean;
  /** 所属标签（可多选可不选） */
  tagIds: string[];
}

const DIRECT_EMPTY: DirectFormState = {
  id: "",
  kind: "vod",
  name: "",
  url: "",
  cover: "",
  category: "电视剧",
  sort: "0",
  consent: false,
  tagIds: [],
};

function DirectLinksPanel({ tags: tagList, onTagsChanged }: { tags: TagRow[]; onTagsChanged?: (tags: TagRow[]) => void }) {
  const [rows, setRows] = useState<VodRow[]>([]);
  const [lives, setLives] = useState<LiveRow[]>([]);
  const [loading, setLoading] = useState(true);
  const [err, setErr] = useState("");
  const [flashMsg, flash] = useFlash();
  const [modalOpen, setModalOpen] = useState(false);
  const [editing, setEditing] = useState(false);
  const [form, setForm] = useState<DirectFormState>(DIRECT_EMPTY);
  const [formErr, setFormErr] = useState("");
  const [coverBad, setCoverBad] = useState(false);
  const [busy, setBusy] = useState(false);
  // 批量删除（仅直播源行可勾选；点播走各自单删）
  const [selectedLiveIds, setSelectedLiveIds] = useState<string[]>([]);
  const [batchConfirmOpen, setBatchConfirmOpen] = useState(false);
  const [batchBusy, setBatchBusy] = useState(false);

  const reload = useCallback(() => {
    setLoading(true);
    // 两类内容并行拉取，前端合并（vod/external 后端接口保留不动）
    Promise.all([
      get<VodRow[]>("/admin/vod/list"),
      get<LiveRow[]>("/external/sources"),
    ])
      .then(([v, l]) => {
        setRows(v);
        setLives(l);
        setErr("");
      })
      .catch((e: unknown) => setErr(friendlyError(e)))
      .finally(() => setLoading(false));
  }, []);

  useEffect(() => {
    reload();
  }, [reload]);

  const openCreate = (kind: DirectKind) => {
    setEditing(false);
    setForm({ ...DIRECT_EMPTY, kind });
    setFormErr("");
    setCoverBad(false);
    setModalOpen(true);
  };

  const openEdit = (item: DirectItem) => {
    setEditing(true);
    if (item.kind === "vod") {
      setForm({
        id: item.id,
        kind: "vod",
        name: item.name,
        url: item.url,
        cover: item.cover ?? "",
        category: item.category,
        sort: String(item.sort),
        consent: false,
        tagIds: item.tagIds ?? [],
      });
    } else {
      setForm({
        id: item.id,
        kind: "live",
        name: item.name,
        url: item.url,
        cover: "",
        category: "",
        sort: "0",
        consent: true,
        tagIds: item.tagIds ?? [],
      });
    }
    setFormErr("");
    setCoverBad(false);
    setModalOpen(true);
  };

  const submit = async () => {
    if (busy) return;
    if (!form.name.trim()) {
      setFormErr("请填写内容名称");
      return;
    }
    const urlOk = /^(https?|rtmps?):\/\//i.test(form.url.trim());
    if (!urlOk) {
      setFormErr("直链地址需以 http(s):// 或 rtmp(s):// 开头");
      return;
    }
    if (form.kind === "live" && !form.consent) {
      setFormErr("直播类型必须勾选「本人自愿上传自己的直播源」");
      return;
    }
    setBusy(true);
    setFormErr("");
    try {
      if (form.kind === "vod") {
        const body = {
          name: form.name.trim(),
          url: form.url.trim(),
          cover: form.cover.trim() || undefined,
          category: form.category.trim() || "电视剧",
          sort: Number(form.sort) || 0,
          tagIds: form.tagIds,
        };
        if (editing) {
          await put("/admin/vod/update", { id: form.id, ...body });
          flash("已保存修改");
        } else {
          await post("/admin/vod/create", body);
          flash("已添加点播内容（影视页可见）");
        }
      } else {
        const body = { name: form.name.trim(), sourceUrl: form.url.trim(), consent: true, tagIds: form.tagIds };
        if (editing) {
          await put("/external/sources", { id: form.id, ...body });
          flash("已保存修改");
        } else {
          await post("/external/sources", body);
          flash("已添加直播源，直播间已同步出现在直播广场");
        }
      }
      setModalOpen(false);
      reload();
    } catch (e) {
      setFormErr(friendlyError(e));
    } finally {
      setBusy(false);
    }
  };

  const remove = async (item: DirectItem) => {
    if (!window.confirm(`确认删除${item.kind === "vod" ? "点播内容" : "直播源"}「${item.name}」？`)) return;
    try {
      if (item.kind === "vod") {
        await del("/admin/vod/delete", { id: item.id });
        flash("已删除点播内容");
      } else {
        await del("/external/sources", { id: item.id });
        flash("已删除直播源（ffmpeg 已终止，直播间已删除）");
      }
      reload();
    } catch (e) {
      setErr(friendlyError(e));
    }
  };

  const stopLive = async (id: string) => {
    try {
      await post("/external/sources/stop", { id });
      flash("已停止拉流，对应直播间已下线");
      reload();
    } catch (e) {
      setErr(friendlyError(e));
    }
  };

  /** 勾选/取消勾选一条直播源（批量删除用） */
  const toggleLiveSelect = (id: string, checked: boolean) => {
    setSelectedLiveIds((prev) =>
      checked ? [...new Set([...prev, id])] : prev.filter((x) => x !== id),
    );
  };

  /** 批量删除已勾选直播源：二次确认（Modal）→ DELETE /external/sources/batch */
  const submitBatchDelete = async () => {
    if (batchBusy || selectedLiveIds.length === 0) return;
    setBatchBusy(true);
    try {
      const r = await del<{ ok: boolean; removed: number; removedRooms: number }>(
        "/external/sources/batch",
        { ids: selectedLiveIds },
      );
      flash(`已批量删除 ${r.removed} 个直播源（连带删除 ${r.removedRooms} 个直播间）`);
      setSelectedLiveIds([]);
      setBatchConfirmOpen(false);
      reload();
    } catch (e) {
      setErr(friendlyError(e));
      setBatchConfirmOpen(false);
    } finally {
      setBatchBusy(false);
    }
  };

  /** 直播源当前实际存活 id 集合：删除后 reload 会清掉失效勾选 */
  const liveIdSet = new Set(lives.map((s) => s.id));
  const validSelected = selectedLiveIds.filter((id) => liveIdSet.has(id));

  const copyUrl = async (text: string) => {
    const ok = await copyText(text);
    if (ok) flash("已复制");
  };

  /** 统一列表（点播 + 直播同构，按创建时间倒序） */
  const items: DirectItem[] = [
    ...rows.map<DirectItem>((r) => ({
      kind: "vod",
      id: r.id,
      name: r.name,
      url: r.url,
      cover: r.cover,
      category: r.category,
      sort: r.sort,
      playCount: r.playCount,
      tagIds: r.tagIds ?? [],
    })),
    ...lives.map<DirectItem>((s) => ({
      kind: "live",
      id: s.id,
      name: s.roomTitle || s.id,
      url: s.sourceUrl,
      cover: null,
      category: "",
      sort: 0,
      playCount: 0,
      tagIds: s.tagIds ?? [],
      status: s.status,
      playbackUrl: s.playbackUrl,
      roomStatus: s.roomStatus,
      createdAt: s.createdAt,
    })),
  ];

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
        <span style={{ fontSize: 18 }}>🔗</span>
        <span className="small">
          管理员填<strong>名称 + 直链地址</strong>即可上架内容，类型二选一：<strong>🎬 点播</strong>（mp4/m3u8
          影片，用户「影视」页观看，<strong>会员专享</strong>）；<strong>🔴 直播</strong>（实时流，平台自动建直播间并拉流，出现在
          <strong>直播广场</strong>，弹幕/礼物封锁不变）。
        </span>
      </div>

      <div className="flex between" style={{ marginBottom: 14, alignItems: "center", flexWrap: "wrap", gap: 8 }}>
        <span className="badge">{loading ? "加载中…" : `${items.length} 条直链内容（${rows.length} 点播 / ${lives.length} 直播）`}</span>
        <span className="flex" style={{ gap: 8 }}>
          {lives.length > 0 && (
            <button
              className="btn"
              onClick={() =>
                setSelectedLiveIds((prev) =>
                  prev.length === lives.length ? [] : lives.map((s) => s.id),
                )
              }
              title={validSelected.length === lives.length ? "清空勾选" : "勾选全部直播源"}
            >
              {validSelected.length === lives.length ? "清空全选" : "全选"}
            </button>
          )}
          {validSelected.length > 0 && (
            <button
              className="btn btn-danger"
              disabled={batchBusy}
              onClick={() => setBatchConfirmOpen(true)}
            >
              批量删除（{validSelected.length}）
            </button>
          )}
          <button className="btn btn-primary" onClick={() => openCreate("vod")}>
            ＋ 新增点播
          </button>
          <button className="btn btn-primary" onClick={() => openCreate("live")}>
            ＋ 新增直播
          </button>
        </span>
      </div>

      {err && <div className="alert alert-error">{err}</div>}
      {flashMsg && <div className="alert alert-success">{flashMsg}</div>}

      {!loading && items.length === 0 && !err ? (
        <div className="empty" style={{ padding: "48px 0" }}>
          <div style={{ fontSize: 40, marginBottom: 10 }}>🔗</div>
          <p style={{ margin: 0 }}>暂无直链内容，点右上角「新增点播」或「新增直播」添加第一条</p>
        </div>
      ) : (
        <div style={{ display: "grid", gap: 12 }}>
          {items.map((item) => (
            <div key={`${item.kind}_${item.id}`} className="card">
              <div
                className="flex between"
                style={{ gap: 12, flexWrap: "wrap", alignItems: "flex-start" }}
              >
                <div style={{ minWidth: 0, flex: 1, display: "flex", gap: 10 }}>
                  {/* 批量删除勾选：仅直播源行（点播走单删） */}
                  {item.kind === "live" && (
                    <input
                      type="checkbox"
                      aria-label={`勾选直播源 ${item.name}`}
                      style={{ marginTop: 3, flexShrink: 0 }}
                      checked={selectedLiveIds.includes(item.id)}
                      onChange={(e) => toggleLiveSelect(item.id, e.target.checked)}
                    />
                  )}
                  <div style={{ minWidth: 0 }}>
                    <div className="flex" style={{ gap: 8, alignItems: "center", marginBottom: 6, flexWrap: "wrap" }}>
                      {item.kind === "vod" ? (
                        <span className="badge">🎬 点播</span>
                      ) : (
                        <span className={item.status === "pulling" ? "badge badge-live" : "badge"}>
                          🔴 直播{item.status ? ` · ${LIVE_STATUS_TEXT[item.status]}` : ""}
                        </span>
                      )}
                      <b style={{ fontSize: 14 }}>{item.name}</b>
                      {item.tagIds && item.tagIds.length > 0 && (
                        <span className="muted small">🏷 {tagNamesOf(tagList, item.tagIds)}</span>
                      )}
                      {item.kind === "vod" ? (
                        <>
                          <span className="muted small">{item.category || "未分类"}</span>
                          {item.playCount > 0 ? <span className="muted small">▶ {item.playCount}</span> : null}
                        </>
                      ) : (
                        <span className="muted small">
                          {item.roomStatus === "active" ? "直播中" : item.roomStatus === "connected" ? "连接中" : "未开播"}
                        </span>
                      )}
                    </div>
                    <div className="small" style={{ wordBreak: "break-all" }}>
                      直链：{item.url}
                    </div>
                    {item.kind === "live" && item.playbackUrl ? (
                      <div className="small muted" style={{ wordBreak: "break-all", marginTop: 4 }}>
                        播放地址：{item.playbackUrl}
                      </div>
                    ) : null}
                  </div>
                </div>
                <div className="flex" style={{ gap: 8 }}>
                  {item.kind === "live" ? (
                    <>
                      {item.playbackUrl ? (
                        <button className="btn btn-sm" onClick={() => void copyUrl(item.playbackUrl!)}>
                          复制播放地址
                        </button>
                      ) : null}
                      {item.status === "pulling" ? (
                        <button className="btn btn-sm btn-danger" onClick={() => void stopLive(item.id)}>
                          停止
                        </button>
                      ) : null}
                    </>
                  ) : null}
                  <button className="btn btn-sm" onClick={() => openEdit(item)}>
                    编辑
                  </button>
                  <button className="btn btn-sm btn-danger" onClick={() => void remove(item)}>
                    删除
                  </button>
                </div>
              </div>
            </div>
          ))}
        </div>
      )}

      {modalOpen && (
        <Modal
          title={editing ? "编辑直链内容" : form.kind === "vod" ? "新增点播内容" : "新增直播源"}
          onClose={() => setModalOpen(false)}
          width={480}
        >
          {formErr && <div className="alert alert-error">{formErr}</div>}

          {/* 类型选择：点播 / 直播 */}
          <div className="field">
            <label>内容类型 *</label>
            <div className="flex" style={{ gap: 8 }}>
              {(["vod", "live"] as DirectKind[]).map((k) => (
                <button
                  key={k}
                  type="button"
                  className={form.kind === k ? "btn btn-sm btn-primary" : "btn btn-sm"}
                  onClick={() => setForm({ ...form, kind: k, consent: k === "live" ? form.consent : false })}
                >
                  {k === "vod" ? "🎬 点播（mp4/m3u8）" : "🔴 直播（实时流）"}
                </button>
              ))}
            </div>
            <p className="muted small" style={{ margin: "6px 0 0" }}>
              {form.kind === "vod"
                ? "点播影片：用户在「影视」页观看，会员专享，播放量计入热门榜。"
                : "直播源：平台自动创建直播间并拉流，出现在直播广场；弹幕/礼物封锁不变。"}
            </p>
          </div>

          <div className="field">
            <label>内容名称 *{form.kind === "live" ? "（将作为直播间标题）" : ""}</label>
            <input
              className="input"
              value={form.name}
              maxLength={form.kind === "live" ? 120 : 128}
              placeholder={form.kind === "vod" ? "如：Big Buck Bunny" : "如：星空体育台"}
              onChange={(e) => setForm({ ...form, name: e.target.value })}
            />
          </div>

          <div className="field">
            <label>
              直链地址 *（{form.kind === "vod" ? "https:// 开头的 m3u8 / mp4" : "http(s):// 或 rtmp(s):// 的实时流"}）
            </label>
            <input
              className="input"
              value={form.url}
              maxLength={512}
              placeholder={form.kind === "vod" ? "https://example.com/video.m3u8" : "https://example.com/live/stream.m3u8"}
              onChange={(e) => setForm({ ...form, url: e.target.value })}
            />
            <p className="muted small" style={{ margin: "6px 0 0" }}>
              保存前服务端会先探测该地址（5 秒超时）：不可达将拒绝添加并提示。
            </p>
          </div>

          {/* 所属标签：可多选可不选 */}
          <div className="field">
            <label>所属标签（可多选，可不选）</label>
            <TagPicker
              tags={tagList}
              selected={form.tagIds}
              onChange={(ids) => setForm({ ...form, tagIds: ids })}
              disabled={busy}
              onTagsChanged={onTagsChanged}
            />
          </div>

          {/* 封面：仅点播可用（直播源无封面字段） */}
          {form.kind === "vod" && (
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
          )}

          {/* 授权勾选：仅直播必勾 */}
          {form.kind === "live" && (
            <label
              className="small"
              style={{ display: "flex", alignItems: "center", gap: 8, marginBottom: 14 }}
            >
              <input
                type="checkbox"
                checked={form.consent}
                onChange={(e) => setForm({ ...form, consent: e.target.checked })}
              />
              本人自愿上传自己的直播源（直播类型必勾）
            </label>
          )}

          {/* 分类/排序：仅点播 */}
          {form.kind === "vod" && (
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
          )}

          <div className="flex" style={{ gap: 10, marginTop: 4 }}>
            <button className="btn btn-primary" disabled={busy} onClick={() => void submit()}>
              {busy ? "保存中…" : editing ? "保存修改" : form.kind === "vod" ? "添加点播" : "添加并开始拉流"}
            </button>
            <button className="btn" onClick={() => setModalOpen(false)}>
              取消
            </button>
          </div>
        </Modal>
      )}

      {/* 批量删除二次确认弹窗 */}
      {batchConfirmOpen && (
        <Modal title="确认批量删除" onClose={() => setBatchConfirmOpen(false)} width={420}>
          <p style={{ margin: "0 0 12px", lineHeight: 1.8 }}>
            确认删除已勾选的 <strong>{validSelected.length} 个直播源</strong>？
          </p>
          <p className="muted small" style={{ margin: "0 0 16px", lineHeight: 1.8 }}>
            将终止对应 ffmpeg 拉流进程，并<strong>连带删除各自自动创建的直播间</strong>（广场不再展示），
            操作写入审计日志，不可恢复。
          </p>
          <div className="flex" style={{ gap: 10 }}>
            <button className="btn btn-danger" disabled={batchBusy} onClick={() => void submitBatchDelete()}>
              {batchBusy ? "删除中…" : `确认删除 ${validSelected.length} 个`}
            </button>
            <button className="btn" onClick={() => setBatchConfirmOpen(false)}>
              取消
            </button>
          </div>
        </Modal>
      )}
    </div>
  );
}

/* ---------------- tab b) TVBox 订阅源 ---------------- */

/** 添加订阅弹窗的两种导入方式 */
type TvboxImportMode = "url" | "json" | "txt";

/** 20MB 上限，与后端 import-json / import-txt 校验一致 */
const TVBOX_JSON_MAX_BYTES = 20 * 1024 * 1024;

/** 最多同时选 4 个文件，与后端 maxCount 4 一致 */
const TVBOX_MAX_FILES = 4;

/** 前端轻校验结果：选中文件后 json.parse 一次 + 顶层结构预判 */
interface JsonProbeResult {
  ok: boolean;
  hint: string;
  count?: number;
  /** 文件结构分类（用于逐文件卡片展示） */
  kind?: "iptv_array" | "iptv_results_obj" | "streams" | "unknown";
}

/** 带原文件引用的逐文件预判结果 */
interface JsonFileCard {
  file: File;
  probe: JsonProbeResult;
}

/** json.parse 一次并预判顶层结构（纯函数，便于测试） */
function probeTvboxJson(text: string): JsonProbeResult {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return { ok: false, kind: "unknown", hint: "不是合法的 JSON 文件，请检查文件内容（应为测活脚本输出的 results.json / streams.json）" };
  }
  if (Array.isArray(parsed)) {
    const n = parsed.length;
    return {
      ok: n > 0,
      kind: "iptv_array",
      count: n,
      hint: n > 0 ? `IPTV 测活结果：${n} 条 URL` : "JSON 数组为空，没有可导入的 URL",
    };
  }
  if (parsed && typeof parsed === "object") {
    const o = parsed as Record<string, unknown>;
    if (Array.isArray(o.streams)) {
      const n = (o.streams as unknown[]).length;
      return {
        ok: n > 0,
        kind: "streams",
        count: n,
        hint: `平台测活结果：${n} 条流（streams）`,
      };
    }
    if (Array.isArray(o.results)) {
      const n = (o.results as unknown[]).length;
      return {
        ok: n > 0,
        kind: "iptv_results_obj",
        count: n,
        hint: `IPTV 测活结果：${n} 条 URL（results）`,
      };
    }
    // 顶层是 url→{l1/kind} 键值（测活 results.json 的标准形态）：按可枚举 URL 数计
    const entries = Object.entries(o).filter(([k]) => /^https?:\/\//i.test(k));
    if (entries.length > 0) {
      return {
        ok: true,
        kind: "iptv_results_obj",
        count: entries.length,
        hint: `IPTV 测活结果：${entries.length} 条 URL`,
      };
    }
    return {
      ok: false,
      kind: "unknown",
      hint: "JSON 合法，但未识别出已知结构（需要顶层数组，或包含 streams / results 数组 / url 键值的对象）",
    };
  }
  return { ok: false, kind: "unknown", hint: "JSON 顶层既不是数组也不是对象，无法识别测活结果结构" };
}

/**
 * multipart 组包：file + name + tagIds（同时给逗号合并与重复字段两种形态，后端任选其一解析）。
 * 上传走 lib 的 uploadJsonImport（XHR，带上传进度；Content-Type 由浏览器自动生成 boundary）。
 */
function buildJsonImportForm(files: File[], name: string, tagIds: string[]): FormData {
  const fd = new FormData();
  // 多文件：全部挂 file 字段（后端 maxCount 4，自动配对 streams/results 并合并解析）
  for (const f of files) fd.append("file", f);
  fd.append("name", name);
  if (tagIds.length > 0) {
    fd.append("tagIds", tagIds.join(","));
    for (const id of tagIds) fd.append("tagIds", id);
  }
  return fd;
}

/** POST /tvbox/import-txt 响应（parsed/alive/dead 为服务端探活统计；imported/skipped 为别名兜底） */
interface TvboxTxtImportResult {
  imported?: number;
  skipped?: number;
  duplicated?: number;
  channelCount?: number;
  parsed?: number;
  alive?: number;
  dead?: number;
}

/** TXT 导入 multipart 组包：file(txt,可多选≤4) + name + tagIds，形态与 JSON 组包一致 */
function buildTxtImportForm(files: File[], name: string, tagIds: string[]): FormData {
  const fd = new FormData();
  for (const f of files) fd.append("file", f);
  fd.append("name", name);
  if (tagIds.length > 0) {
    fd.append("tagIds", tagIds.join(","));
    for (const id of tagIds) fd.append("tagIds", id);
  }
  return fd;
}

interface TvboxSubRow {
  id: string;
  name: string;
  subUrl: string;
  channelCount: number;
  createdBy: string | null;
  createdAt: number;
}

function TvboxPanel({ tags: tagList, onTagsChanged }: { tags: TagRow[]; onTagsChanged?: (tags: TagRow[]) => void }) {
  const [subs, setSubs] = useState<TvboxSubRow[]>([]);
  const [loading, setLoading] = useState(true);
  const [err, setErr] = useState("");
  const [flashMsg, flash] = useFlash();
  const [modalOpen, setModalOpen] = useState(false);
  const [name, setName] = useState("");
  const [subUrl, setSubUrl] = useState("");
  const [tagIds, setTagIds] = useState<string[]>([]);
  const [formErr, setFormErr] = useState("");
  const [submitting, setSubmitting] = useState(false);
  // 「📁 本地 JSON 导入」模式状态（与「📡 订阅地址」共用 name/tagIds/submitting）
  const [importMode, setImportMode] = useState<TvboxImportMode>("url");
  const [jsonCards, setJsonCards] = useState<JsonFileCard[]>([]);
  const [jsonProbe, setJsonProbe] = useState<JsonProbeResult | null>(null);
  const [uploadPct, setUploadPct] = useState<number | null>(null);
  const [jsonDragging, setJsonDragging] = useState(false);
  const fileInputRef = useRef<HTMLInputElement>(null);
  // 「📄 TXT 导入」模式状态：txt 不做内容预判（服务端探活），卡片只存文件名+大小
  const [txtCards, setTxtCards] = useState<File[]>([]);
  const [txtDragging, setTxtDragging] = useState(false);
  const txtInputRef = useRef<HTMLInputElement>(null);
  // 批量勾选删除
  const [selectedIds, setSelectedIds] = useState<string[]>([]);
  const [batchConfirmOpen, setBatchConfirmOpen] = useState(false);
  const [batchBusy, setBatchBusy] = useState(false);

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
    setTagIds([]);
    setFormErr("");
    setImportMode("url");
    setJsonCards([]);
    setJsonProbe(null);
    setUploadPct(null);
    setTxtCards([]);
    setModalOpen(true);
  };

  /** 「📁 本地 JSON 导入」：选择文件（支持多选）后逐文件预判（能识别的进列表，识别不了的单独标红可删） */
  const onPickJsonFiles = (files: FileList | undefined | null) => {
    if (!files || files.length === 0) return;
    const incoming = Array.from(files).slice(0, 4);
    // 追加去重（同名文件跳过）；总数不超 4；单文件超 20MB 直接剔除并提示
    const usable: File[] = [];
    const tooBig: string[] = [];
    for (const f of incoming) {
      if (f.size > TVBOX_JSON_MAX_BYTES) {
        tooBig.push(`${f.name} (${(f.size / 1024 / 1024).toFixed(1)} MB)`);
        continue;
      }
      usable.push(f);
    }
    const merged = [...jsonCards.filter((old) => !usable.some((n) => n.name === old.file.name)).map((c) => c.file)];
    for (const f of usable) {
      if (merged.length >= 4) break;
      if (merged.some((m) => m.name === f.name)) continue;
      merged.push(f);
    }
    if (tooBig.length > 0) {
      setFormErr(`已跳过超过 20MB 的文件：${tooBig.join("、")}`);
    }
    Promise.all(
      merged.map(async (f): Promise<JsonFileCard> => {
        try {
          const text = await f.text();
          return { file: f, probe: probeTvboxJson(text) };
        } catch {
          return { file: f, probe: { ok: false, kind: "unknown", hint: "读取文件失败" } };
        }
      }),
    )
      .then((cards) => {
        setJsonCards(cards);
        const bad = cards.filter((c) => !c.probe.ok);
        const total = cards.reduce((s, c) => s + (c.probe.count ?? 0), 0);
        setJsonProbe({
          ok: bad.length < cards.length, // 只要有一个能识别就可导入
          count: total,
          hint:
            cards.length > 1
              ? `已选 ${cards.length} 个文件，共 ${total} 条候选源`
              : cards[0]?.probe.hint ?? "",
        });
        if (bad.length === cards.length) {
          setFormErr(bad[0]?.probe.hint ?? "没有可识别的测活结果文件");
        } else if (bad.length > 0) {
          setFormErr(`已忽略 ${bad.length} 个无法识别的文件（${bad.map((c) => c.file.name).join("、")}），其余可正常导入`);
        } else {
          setFormErr("");
        }
      })
      .catch(() => {
        setJsonCards([]);
        setJsonProbe(null);
        setFormErr("读取文件失败，请重试");
      });
  };

  /** 删除一张已选文件卡片 */
  const removeJsonCard = (idx: number) => {
    const next = jsonCards.filter((_, i) => i !== idx);
    setJsonCards(next);
    if (next.length === 0) {
      setJsonProbe(null);
      setFormErr("");
    } else {
      const total = next.reduce((s, c) => s + (c.probe.count ?? 0), 0);
      setJsonProbe({
        ok: next.some((c) => c.probe.ok),
        count: total,
        hint: next.length > 1 ? `已选 ${next.length} 个文件，共 ${total} 条候选源` : next[0]?.probe.hint ?? "",
      });
      setFormErr("");
    }
  };

  /** 拖拽区 drop */
  const onJsonDrop = (e: React.DragEvent<HTMLDivElement>) => {
    e.preventDefault();
    setJsonDragging(false);
    if (e.dataTransfer.files && e.dataTransfer.files.length > 0) {
      onPickJsonFiles(e.dataTransfer.files);
    }
  };

  /** 「📄 TXT 导入」：选择文件（多选，≤4 个）后合并进卡片列表；txt 不做内容预判，交服务端探活 */
  const onPickTxtFiles = (files: FileList | undefined | null) => {
    if (!files || files.length === 0) return;
    const incoming = Array.from(files);
    const tooBig: string[] = [];
    const usable: File[] = [];
    for (const f of incoming) {
      if (f.size > TVBOX_JSON_MAX_BYTES) {
        tooBig.push(`${f.name} (${(f.size / 1024 / 1024).toFixed(1)} MB)`);
        continue;
      }
      usable.push(f);
    }
    setTxtCards((prev) => {
      const merged = prev.slice();
      for (const f of usable) {
        if (merged.length >= TVBOX_MAX_FILES) break;
        if (merged.some((m) => m.name === f.name)) continue;
        merged.push(f);
      }
      const overflow = usable.length + prev.length - TVBOX_MAX_FILES;
      if (overflow > 0) {
        setFormErr(`最多同时导入 ${TVBOX_MAX_FILES} 个文件，已忽略多出的 ${overflow} 个`);
      } else if (tooBig.length > 0) {
        setFormErr(`已跳过超过 20MB 的文件：${tooBig.join("、")}`);
      } else {
        setFormErr("");
      }
      return merged;
    });
  };

  /** 删除一张已选 TXT 文件卡片 */
  const removeTxtCard = (idx: number) => {
    setTxtCards((prev) => prev.filter((_, i) => i !== idx));
    setFormErr("");
  };

  /** TXT 拖拽区 drop */
  const onTxtDrop = (e: React.DragEvent<HTMLDivElement>) => {
    e.preventDefault();
    setTxtDragging(false);
    if (e.dataTransfer.files && e.dataTransfer.files.length > 0) {
      onPickTxtFiles(e.dataTransfer.files);
    }
  };

  const submit = async () => {
    if (submitting) return;
    if (!name.trim()) {
      setFormErr("请填写订阅名称");
      return;
    }
    if (importMode === "url") {
      if (!/^https?:\/\//i.test(subUrl.trim())) {
        setFormErr("订阅地址需以 http(s):// 开头");
        return;
      }
    } else if (importMode === "json") {
      if (jsonCards.length === 0) {
        setFormErr("请先选择测活结果 JSON 文件（results.json / streams.json，可多选）");
        return;
      }
      if (jsonProbe && !jsonProbe.ok) {
        setFormErr(jsonProbe.hint);
        return;
      }
    } else {
      if (txtCards.length === 0) {
        setFormErr("请先选择 TXT 文件（TVBox txt / m3u 清单，可多选，≤4 个）");
        return;
      }
    }
    setSubmitting(true);
    setFormErr("");
    setUploadPct(0);
    try {
      if (importMode === "url") {
        const r = await post<{
          channelCount: number;
          imported: number;
          skipped: number;
          duplicated: number;
        }>("/tvbox/subs", {
          name: name.trim(),
          subUrl: subUrl.trim(),
          tagIds,
        });
        const skippedNote = r.skipped > 0 ? `，跳过 ${r.skipped} 条不可达` : "";
        const dupNote =
          r.duplicated > 0 ? `，去重合并 ${r.duplicated} 条重复频道` : "";
        flash(`订阅成功：导入 ${r.imported} 条${skippedNote}${dupNote}`);
        setModalOpen(false);
        reload();
      } else if (importMode === "txt") {
        if (txtCards.length === 0) {
          // 前置校验已拦截，此处仅兜底
          setFormErr("请先选择 TXT 文件（TVBox txt / m3u 清单，可多选，≤4 个）");
          return;
        }
        // txt 不做内容预判（服务端逐条探活），全部已选文件直接提交
        const r = await uploadMultipart<TvboxTxtImportResult>(
          "/tvbox/import-txt",
          buildTxtImportForm(txtCards, name.trim(), tagIds),
          (pct) => {
            setUploadPct(pct);
          },
        );
        const imported = typeof r.alive === "number" ? r.alive : (r.imported ?? 0);
        const skipped = typeof r.dead === "number" ? r.dead : (r.skipped ?? 0);
        const duplicated = r.duplicated ?? 0;
        const skippedNote = skipped > 0 ? `/跳过 ${skipped} 条无效` : "";
        const dupNote = duplicated > 0 ? `/去重 ${duplicated} 条` : "";
        flash(`导入成功：导入 ${imported} 条(探活通过)${skippedNote}${dupNote}`);
        setModalOpen(false);
        reload();
      } else {
        if (jsonCards.length === 0) {
          // 前置校验已拦截，此处仅兜底类型窄化
          setFormErr("请先选择测活结果 JSON 文件（results.json / streams.json，可多选）");
          return;
        }
        // 只提交能识别的文件（无法识别的卡片在 UI 单独标红可删，这里再兜底过滤）
        const okFiles = jsonCards.filter((c) => c.probe.ok).map((c) => c.file);
        const r = await uploadJsonImport(
          "/tvbox/import-json",
          buildJsonImportForm(okFiles.length > 0 ? okFiles : jsonCards.map((c) => c.file), name.trim(), tagIds),
          (pct) => {
            setUploadPct(pct);
          },
        );
        if (r && typeof r.taskId === "string" && r.taskId) {
          // 异步任务：与后端 import 协议一致——立即提示已提交，进度由服务端后台跑
          flash(`文件已上传，导入任务已提交（task ${r.taskId.slice(0, 8)}…），完成后频道将出现在列表`);
        } else {
          const imported = r && typeof r.imported === "number" ? r.imported : 0;
          const skipped = r && typeof r.skipped === "number" ? r.skipped : 0;
          const duplicated = r && typeof r.duplicated === "number" ? r.duplicated : 0;
          const skippedNote = skipped > 0 ? `，跳过 ${skipped} 条不可达` : "";
          const dupNote = duplicated > 0 ? `，去重合并 ${duplicated} 条重复频道` : "";
          flash(`导入成功：导入 ${imported} 条${skippedNote}${dupNote}`);
        }
        setModalOpen(false);
        reload();
      }
    } catch (e) {
      setFormErr(friendlyError(e));
    } finally {
      setSubmitting(false);
      setUploadPct(null);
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

  /** 勾选/取消勾选一条订阅（批量删除用） */
  const toggleSelect = (id: string, checked: boolean) => {
    setSelectedIds((prev) =>
      checked ? [...new Set([...prev, id])] : prev.filter((x) => x !== id),
    );
  };

  /** 批量删除已勾选订阅：二次确认（Modal）→ DELETE /tvbox/subs/batch */
  const submitBatchDelete = async () => {
    if (batchBusy || selectedIds.length === 0) return;
    setBatchBusy(true);
    try {
      const r = await del<{ ok: boolean; removed: number; removedRooms: number }>(
        "/tvbox/subs/batch",
        { ids: selectedIds },
      );
      flash(
        `已批量删除 ${r.removed} 个订阅，连带移除 ${r.removedRooms} 个频道直播间`,
      );
      setSelectedIds([]);
      setBatchConfirmOpen(false);
      reload();
    } catch (e) {
      setErr(friendlyError(e));
      setBatchConfirmOpen(false);
    } finally {
      setBatchBusy(false);
    }
  };

  /** 勾选总数/预计删房数（确认弹窗展示用） */
  const selectedSubs = subs.filter((s) => selectedIds.includes(s.id));
  const selectedRoomCount = selectedSubs.reduce((acc, s) => acc + (s.channelCount || 0), 0);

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
          📁 也可上传本地测活结果 JSON（支持直播源测活脚本输出的 results.json / streams.json），自动导入存活源。
          另有 📄 TXT 模式支持 TVBox txt / m3u 清单（服务端逐条探活，只导活的）。
        </span>
      </div>

      <div className="flex between" style={{ marginBottom: 14, alignItems: "center", flexWrap: "wrap", gap: 8 }}>
        <span className="badge">{loading ? "加载中…" : `${subs.length} 个订阅源`}</span>
        <span className="flex" style={{ gap: 8 }}>
          {selectedIds.filter((id) => subs.some((s) => s.id === id)).length > 0 && (
            <button
              className="btn btn-danger"
              disabled={batchBusy}
              onClick={() => setBatchConfirmOpen(true)}
            >
              批量删除（{selectedIds.filter((id) => subs.some((s) => s.id === id)).length}）
            </button>
          )}
          <button className="btn btn-primary" onClick={openCreate}>
            ＋ 添加订阅源
          </button>
        </span>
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
                <div style={{ minWidth: 0, flex: 1, display: "flex", gap: 10 }}>
                  <input
                    type="checkbox"
                    aria-label={`勾选订阅 ${s.name}`}
                    style={{ marginTop: 3, flexShrink: 0 }}
                    checked={selectedIds.includes(s.id)}
                    onChange={(e) => toggleSelect(s.id, e.target.checked)}
                  />
                  <div style={{ minWidth: 0 }}>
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
                </div>
                <button className="btn btn-sm btn-danger" onClick={() => void remove(s)}>
                  删除
                </button>
              </div>
            </div>
          ))}
        </div>
      )}

      {/* 批量删除二次确认弹窗 */}
      {batchConfirmOpen && (
        <Modal title="确认批量删除订阅" onClose={() => setBatchConfirmOpen(false)} width={420}>
          <p style={{ margin: "0 0 12px", lineHeight: 1.8 }}>
            确认删除已勾选的 <strong>{selectedSubs.length} 个订阅</strong>？
          </p>
          <p className="muted small" style={{ margin: "0 0 16px", lineHeight: 1.8 }}>
            其导入的约 <strong>{selectedRoomCount} 个频道直播间</strong>将一并删除（广场/影视区不再展示），
            操作写入审计日志，不可恢复。
          </p>
          <div className="flex" style={{ gap: 10 }}>
            <button className="btn btn-danger" disabled={batchBusy} onClick={() => void submitBatchDelete()}>
              {batchBusy ? "删除中…" : `确认删除 ${selectedSubs.length} 个订阅`}
            </button>
            <button className="btn" onClick={() => setBatchConfirmOpen(false)}>
              取消
            </button>
          </div>
        </Modal>
      )}

      {modalOpen && (
        <Modal title="添加 TVBox 订阅源" onClose={() => setModalOpen(false)} width={480}>
          {formErr && <div className="alert alert-error">{formErr}</div>}

          {/* 导入方式切换：📡 订阅地址 / 📁 本地 JSON 导入 / 📄 TXT 导入 */}
          <div className="field">
            <label>导入方式</label>
            <div className="flex" style={{ gap: 8, flexWrap: "wrap" }}>
              <button
                type="button"
                className={importMode === "url" ? "btn btn-sm btn-primary" : "btn btn-sm"}
                disabled={submitting}
                onClick={() => {
                  setImportMode("url");
                  setFormErr("");
                }}
              >
                📡 订阅地址
              </button>
              <button
                type="button"
                className={importMode === "json" ? "btn btn-sm btn-primary" : "btn btn-sm"}
                disabled={submitting}
                onClick={() => {
                  setImportMode("json");
                  setFormErr("");
                }}
              >
                📁 JSON 文件
              </button>
              <button
                type="button"
                className={importMode === "txt" ? "btn btn-sm btn-primary" : "btn btn-sm"}
                disabled={submitting}
                onClick={() => {
                  setImportMode("txt");
                  setFormErr("");
                }}
              >
                📄 TXT 文件
              </button>
            </div>
          </div>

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

          {importMode === "url" ? (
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
          ) : importMode === "txt" ? (
            <div className="field">
              <label>TXT 清单文件 *（TVBox txt / m3u，可多选 ≤4 个，单文件 ≤20MB）</label>
              <div
                style={{
                  border: `1px dashed ${txtDragging ? "var(--accent)" : "var(--border)"}`,
                  borderRadius: 10,
                  padding: "18px 14px",
                  textAlign: "center",
                  background: txtDragging ? "rgba(127,127,127,.12)" : "transparent",
                  cursor: submitting ? "not-allowed" : "pointer",
                }}
                onClick={() => {
                  if (!submitting) txtInputRef.current?.click();
                }}
                onDragOver={(e) => {
                  e.preventDefault();
                  if (!submitting) setTxtDragging(true);
                }}
                onDragLeave={() => setTxtDragging(false)}
                onDrop={onTxtDrop}
              >
                {txtCards.length > 0 ? (
                  <div style={{ display: "grid", gap: 8 }}>
                    {txtCards.map((f, i) => (
                      <div
                        key={`${f.name}_${i}`}
                        style={{
                          display: "flex",
                          alignItems: "center",
                          gap: 10,
                          padding: "10px 12px",
                          borderRadius: 12,
                          border: "1px solid rgba(var(--fg-rgb),0.12)",
                          background: "rgba(var(--fg-rgb),0.04)",
                        }}
                      >
                        <span style={{ fontSize: 20, flexShrink: 0 }}>📄</span>
                        <div style={{ minWidth: 0, flex: 1, textAlign: "left" }}>
                          <div style={{ display: "flex", gap: 8, alignItems: "center", flexWrap: "wrap" }}>
                            <b style={{ fontSize: 13 }}>{f.name}</b>
                            <span className="muted small">{(f.size / 1024).toFixed(0)} KB</span>
                          </div>
                          <div className="muted small" style={{ marginTop: 2 }}>
                            提交后由服务端解析并逐条探活
                          </div>
                        </div>
                        <button
                          className="btn btn-sm"
                          aria-label={`移除 ${f.name}`}
                          title="移除此文件"
                          disabled={submitting}
                          onClick={() => removeTxtCard(i)}
                          style={{ flexShrink: 0, width: 28, height: 28, padding: 0, borderRadius: 8 }}
                        >
                          🗑
                        </button>
                      </div>
                    ))}
                    <div
                      className="muted small"
                      style={{ textAlign: "center", cursor: submitting ? "not-allowed" : "pointer", padding: "6px 0" }}
                      onClick={() => {
                        if (!submitting) txtInputRef.current?.click();
                      }}
                    >
                      ＋ 继续添加文件（最多 4 个）
                    </div>
                  </div>
                ) : (
                  <>
                    <div style={{ fontSize: 22 }}>📄</div>
                    <div className="small" style={{ marginTop: 4 }}>
                      点击选择或拖拽 TXT 文件到此处（可多选）
                    </div>
                    <div className="muted small" style={{ marginTop: 2 }}>
                      支持 TVBox「分类,#genre#」清单 / m3u / 纯 URL 列表，服务端自动识别并探活
                    </div>
                  </>
                )}
              </div>
              {/* 原生 file input：accept 限定 .txt/.m3u；点击拖拽区触发 */}
              <input
                ref={txtInputRef}
                type="file"
                accept=".txt,.m3u,.m3u8,text/plain"
                multiple
                style={{ display: "none" }}
                disabled={submitting}
                onChange={(e) => {
                  onPickTxtFiles(e.target.files);
                  e.target.value = "";
                }}
              />
            </div>
          ) : (
            <div className="field">
              <label>测活结果 JSON 文件 *（results.json / streams.json，≤20MB）</label>
              <div
                style={{
                  border: `1px dashed ${jsonDragging ? "var(--accent)" : "var(--border)"}`,
                  borderRadius: 10,
                  padding: "18px 14px",
                  textAlign: "center",
                  background: jsonDragging ? "rgba(127,127,127,.12)" : "transparent",
                  cursor: submitting ? "not-allowed" : "pointer",
                }}
                onClick={() => {
                  if (!submitting) fileInputRef.current?.click();
                }}
                onDragOver={(e) => {
                  e.preventDefault();
                  if (!submitting) setJsonDragging(true);
                }}
                onDragLeave={() => setJsonDragging(false)}
                onDrop={onJsonDrop}
              >
                {jsonCards.length > 0 ? (
                  <div style={{ display: "grid", gap: 8 }}>
                    {jsonCards.map((c, i) => (
                      <div
                        key={`${c.file.name}_${i}`}
                        style={{
                          display: "flex",
                          alignItems: "center",
                          gap: 10,
                          padding: "10px 12px",
                          borderRadius: 12,
                          border: `1px solid ${c.probe.ok ? "rgba(var(--fg-rgb),0.12)" : "rgba(239,68,68,0.45)"}`,
                          background: c.probe.ok ? "rgba(var(--fg-rgb),0.04)" : "rgba(239,68,68,0.08)",
                        }}
                      >
                        <span style={{ fontSize: 20, flexShrink: 0 }}>
                          {c.probe.ok ? (c.probe.kind === "streams" ? "🛰" : "📡") : "⚠️"}
                        </span>
                        <div style={{ minWidth: 0, flex: 1 }}>
                          <div style={{ display: "flex", gap: 8, alignItems: "center", flexWrap: "wrap" }}>
                            <b style={{ fontSize: 13 }}>{c.file.name}</b>
                            <span className="muted small">{(c.file.size / 1024).toFixed(0)} KB</span>
                            {c.probe.ok && c.probe.count != null && (
                              <span
                                className="small"
                                style={{
                                  color: "var(--accent, #3b82f6)",
                                  background: "rgba(59,130,246,0.12)",
                                  borderRadius: 999,
                                  padding: "1px 8px",
                                }}
                              >
                                {c.probe.count} 条候选
                              </span>
                            )}
                            {!c.probe.ok && (
                              <span
                                className="small"
                                style={{ color: "#ef4444", background: "rgba(239,68,68,0.12)", borderRadius: 999, padding: "1px 8px" }}
                              >
                                无法识别
                              </span>
                            )}
                          </div>
                          <div className="muted small" style={{ marginTop: 2 }}>
                            {c.probe.ok ? c.probe.hint : c.probe.hint.slice(0, 60)}
                          </div>
                        </div>
                        <button
                          className="btn btn-sm"
                          aria-label={`移除 ${c.file.name}`}
                          title="移除此文件"
                          disabled={submitting}
                          onClick={() => removeJsonCard(i)}
                          style={{ flexShrink: 0, width: 28, height: 28, padding: 0, borderRadius: 8 }}
                        >
                          🗑
                        </button>
                      </div>
                    ))}
                    <div
                      className="muted small"
                      style={{ textAlign: "center", cursor: submitting ? "not-allowed" : "pointer", padding: "6px 0" }}
                      onClick={() => {
                        if (!submitting) fileInputRef.current?.click();
                      }}
                    >
                      ＋ 继续添加文件（最多 4 个，自动配对解析）
                    </div>
                  </div>
                ) : (
                  <>
                    <div style={{ fontSize: 22 }}>📁</div>
                    <div className="small" style={{ marginTop: 4 }}>
                      点击选择或拖拽 JSON 文件到此处（可多选）
                    </div>
                    <div className="muted small" style={{ marginTop: 2 }}>
                      支持测活脚本输出的 results.json / streams.json，多文件自动配对解析
                    </div>
                  </>
                )}
              </div>
              {/* 原生 file input：accept 限定 .json；点击拖拽区触发 */}
              <input
                ref={fileInputRef}
                type="file"
                accept=".json,application/json"
                multiple
                style={{ display: "none" }}
                disabled={submitting}
                onChange={(e) => {
                  onPickJsonFiles(e.target.files);
                  e.target.value = "";
                }}
              />
            </div>
          )}

          {/* 所属标签：导入的频道批量绑标签（可多选可不选） */}
          <div className="field">
            <label>所属标签（导入频道统一挂上，可多选可不选）</label>
            <TagPicker tags={tagList} selected={tagIds} onChange={setTagIds} disabled={submitting} onTagsChanged={onTagsChanged} />
          </div>

          {importMode === "url" ? (
            <p className="muted small" style={{ margin: "0 0 14px" }}>
              提交后服务端立即拉取解析：TXT「名称,url」、M3U #EXTINF、config.json 三种格式自动识别；
              解析出的每条频道会先<strong>逐条探测可达性</strong>（5 秒超时，并发 8），大订阅（数百频道）全程约 2-3 分钟，
              <strong>不可达的频道直接跳过不入库</strong>，与其他订阅重复的频道自动去重（同一频道多个源只保留先导入的），
              导入完成后提示「导入 N 条 / 跳过 M 条不可达 / 去重合并 D 条重复频道」。
            </p>
          ) : importMode === "txt" ? (
            <p className="muted small" style={{ margin: "0 0 14px" }}>
              上传 TVBox txt / m3u / 纯 URL 清单文件，服务端解析（「分类,#genre#」分类行自动识别）后
              <strong>逐条探测可达性</strong>（5 秒超时，并发 8），<strong>只导入探活通过的频道</strong>，
              无效条目跳过不入库，与其他订阅重复的自动去重；
              导入完成后提示「导入 N 条(探活通过) / 跳过 M 条无效 / 去重 D」。
            </p>
          ) : (
            <p className="muted small" style={{ margin: "0 0 14px" }}>
              上传本地测活结果 JSON（直播源测活脚本输出的 results.json / streams.json），服务端解析后
              <strong>自动导入其中已存活的直播源</strong>；与其他频道重复的自动去重，无效条目跳过不入库。
              另有 📄 TXT 模式支持 TVBox txt / m3u 清单。
            </p>
          )}

          {/* 上传进度条（JSON / TXT 模式、XHR 上传期间显示） */}
          {(importMode === "json" || importMode === "txt") && uploadPct !== null && (
            <div className="field">
              <div className="flex between small" style={{ marginBottom: 4 }}>
                <span>上传中…</span>
                <span className="muted">{uploadPct}%</span>
              </div>
              <div style={{ height: 8, borderRadius: 4, background: "rgba(127,127,127,.25)", overflow: "hidden" }}>
                <div
                  style={{
                    width: `${Math.max(2, uploadPct)}%`,
                    height: "100%",
                    background: "var(--accent)",
                    transition: "width .2s ease",
                  }}
                />
              </div>
            </div>
          )}

          <div className="flex" style={{ gap: 10 }}>
            <button
              className="btn btn-primary"
              disabled={submitting}
              onClick={() => void submit()}
            >
              {submitting
                ? importMode !== "url"
                  ? typeof uploadPct === "number"
                    ? `上传中 ${uploadPct}%…`
                    : "解析探活导入中，请勿关闭…"
                  : "拉取解析+逐条预检中…（大订阅约2-3分钟，请勿关闭）"
                : importMode !== "url"
                  ? "开始导入"
                  : "添加订阅"}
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

/* ---------------- tab c) 🏷 标签管理 ---------------- */

function TagManagePanel({ tags, onChanged }: { tags: TagRow[]; onChanged: () => void }) {
  const [flashMsg, flash] = useFlash();
  const [err, setErr] = useState("");
  const [newName, setNewName] = useState("");
  const [busy, setBusy] = useState(false);
  const [renamingId, setRenamingId] = useState<string | null>(null);
  const [renameValue, setRenameValue] = useState("");

  const create = async () => {
    const name = newName.trim();
    if (!name) {
      setErr("请填写标签名");
      return;
    }
    setBusy(true);
    setErr("");
    try {
      await post("/admin/tags/create", { name });
      setNewName("");
      flash("标签已创建");
      onChanged();
    } catch (e) {
      setErr(friendlyError(e));
    } finally {
      setBusy(false);
    }
  };

  const startRename = (t: TagRow) => {
    setRenamingId(t.id);
    setRenameValue(t.name);
  };

  const submitRename = async () => {
    if (!renamingId) return;
    const name = renameValue.trim();
    if (!name) {
      setErr("请填写标签名");
      return;
    }
    setBusy(true);
    setErr("");
    try {
      await put("/admin/tags/rename", { id: renamingId, name });
      setRenamingId(null);
      flash("已重命名");
      onChanged();
    } catch (e) {
      setErr(friendlyError(e));
    } finally {
      setBusy(false);
    }
  };

  const remove = async (t: TagRow) => {
    if (!window.confirm(`确认删除标签「${t.name}」？内容与该标签的关联将一并解除。`)) return;
    setBusy(true);
    setErr("");
    try {
      await del("/admin/tags/delete", { id: t.id });
      flash("标签已删除");
      onChanged();
    } catch (e) {
      setErr(friendlyError(e));
    } finally {
      setBusy(false);
    }
  };

  return (
    <div>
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
        <span style={{ fontSize: 18 }}>🏷</span>
        <span className="small">
          标签用于给直链内容（点播/直播/TVBox 频道）归类，用户在「影视」页和「精彩直播」里按标签筛选。
          <strong>标签全动态</strong>——添加内容源时可直接新建标签；删除标签会级联解除内容关联，内容本身不受影响。
        </span>
      </div>

      <div className="flex" style={{ gap: 8, marginBottom: 14, flexWrap: "wrap" }}>
        <input
          className="input"
          style={{ width: 220 }}
          value={newName}
          maxLength={64}
          placeholder="新标签名称，如：纪录片"
          onChange={(e) => setNewName(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === "Enter") void create();
          }}
        />
        <button className="btn btn-primary" disabled={busy} onClick={() => void create()}>
          ＋ 新增标签
        </button>
      </div>

      {err && <div className="alert alert-error">{err}</div>}
      {flashMsg && <div className="alert alert-success">{flashMsg}</div>}

      {tags.length === 0 ? (
        <div className="empty">还没有标签，在上方输入名称创建第一个</div>
      ) : (
        <div style={{ display: "grid", gap: 10 }}>
          {tags.map((t) => (
            <div key={t.id} className="card">
              <div className="flex between" style={{ gap: 12, alignItems: "center", flexWrap: "wrap" }}>
                <div className="flex" style={{ gap: 8, alignItems: "center" }}>
                  {renamingId === t.id ? (
                    <>
                      <input
                        className="input"
                        style={{ width: 200 }}
                        value={renameValue}
                        maxLength={64}
                        onChange={(e) => setRenameValue(e.target.value)}
                        onKeyDown={(e) => {
                          if (e.key === "Enter") void submitRename();
                        }}
                      />
                      <button className="btn btn-sm btn-primary" disabled={busy} onClick={() => void submitRename()}>
                        保存
                      </button>
                      <button className="btn btn-sm" onClick={() => setRenamingId(null)}>
                        取消
                      </button>
                    </>
                  ) : (
                    <>
                      <b style={{ fontSize: 14 }}>{t.name}</b>
                    </>
                  )}
                </div>
                {renamingId !== t.id && (
                  <div className="flex" style={{ gap: 8 }}>
                    <button
                      className="btn btn-sm"
                      disabled={busy}
                      onClick={() => startRename(t)}
                    >
                      重命名
                    </button>
                    <button
                      className="btn btn-sm btn-danger"
                      disabled={busy}
                      onClick={() => void remove(t)}
                    >
                      删除
                    </button>
                  </div>
                )}
              </div>
            </div>
          ))}
        </div>
      )}
    </div>
  );
}

/* ---------------- 合并页主体 ---------------- */

type TabKey = "direct" | "tvbox" | "tags" | "bili" | "huya" | "douyu" | "douyin";

const TABS: { key: TabKey; label: string }[] = [
  { key: "direct", label: "🔗 直链内容" },
  { key: "tvbox", label: "🤖 TVBox 订阅" },
  { key: "tags", label: "🏷 标签管理" },
  { key: "bili", label: "📺 哔哩哔哩" },
  { key: "huya", label: "🦌 虎牙" },
  { key: "douyu", label: "🐟 斗鱼" },
  { key: "douyin", label: "🎵 抖音" },
];

export default function AdminContentSources() {
  const [tab, setTab] = useState<TabKey>("direct");
  const [tags, setTags] = useState<TagRow[]>([]);

  const reloadTags = useCallback(() => {
    void fetchAdminTags().then(setTags);
  }, []);

  useEffect(() => {
    reloadTags();
  }, [reloadTags]);

  return (
    <div>
      <h2>📦 内容源管理</h2>

      {/* 公共说明：两类内容源的区别 */}
      <div className="card" style={{ marginBottom: 18, padding: "14px 18px" }}>
        <p className="small" style={{ margin: 0, lineHeight: 1.9 }}>
          <strong>🔗 直链内容</strong>：管理员直接填名称+直链地址（<strong>🎬 点播</strong> mp4/m3u8 影片在「影视」页观看、会员专享；<strong>🔴 直播</strong> 实时流自动建直播间拉流、出现在直播广场），保存前服务端先探测可达性；<strong>🏷 标签</strong>：添加时可多选，用户在影视页/精彩直播按标签筛选；
          <strong>🤖 TVBox 订阅</strong>：填订阅地址自动解析导入频道直播间（逐条预检，不可达跳过），删除订阅时直播间一并删除；<strong>📺 哔哩哔哩 / 🦌 虎牙 / 🐟 斗鱼</strong>：一键遍历平台公开直播列表，自动建源/建直播间并推流（自动归入对应平台标签）；<strong>🎵 抖音</strong>：无公开列表接口，支持批量粘贴直播间直链逐个接入。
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

      {tab === "direct" && <DirectLinksPanel tags={tags} onTagsChanged={reloadTags} />}
      {tab === "tvbox" && <TvboxPanel tags={tags} onTagsChanged={reloadTags} />}
      {tab === "tags" && <TagManagePanel tags={tags} onChanged={reloadTags} />}
      {tab === "bili" && <BiliImportPanel platform="bili" label="哔哩哔哩" emoji="📺" onChanged={reloadTags} />}
      {tab === "huya" && <BiliImportPanel platform="huya" label="虎牙" emoji="🦌" onChanged={reloadTags} />}
      {tab === "douyu" && <BiliImportPanel platform="douyu" label="斗鱼" emoji="🐟" onChanged={reloadTags} />}
      {tab === "douyin" && <DouyinManualPanel onChanged={reloadTags} />}
    </div>
  );
}
