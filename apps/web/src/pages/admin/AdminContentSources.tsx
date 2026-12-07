import { useCallback, useEffect, useMemo, useState } from "react";
import { useSearchParams } from "react-router-dom";
import Modal from "../../components/Modal";
import BiliImportPanel from "../../components/BiliImportPanel";
import DouyinManualPanel from "../../components/DouyinManualPanel";
import TagPicker, { fetchAdminTags, tagNamesOf, type TagRow } from "../../components/TagPicker";
import ContentImportDialog, { type ImportMode } from "../../components/ContentImportDialog";
import { useAuth } from "../../context/AuthContext";
import { ApiError, del, get, post, put } from "../../lib/api";
import { hasAdminPerm } from "./permission-labels";
import {
  describeSourceDir,
  formatRemovalHeldNote,
  formatSyncCounts,
  formatSyncLine,
  sourceFormatLabel,
  type SourceDirStatus,
  type SubSyncFields,
  type SubSyncSummary,
} from "./source-sync-label";
import VodUploadPanel from "./VodUploadPanel";

/**
 * 内容源管理（合并页）：🔗 直链内容（影视点播 + 外部直播源 合并）/ 🛠 平台遍历与标签 / 🎬 视频库 三 tab。
 * 直链内容 = 管理员填「名称+直链地址」的内容源，类型二选一：
 *   - 🎬 点播（mp4/m3u8 影片）：走 vod_sources，用户「影视」页观看，会员门禁不变
 *   - 🔴 直播（实时流）：走 external 自动建 redirect 房 + ffmpeg 拉流，弹幕/礼物封锁不变
 * 列表统一展示两类内容，类型 badge 区分；删除/编辑分别路由到 vod/external 既有接口。
 * 🎬 视频库 = 管理员把本地视频传到本站（权限 content.upload），不在这个直链列表里（它们的地址是 local:// 占位）。
 */

/** 接口错误 → 友好中文（修复 not_authenticated 等英文码裸露在表单里的问题） */
function friendlyError(e: unknown): string {
  if (e instanceof ApiError) {
    if (e.code === 401) return "登录态已过期，请重新登录";
    if (e.code === 403) return "暂无权限执行该操作（需管理员）";
    if (e.code === 404) return "数据不存在或已被删除";
    // 服务端未捕获异常统一返回 500 + "internal_error"，翻译成人话并提示看日志
    if (e.code === 500 || e.message === "internal_error") return "服务端错误，请查看后端日志排查";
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
  /** 管理员原始输入（可能与当前生效的签名地址不同）；老接口没有时回退 sourceUrl */
  originUrl?: string;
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
  // 统一「📥 导入」弹窗（三模式：上传文件 / 订阅地址 / 手动添加）
  const [importOpen, setImportOpen] = useState(false);
  const [importMode, setImportMode] = useState<ImportMode>("file");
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
      // 展示 / 编辑用管理员原始输入；sourceUrl 可能是会过期的签名地址，不能拿来重填
      url: s.originUrl || s.sourceUrl,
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
          <button
            className="btn btn-primary"
            onClick={() => {
              setImportMode("file");
              setImportOpen(true);
            }}
          >
            📥 批量导入
          </button>
          <button className="btn btn-primary" onClick={() => openCreate("vod")}>
            ＋ 新增点播
          </button>
          <button
            className="btn btn-primary"
            onClick={() => {
              setImportMode("manual");
              setImportOpen(true);
            }}
          >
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

      {/* 统一「📤 上传导入」弹窗：txt/json 文件统一走 /api/content/import */}
      {importOpen && (
        <ContentImportDialog
          tags={tagList}
          onTagsChanged={onTagsChanged}
          initialMode={importMode}
          onClose={() => setImportOpen(false)}
          onImported={() => {
            setImportOpen(false);
            reload();
          }}
        />
      )}
    </div>
  );
}

/* ---------------- tab b) TVBox 订阅源 ---------------- */


interface TvboxSubRow extends SubSyncFields {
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
  // 批量勾选删除
  const [selectedIds, setSelectedIds] = useState<string[]>([]);
  const [batchConfirmOpen, setBatchConfirmOpen] = useState(false);
  const [batchBusy, setBatchBusy] = useState(false);
  // 源目录自动同步：目录状态、正在同步的订阅、「确认移除」的二次确认
  const [auto, setAuto] = useState<SourceDirStatus | null>(null);
  const [syncingId, setSyncingId] = useState("");
  const [forceConfirm, setForceConfirm] = useState<TvboxSubRow | null>(null);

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
    get<SourceDirStatus>("/tvbox/subs/auto-sync")
      .then(setAuto)
      .catch(() => undefined);
  }, []);

  useEffect(() => {
    reload();
  }, [reload]);

  const remove = async (s: TvboxSubRow) => {
    // 来自源目录的订阅：源文件还留在目录里的话，删除后一分钟内会被重新导入（目录里有文件 = 有这个源）
    const fromDir = s.subUrl.startsWith("dir://");
    if (
      !window.confirm(
        `确认删除订阅「${s.name}」？其导入的 ${s.channelCount} 个频道直播间将一并删除。` +
          (fromDir ? "\n\n这个订阅来自源目录：源文件如果还留在目录里，大约一分钟内会被重新导入；想彻底停用，先把文件移走，或在文件名前面加 _ 暂停。" : ""),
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

  /**
   * 立即同步一个来自源目录的订阅。
   * force = 管理员确认「源确实缩水了」：不再拦骤减保护，源里没有的照常移除。
   */
  const syncNow = async (s: TvboxSubRow, force = false) => {
    if (syncingId) return;
    setSyncingId(s.id);
    try {
      const r = await post<SubSyncSummary>("/tvbox/subs/sync", { id: s.id, force });
      flash(`「${s.name}」同步完成：${formatSyncCounts(r)}`);
      setForceConfirm(null);
    } catch (e) {
      setErr(friendlyError(e));
    } finally {
      setSyncingId("");
      reload();
    }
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
          TVBox 订阅的导入入口已合并到上方「📥 批量导入」（📄 上传文件 / 📡 订阅地址 两种方式均可）；
          本区管理已导入的订阅——每条订阅的频道会自动创建直播间，删除订阅时其生成的直播间一并删除。
        </span>
      </div>

      {/* 源目录自动同步：把源文件放进服务器的这个目录，平台自己识别、拉取、探活、打标签，并定时和源保持一致 */}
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
        <span style={{ fontSize: 18 }}>📁</span>
        <span className="small" style={{ flex: 1 }}>
          <b>{auto ? describeSourceDir(auto) : "源目录自动同步"}</b>
          <span className="muted">
            　把源文件放进这个目录就行：TVBox txt、M3U、一行一个订阅地址、config.json、测活 JSON 都能认，直播和点播自动分开，
            标签自动归类；改了文件会自动跟着变。文件名前面加 <code>_</code> 可以暂停这个源。
          </span>
        </span>
      </div>
      {auto?.error && <div className="alert alert-error">源目录：{auto.error}</div>}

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
        </span>
      </div>

      {err && <div className="alert alert-error">{err}</div>}
      {flashMsg && <div className="alert alert-success">{flashMsg}</div>}

      {loading ? (
        <div className="empty">加载中…</div>
      ) : subs.length === 0 ? (
        <div className="empty" style={{ padding: "40px 0" }}>
          还没有订阅源：点上方「📥 批量导入」导入第一批频道
          {auto?.dir ? `，或者把源文件放进服务器的 ${auto.dir} 目录（放进去会自动同步）` : ""}
        </div>
      ) : (
        <div style={{ display: "grid", gap: 12 }}>
          {subs.map((s) => {
            // 来自源目录的订阅：地址形如 dir://文件名
            const fromDir = s.subUrl.startsWith("dir://");
            const sync = formatSyncLine(s);
            const held = formatRemovalHeldNote(s.lastSyncSummary);
            const canSyncNow = fromDir && (!!s.syncSourceFile || s.autoSync);
            return (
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
                      {fromDir ? (
                        <span
                          className="badge"
                          title={s.lastSyncSummary ? `识别为 ${sourceFormatLabel(s.lastSyncSummary.format)}` : undefined}
                        >
                          📁 {s.subUrl.replace(/^dir:\/\//, "")}
                        </span>
                      ) : (
                        <span className="muted small">
                          {s.createdAt ? new Date(s.createdAt).toLocaleString("zh-CN", { hour12: false }) : "—"}
                        </span>
                      )}
                    </div>
                    <div className="small muted" style={{ wordBreak: "break-all" }}>
                      {fromDir ? "来自源目录" : s.subUrl}
                    </div>
                    {/* 定时同步的状态：不是来自源目录的订阅没有这一行 */}
                    {sync.text && (
                      <div
                        className="small"
                        style={{ marginTop: 4, color: sync.tone === "bad" ? "var(--danger, #d93025)" : undefined }}
                      >
                        {sync.text}
                      </div>
                    )}
                    {/* 上次触发了骤减保护：说清楚没移除多少、怎么办 */}
                    {held && (
                      <div className="small" style={{ marginTop: 4 }}>
                        {held}
                      </div>
                    )}
                  </div>
                </div>
                <div className="flex" style={{ gap: 8, flexShrink: 0 }}>
                  {canSyncNow && (
                    <button
                      className="btn btn-sm"
                      data-testid={`sub-sync-now-${s.id}`}
                      disabled={!!syncingId}
                      onClick={() => void syncNow(s)}
                    >
                      {syncingId === s.id ? "同步中…" : "立即同步"}
                    </button>
                  )}
                  {held && (
                    <button
                      className="btn btn-sm btn-danger"
                      data-testid={`sub-sync-force-${s.id}`}
                      disabled={!!syncingId}
                      onClick={() => setForceConfirm(s)}
                    >
                      确认移除
                    </button>
                  )}
                  <button className="btn btn-sm btn-danger" onClick={() => void remove(s)}>
                    删除
                  </button>
                </div>
              </div>
            </div>
            );
          })}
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
            {selectedSubs.some((s) => s.subUrl.startsWith("dir://")) && (
              <>
                <br />
                其中来自源目录的订阅：源文件还留在目录里的话，大约一分钟内会被重新导入；想彻底停用，先把文件移走。
              </>
            )}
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

      {/* 「确认移除」的二次确认：上次同步触发了骤减保护，管理员确认源确实缩水了才照常移除 */}
      {forceConfirm && (
        <Modal title="确认移除源里已经没有的频道" onClose={() => setForceConfirm(null)} width={440}>
          <p style={{ margin: "0 0 12px", lineHeight: 1.8 }}>
            上次同步发现「<strong>{forceConfirm.name}</strong>」的清单少了{" "}
            <strong>{forceConfirm.lastSyncSummary?.heldCount ?? 0}</strong> 条，平台这一轮没有自动移除。
          </p>
          <p className="muted small" style={{ margin: "0 0 16px", lineHeight: 1.8 }}>
            确认源站本身就是这样（不是临时出错）再继续：会重新同步一次，并把源里已经没有的频道从平台移除。
            拿不准就先取消，等下一轮自动同步再看。
          </p>
          <div className="flex" style={{ gap: 10 }}>
            <button
              className="btn btn-danger"
              disabled={!!syncingId}
              onClick={() => void syncNow(forceConfirm, true)}
            >
              {syncingId === forceConfirm.id ? "同步中…" : "确认并移除"}
            </button>
            <button className="btn" onClick={() => setForceConfirm(null)}>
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
    const current = tags.find((t) => t.id === renamingId);
    const existing = tags.find((t) => t.name === name && t.id !== renamingId);
    if (existing) {
      const ok = window.confirm(
        `已经有标签「${name}」了。\n确定要把「${current?.name ?? ""}」合并进去吗？它下面的直播间和视频会全部改挂到「${name}」下，内容不会丢。`,
      );
      if (!ok) return;
    }
    setBusy(true);
    setErr("");
    try {
      const r = await put<{ name: string; merged?: boolean }>("/admin/tags/rename", { id: renamingId, name });
      setRenamingId(null);
      flash(r?.merged ? `已合并到「${r.name}」` : "已重命名");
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

  /** 立即清理空标签（没有直播间也没有视频的；创建不满一小时的不会动） */
  const cleanupEmpty = async () => {
    setBusy(true);
    setErr("");
    try {
      const r = await post<{ deleted: number }>("/admin/tags/cleanup", {});
      flash(
        r?.deleted
          ? `已清理 ${r.deleted} 个空标签`
          : emptyCount > 0
            ? `没删：这 ${emptyCount} 个空标签创建还不满一小时，先留着（满一小时后仍是空的会自动删）`
            : "没有空标签",
      );
      onChanged();
    } catch (e) {
      setErr(friendlyError(e));
    } finally {
      setBusy(false);
    }
  };

  /** 导入的直播间按当前的自动归类规则重新打标签（原来手动改过的会被覆盖） */
  const reclassify = async () => {
    if (!window.confirm("按当前的自动归类规则，给所有导入的直播间重新打标签？\n原来手动改过的标签会被覆盖。")) return;
    setBusy(true);
    setErr("");
    try {
      const r = await post<{ scanned: number; retagged: number }>("/admin/tags/reclassify", {});
      flash(`检查了 ${r?.scanned ?? 0} 个导入直播间，其中 ${r?.retagged ?? 0} 个改了标签`);
      onChanged();
    } catch (e) {
      setErr(friendlyError(e));
    } finally {
      setBusy(false);
    }
  };

  const emptyCount = tags.filter((t) => !(t.rooms ?? 0) && !(t.vod ?? 0)).length;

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
          导入的频道在导入时按「清单分组 / 标题关键词」自动归类，用户在直播广场按标签挑选。
          <strong>空标签（下面既没有直播间也没有视频的）平台每 10 分钟自动清理一次</strong>
          （创建不满一小时的先留着）；把一个标签改名成另一个已有标签的名字 = 合并，内容不会丢。
        </span>
      </div>

      <div className="flex" style={{ gap: 8, marginBottom: 10, flexWrap: "wrap" }}>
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
      <div className="flex" style={{ gap: 8, marginBottom: 14, flexWrap: "wrap" }}>
        <button className="btn btn-sm" disabled={busy} onClick={() => void cleanupEmpty()}>
          🧹 立即清理空标签{emptyCount > 0 ? `（当前 ${emptyCount} 个）` : ""}
        </button>
        <button className="btn btn-sm" disabled={busy} onClick={() => void reclassify()}>
          🔁 按规则重新归类
        </button>
      </div>

      {err && <div className="alert alert-error">{err}</div>}
      {flashMsg && <div className="alert alert-success">{flashMsg}</div>}

      {tags.length === 0 ? (
        <div className="empty">还没有标签，在上方输入名称创建第一个</div>
      ) : (
        <div style={{ display: "grid", gap: 10 }}>
          {tags.map((t) => {
            const empty = !(t.rooms ?? 0) && !(t.vod ?? 0);
            return (
              <div key={t.id} className="card" style={empty ? { opacity: 0.72 } : undefined}>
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
                        <span className={`badge ${empty ? "" : "badge-ok"}`}>
                          直播间 {t.rooms ?? 0} · 视频 {t.vod ?? 0}
                        </span>
                        {empty && <span className="badge badge-warn">空</span>}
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
                        重命名 / 合并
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
            );
          })}
        </div>
      )}
    </div>
  );
}

/* ---------------- 合并页主体 ---------------- */

type TabKey = "direct" | "tools" | "videos";

/** 主视图分区：内容管理默认展示，工具（平台遍历/标签）作为折叠入口；视频库只对有上传权限的管理员显示 */
const TABS: { key: TabKey; label: string; perms: string[] }[] = [
  { key: "direct", label: "🔗 内容源", perms: ["content.read", "content.import", "rooms.health"] },
  { key: "tools", label: "🛠 平台遍历与标签", perms: ["rooms.tags", "content.import"] },
  { key: "videos", label: "🎬 视频库", perms: ["content.upload"] },
];

export default function AdminContentSources() {
  const { isSuperAdmin, user } = useAuth();
  const [params, setParams] = useSearchParams();
  // 三个标签页各有各的权限：只显示这个管理员用得了的（受限管理员可能只有「视频库」）
  const visibleTabs = useMemo(
    () =>
      TABS.filter((t) => isSuperAdmin || t.perms.some((p) => hasAdminPerm(user?.permissions, p))),
    [isSuperAdmin, user],
  );
  const firstTab = visibleTabs[0]?.key ?? "videos";
  // ?tab=videos 直达（视频库的「预览」会带回来）；地址里的标签页看不了时落到第一个能看的
  const [tabRaw, setTabRaw] = useState<TabKey>(() => {
    const wanted = params.get("tab");
    return visibleTabs.some((t) => t.key === wanted) ? (wanted as TabKey) : firstTab;
  });
  // 视频库里可能有上传任务在跑：切到别的标签页时只是隐藏、不卸载，回来还在
  const [videosVisited, setVideosVisited] = useState(tabRaw === "videos");
  const tab: TabKey = visibleTabs.some((t) => t.key === tabRaw) ? tabRaw : firstTab;
  const [tags, setTags] = useState<TagRow[]>([]);

  const setTab = (key: TabKey) => {
    if (key === "videos") setVideosVisited(true);
    setTabRaw(key);
    setParams(key === "direct" ? {} : { tab: key }, { replace: true });
  };

  const reloadTags = useCallback(() => {
    void fetchAdminTags().then(setTags);
  }, []);

  useEffect(() => {
    reloadTags();
  }, [reloadTags]);

  return (
    <div>
      <h2>📦 内容源管理</h2>

      {/* 公共说明：几类内容源的区别 */}
      <div className="card" style={{ marginBottom: 18, padding: "14px 18px" }}>
        <p className="small" style={{ margin: 0, lineHeight: 1.9 }}>
          <strong>🔗 直链内容</strong>：管理员直接填名称+直链地址（<strong>🎬 点播</strong> mp4/m3u8 影片在「影视」页观看、会员专享；<strong>🔴 直播</strong> 实时流自动建直播间拉流、出现在直播广场），保存前服务端先探测可达性；<strong>🏷 标签</strong>：添加时可多选，用户在影视页/精彩直播按标签筛选；
          <strong>🎬 视频库</strong>：把本地视频传到本站，后台自动处理成通用格式后进影视页（同样是会员专享、按标签筛选）；
          <strong>🤖 TVBox 订阅</strong>：填订阅地址自动解析导入频道直播间（逐条预检，不可达跳过），删除订阅时直播间一并删除；<strong>📺 哔哩哔哩 / 🦌 虎牙 / 🐟 斗鱼</strong>：一键遍历平台公开直播列表，自动建源/建直播间并推流（自动归入对应平台标签）；<strong>🎵 抖音</strong>：无公开列表接口，支持批量粘贴直播间直链逐个接入。
        </p>
      </div>

      {/* tab 栏 */}
      <div className="flex" style={{ gap: 10, marginBottom: 18, flexWrap: "wrap" }}>
        {visibleTabs.map((t) => (
          <button
            key={t.key}
            className={t.key === tab ? "btn btn-sm btn-primary" : "btn btn-sm"}
            onClick={() => setTab(t.key)}
            data-testid={`content-tab-${t.key}`}
          >
            {t.label}
          </button>
        ))}
      </div>

      {tab !== "videos" && (
        <div style={{ display: "grid", gap: 18 }}>
          {tab === "direct" && (
            <>
              <DirectLinksPanel tags={tags} onTagsChanged={reloadTags} />
              <TvboxPanel />
            </>
          )}
          {tab === "tools" && (
            <>
              <BiliImportPanel platform="bili" label="哔哩哔哩" emoji="📺" onChanged={reloadTags} />
              <BiliImportPanel platform="huya" label="虎牙" emoji="🦌" onChanged={reloadTags} />
              <BiliImportPanel platform="douyu" label="斗鱼" emoji="🐟" onChanged={reloadTags} />
              <DouyinManualPanel onChanged={reloadTags} />
              <TagManagePanel tags={tags} onChanged={reloadTags} />
            </>
          )}
        </div>
      )}
      {/* 视频库：打开过一次就常驻（隐藏而非卸载），上传任务不会因为切标签页而中断 */}
      {videosVisited && (
        <div style={{ display: tab === "videos" ? "block" : "none" }}>
          <VodUploadPanel tags={tags} onTagsChanged={reloadTags} />
        </div>
      )}
    </div>
  );
}
