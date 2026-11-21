import { useEffect, useRef, useState } from "react";
import Modal from "./Modal";
import TagPicker, { type TagRow } from "./TagPicker";
import { post, uploadMultipart } from "../lib/api";

/**
 * 统一「📥 导入」弹窗：三种模式覆盖内容源的全部添加方式（用户拍板：入口收敛为一个弹窗）。
 *
 * - 📄 上传文件：TXT/M3U/JSON 批量导入 → POST /api/content/import（解析+探活+自动建房/订阅）
 * - 📡 订阅地址：填远端 URL → POST /api/tvbox/subs（服务端拉取解析+逐条探活+建房）
 * - ✏️ 手动添加：单条直播源直链 → POST /api/external/sources（解析预检+建房+拉流）
 *
 * 由 AdminContentSources.tsx 共用（通过 initialMode 指定打开时的模式）。
 */

/** 20MB 上限，与后端 content-import 校验一致 */
const CONTENT_IMPORT_MAX_BYTES = 20 * 1024 * 1024;
/** 最多同时选 4 个文件，与后端 maxCount 4 一致 */
const CONTENT_IMPORT_MAX_FILES = 4;

/** POST /api/content/import 响应 */
export interface ContentImportResult {
  id?: string;
  name?: string;
  subUrl?: string;
  channelCount?: number;
  imported?: number;
  skipped?: number;
  duplicated?: number;
  kind?: "live" | "vod";
  parsed?: number;
  alive?: number;
  dead?: number;
  vodImported?: number;
  subscription?: { id: string; name: string; subUrl: string; channelCount: number };
  /** 成功展开的订阅清单数（.txt/.m3u 行拉取解析出的频道并入导入） */
  subExpanded?: number;
  /** 拉取/解析失败的订阅清单 */
  subFailed?: { url: string; reason: string }[];
  /** 超过单次上限被截断的频道数 */
  overLimit?: number;
}

/** 导入模式：file=上传文件 / url=订阅地址 / manual=手动添加单条 */
export type ImportMode = "file" | "url" | "manual";

type ImportKind = "auto" | "live" | "vod";

/** 逐文件预判：json 尝试 parse 计数；txt 只标文件类型（服务端解析+探活） */
interface FileCard {
  file: File;
  /** 服务端解析出的候选条数预估（json 可预判；txt 待服务端解析显示 —） */
  previewCount?: number;
  ok: boolean;
  hint: string;
}

/** 友好错误（与 AdminContentSources 同口径） */
function friendlyError(e: unknown): string {
  const msg = e instanceof Error ? e.message : "操作失败，请稍后重试";
  return msg || "操作失败，请稍后重试";
}

/** json.parse 一次并预判顶层结构（纯函数，便于测试） */
export function probeJsonCount(text: string): { ok: boolean; count?: number; hint: string } {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return { ok: false, hint: "不是合法的 JSON 文件，请检查内容（应为测活 results.json / streams.json）" };
  }
  if (Array.isArray(parsed)) {
    return { ok: parsed.length > 0, count: parsed.length, hint: `JSON 数组：${parsed.length} 条` };
  }
  if (parsed && typeof parsed === "object") {
    const o = parsed as Record<string, unknown>;
    if (Array.isArray(o.streams)) return { ok: true, count: (o.streams as unknown[]).length, hint: `streams：${(o.streams as unknown[]).length} 条` };
    const entries = Object.entries(o).filter(([k]) => /^https?:\/\//i.test(k));
    if (entries.length > 0) return { ok: true, count: entries.length, hint: `url 键值：${entries.length} 条` };
  }
  return { ok: false, hint: "JSON 合法但未识别出已知结构" };
}

/** 逐文件卡片预判 */
export function probeFileCard(file: File): Promise<FileCard> {
  if (/\.json$/i.test(file.name)) {
    return file
      .text()
      .then((t) => {
        const p = probeJsonCount(t);
        return { file, ok: p.ok, previewCount: p.count, hint: p.hint };
      })
      .catch(() => ({ file, ok: false, hint: "读取文件失败" }));
  }
  // txt：服务端解析+探活，不做内容预判
  return Promise.resolve({ file, ok: true, hint: "提交后由服务端解析并逐条探活" });
}

/** multipart 组包：file[] + name + kind + tagIds */
export function buildContentImportForm(
  files: File[],
  name: string,
  kind: ImportKind,
  tagIds: string[],
): FormData {
  const fd = new FormData();
  for (const f of files) fd.append("file", f);
  fd.append("name", name);
  fd.append("kind", kind);
  if (tagIds.length > 0) {
    fd.append("tagIds", tagIds.join(","));
    for (const id of tagIds) fd.append("tagIds", id);
  }
  return fd;
}

interface Props {
  onClose: () => void;
  /** 导入成功后回调（父组件刷新列表） */
  onImported?: (r: ContentImportResult) => void;
  /** 可选标签列表（父组件拉好传入） */
  tags: TagRow[];
  onTagsChanged?: (tags: TagRow[]) => void;
  /** 打开时默认的模式（缺省 file） */
  initialMode?: ImportMode;
}

const MODE_TABS: [ImportMode, string, string][] = [
  ["file", "📄 上传文件", "TXT / M3U / 测活 JSON 批量导入（自动探活，不可达跳过）"],
  ["url", "📡 订阅地址", "填远端订阅 URL，服务端拉取解析并逐条探活后建房"],
  ["manual", "✏️ 手动添加", "单条直播源直链，解析预检通过即建直播间拉流"],
];

export default function ContentImportDialog({
  onClose,
  onImported,
  tags,
  onTagsChanged,
  initialMode = "file",
}: Props) {
  const [mode, setMode] = useState<ImportMode>(initialMode);
  // file 模式状态
  const [name, setName] = useState("");
  const [kind, setKind] = useState<ImportKind>("auto");
  const [cards, setCards] = useState<FileCard[]>([]);
  const [dragging, setDragging] = useState(false);
  const [uploadPct, setUploadPct] = useState<number | null>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  // url 模式状态
  const [subName, setSubName] = useState("");
  const [subUrl, setSubUrl] = useState("");
  // manual 模式状态
  const [srcName, setSrcName] = useState("");
  const [srcUrl, setSrcUrl] = useState("");
  const [consent, setConsent] = useState(false);
  // 共用状态
  const [tagIds, setTagIds] = useState<string[]>([]);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState("");
  const [flash, setFlash] = useState("");

  // 切换模式时清空错误提示
  useEffect(() => {
    setErr("");
  }, [mode]);

  const onPickFiles = (files: FileList | undefined | null) => {
    if (!files || files.length === 0) return;
    const incoming = Array.from(files);
    const tooBig: string[] = [];
    const usable: File[] = [];
    for (const f of incoming) {
      if (f.size > CONTENT_IMPORT_MAX_BYTES) {
        tooBig.push(`${f.name} (${(f.size / 1024 / 1024).toFixed(1)} MB)`);
        continue;
      }
      usable.push(f);
    }
    setCards((prev) => {
      const merged = prev.slice();
      for (const f of usable) {
        if (merged.length >= CONTENT_IMPORT_MAX_FILES) break;
        if (merged.some((m) => m.file.name === f.name)) continue;
        merged.push({ file: f, ok: true, hint: "" });
      }
      const overflow = usable.length + prev.length - CONTENT_IMPORT_MAX_FILES;
      if (overflow > 0) {
        setErr(`最多同时导入 ${CONTENT_IMPORT_MAX_FILES} 个文件，已忽略多出的 ${overflow} 个`);
      } else if (tooBig.length > 0) {
        setErr(`已跳过超过 20MB 的文件：${tooBig.join("、")}`);
      } else {
        setErr("");
      }
      return merged;
    });
    // 逐文件预判（异步，完成后更新卡片）
    for (const f of usable) {
      void probeFileCard(f).then((card) => {
        setCards((prev) => prev.map((c) => (c.file === f ? card : c)));
      });
    }
  };

  const removeCard = (idx: number) => {
    setCards((prev) => prev.filter((_, i) => i !== idx));
    setErr("");
  };

  /** 完成：展示成功提示 → 回调父组件刷新 → 关闭 */
  const finish = (message: string, result: ContentImportResult) => {
    setFlash(message);
    window.setTimeout(() => {
      onImported?.(result);
      onClose();
    }, 900);
  };

  const submitFile = async () => {
    const okCards = cards.filter((c) => c.ok);
    if (okCards.length === 0) {
      setErr("请先选择要导入的文件（.txt / .json，可多选 ≤4 个，单文件 ≤20MB）");
      return;
    }
    setBusy(true);
    setErr("");
    setUploadPct(0);
    try {
      const r = await uploadMultipart<ContentImportResult>(
        "/content/import",
        buildContentImportForm(okCards.map((c) => c.file), name.trim(), kind, tagIds),
        (pct) => setUploadPct(pct),
      );
      const imported = r.imported ?? 0;
      const vodImported = r.vodImported ?? 0;
      const dead = r.dead ?? 0;
      const duplicated = r.duplicated ?? 0;
      const alive = r.alive ?? 0;
      const skipped = (r.skipped ?? 0) + dead;
      const subExpanded = r.subExpanded ?? 0;
      const subFailed = r.subFailed ?? [];
      const overLimit = r.overLimit ?? 0;
      const parts = [`导入 ${imported + vodImported} 条`];
      if (subExpanded > 0) parts.push(`展开 ${subExpanded} 个订阅清单`);
      if (alive > 0 && skipped > 0) parts.push(`探活跳过 ${skipped} 条`);
      if (duplicated > 0) parts.push(`去重 ${duplicated} 条`);
      if (overLimit > 0) parts.push(`超上限截断 ${overLimit} 条（可分批再导）`);
      const failNote =
        subFailed.length > 0
          ? `；⚠️ ${subFailed.length} 个订阅拉取失败（${subFailed
              .slice(0, 2)
              .map((f) => f.url.replace(/^https?:\/\//, "").slice(0, 40))
              .join("、")}${subFailed.length > 2 ? " 等" : ""}）——境外订阅需服务端走代理（.env 配 HTTPS_PROXY）`
          : "";
      const subNote =
        r.subscription?.name || r.name
          ? `，已自动建订阅「${r.subscription?.name ?? r.name}」(${r.subscription?.channelCount ?? r.channelCount ?? 0} 个频道)`
          : "";
      finish(`导入成功：${parts.join(" / ")}${subNote}${failNote}`, r);
    } catch (e) {
      setErr(friendlyError(e));
    } finally {
      setBusy(false);
      setUploadPct(null);
    }
  };

  const submitUrl = async () => {
    if (!subName.trim()) {
      setErr("请填写订阅名称");
      return;
    }
    if (!/^https?:\/\//i.test(subUrl.trim())) {
      setErr("订阅地址需以 http(s):// 开头");
      return;
    }
    setBusy(true);
    setErr("");
    try {
      const r = await post<{
        channelCount: number;
        imported: number;
        skipped: number;
        duplicated: number;
      }>("/tvbox/subs", { name: subName.trim(), subUrl: subUrl.trim(), tagIds });
      const skippedNote = r.skipped > 0 ? `，跳过 ${r.skipped} 条不可达` : "";
      const dupNote = r.duplicated > 0 ? `，去重合并 ${r.duplicated} 条重复频道` : "";
      finish(`订阅成功：导入 ${r.imported} 条${skippedNote}${dupNote}`, {
        name: subName.trim(),
        imported: r.imported,
        skipped: r.skipped,
        duplicated: r.duplicated,
        channelCount: r.channelCount,
      });
    } catch (e) {
      setErr(friendlyError(e));
    } finally {
      setBusy(false);
    }
  };

  const submitManual = async () => {
    if (!srcName.trim()) {
      setErr("请填写直播源名称");
      return;
    }
    if (!/^(https?|rtmps?):\/\//i.test(srcUrl.trim())) {
      setErr("源地址需以 http(s):// 或 rtmp(s):// 开头");
      return;
    }
    if (!consent) {
      setErr("请先勾选「本人自愿上传自己的直播源」");
      return;
    }
    setBusy(true);
    setErr("");
    try {
      await post<{ id: string; playbackUrl?: string }>("/external/sources", {
        name: srcName.trim(),
        sourceUrl: srcUrl.trim(),
        consent: true,
        tagIds,
      });
      finish("已创建直播间并开始拉流，可在直播广场查看", { imported: 1 });
    } catch (e) {
      setErr(friendlyError(e));
    } finally {
      setBusy(false);
    }
  };

  const submit = () => {
    if (busy) return;
    if (mode === "file") void submitFile();
    else if (mode === "url") void submitUrl();
    else void submitManual();
  };

  const modeHint = MODE_TABS.find(([k]) => k === mode)?.[2] ?? "";

  return (
    <Modal title="📥 导入内容源" onClose={() => !busy && onClose()} width={560}>
      {err && <div className="alert alert-error">{err}</div>}
      {flash && <div className="alert alert-success">{flash}</div>}

      {/* 模式切换：三种导入方式 */}
      <div className="field">
        <div className="flex" style={{ gap: 8, flexWrap: "wrap" }}>
          {MODE_TABS.map(([k, label]) => (
            <button
              key={k}
              type="button"
              disabled={busy}
              className={mode === k ? "btn btn-sm btn-primary" : "btn btn-sm"}
              onClick={() => setMode(k)}
            >
              {label}
            </button>
          ))}
        </div>
        <p className="muted small" style={{ margin: "6px 0 0" }}>
          {modeHint}
        </p>
      </div>

      {mode === "file" && (
        <>
          <div className="field">
            <label>内容类型</label>
            <div className="flex" style={{ gap: 8, flexWrap: "wrap" }}>
              {(
                [
                  ["auto", "🔄 自动识别"],
                  ["live", "🔴 直播"],
                  ["vod", "🎬 点播"],
                ] as [ImportKind, string][]
              ).map(([k, label]) => (
                <button
                  key={k}
                  type="button"
                  disabled={busy}
                  className={kind === k ? "btn btn-sm btn-primary" : "btn btn-sm"}
                  onClick={() => setKind(k)}
                >
                  {label}
                </button>
              ))}
            </div>
            <p className="muted small" style={{ margin: "6px 0 0" }}>
              {kind === "auto"
                ? "自动按扩展名归类：.m3u8/.flv/无扩展→🔴 直播，.mp4/.mkv/.avi→🎬 点播"
                : kind === "live"
                  ? "全部按直播导入：自动建直播间（归「精彩直播」），出现在直播广场"
                  : "全部按点播导入：写入影视源（用户「影视」页观看，会员专享），不建直播间"}
            </p>
          </div>

          <div className="field">
            <label>订阅名称（可空，缺省取首个文件名）</label>
            <input
              className="input"
              value={name}
              maxLength={128}
              placeholder="例如：综合频道包"
              disabled={busy}
              onChange={(e) => setName(e.target.value)}
            />
          </div>

          {/* 拖拽区：接受 .txt + .json 混选 */}
          <div className="field">
            <label>文件 *（.txt / .json，可多选 ≤4 个，单文件 ≤20MB）</label>
            <div
              style={{
                border: `1px dashed ${dragging ? "var(--accent)" : "var(--border)"}`,
                borderRadius: 10,
                padding: "18px 14px",
                textAlign: "center",
                background: dragging ? "rgba(127,127,127,.12)" : "transparent",
                cursor: busy ? "not-allowed" : "pointer",
              }}
              onClick={() => {
                if (!busy) inputRef.current?.click();
              }}
              onDragOver={(e) => {
                e.preventDefault();
                if (!busy) setDragging(true);
              }}
              onDragLeave={() => setDragging(false)}
              onDrop={(e) => {
                e.preventDefault();
                setDragging(false);
                if (e.dataTransfer.files && e.dataTransfer.files.length > 0) onPickFiles(e.dataTransfer.files);
              }}
            >
              {cards.length > 0 ? (
                <div style={{ display: "grid", gap: 8 }}>
                  {cards.map((c, i) => (
                    <div
                      key={`${c.file.name}_${i}`}
                      style={{
                        display: "flex",
                        alignItems: "center",
                        gap: 10,
                        padding: "10px 12px",
                        borderRadius: 12,
                        border: `1px solid ${c.ok ? "rgba(var(--fg-rgb),0.12)" : "rgba(239,68,68,0.45)"}`,
                        background: c.ok ? "rgba(var(--fg-rgb),0.04)" : "rgba(239,68,68,0.08)",
                        textAlign: "left",
                      }}
                    >
                      <span style={{ fontSize: 20, flexShrink: 0 }}>{/\.json$/i.test(c.file.name) ? "📁" : "📄"}</span>
                      <div style={{ minWidth: 0, flex: 1 }}>
                        <div style={{ display: "flex", gap: 8, alignItems: "center", flexWrap: "wrap" }}>
                          <b style={{ fontSize: 13 }}>{c.file.name}</b>
                          <span className="muted small">{(c.file.size / 1024).toFixed(0)} KB</span>
                          {c.previewCount != null && c.ok && (
                            <span
                              className="small"
                              style={{
                                color: "var(--accent, #3b82f6)",
                                background: "rgba(59,130,246,0.12)",
                                borderRadius: 999,
                                padding: "1px 8px",
                              }}
                            >
                              {c.previewCount} 条候选
                            </span>
                          )}
                          {!c.ok && (
                            <span className="small" style={{ color: "#ef4444", background: "rgba(239,68,68,0.12)", borderRadius: 999, padding: "1px 8px" }}>
                              无法识别
                            </span>
                          )}
                        </div>
                        <div className="muted small" style={{ marginTop: 2 }}>
                          {c.ok ? c.hint : c.hint.slice(0, 60)}
                        </div>
                      </div>
                      <button
                        className="btn btn-sm"
                        aria-label={`移除 ${c.file.name}`}
                        title="移除此文件"
                        disabled={busy}
                        onClick={() => removeCard(i)}
                        style={{ flexShrink: 0, width: 28, height: 28, padding: 0, borderRadius: 8 }}
                      >
                        🗑
                      </button>
                    </div>
                  ))}
                  <div
                    className="muted small"
                    style={{ textAlign: "center", cursor: busy ? "not-allowed" : "pointer", padding: "6px 0" }}
                    onClick={() => {
                      if (!busy) inputRef.current?.click();
                    }}
                  >
                    ＋ 继续添加文件（最多 4 个）
                  </div>
                </div>
              ) : (
                <>
                  <div style={{ fontSize: 22 }}>📤</div>
                  <div className="small" style={{ marginTop: 4 }}>
                    点击选择或拖拽文件到此处（.txt / .json 可混选）
                  </div>
                  <div className="muted small" style={{ marginTop: 2 }}>
                    支持 TVBox「分类,#genre#」清单 / m3u / 纯 URL 行 / 测活 results.json / streams.json，自动识别并探活
                  </div>
                </>
              )}
            </div>
            <input
              ref={inputRef}
              type="file"
              accept=".txt,.json,.m3u,.m3u8,text/plain,application/json"
              multiple
              style={{ display: "none" }}
              disabled={busy}
              onChange={(e) => {
                onPickFiles(e.target.files);
                e.target.value = "";
              }}
            />
          </div>
        </>
      )}

      {mode === "url" && (
        <>
          <div className="field">
            <label>订阅名称 *</label>
            <input
              className="input"
              value={subName}
              maxLength={128}
              placeholder="例如：综合频道包"
              disabled={busy}
              onChange={(e) => setSubName(e.target.value)}
            />
          </div>
          <div className="field">
            <label>订阅地址 *（http(s):// 的 TXT / M3U / config.json）</label>
            <input
              className="input"
              value={subUrl}
              maxLength={512}
              placeholder="例如 https://example.com/live.txt"
              disabled={busy}
              onChange={(e) => setSubUrl(e.target.value)}
            />
          </div>
          <p className="muted small" style={{ margin: "0 0 10px" }}>
            提交后服务端立即拉取解析：TXT「名称,url」、M3U #EXTINF、config.json 三种格式自动识别；
            解析出的每条频道会先<strong>逐条探测可达性</strong>（5 秒超时，并发 8），
            <strong>不可达的频道直接跳过不入库</strong>，与其他订阅重复的频道自动去重。
          </p>
        </>
      )}

      {mode === "manual" && (
        <>
          <div className="field">
            <label>直播源名称 *</label>
            <input
              className="input"
              value={srcName}
              maxLength={128}
              placeholder="例如：CCTV-1 综合"
              disabled={busy}
              onChange={(e) => setSrcName(e.target.value)}
            />
          </div>
          <div className="field">
            <label>源地址 *（http(s):// 的 m3u8 / flv / mp4，或 rtmp(s):// 推流地址）</label>
            <input
              className="input"
              value={srcUrl}
              maxLength={2048}
              placeholder="例如 https://example.com/live/stream.m3u8"
              disabled={busy}
              onChange={(e) => setSrcUrl(e.target.value)}
            />
          </div>
          <p className="muted small" style={{ margin: "0 0 10px" }}>
            支持虎牙/斗鱼/哔哩哔哩/抖音的直播间链接（自动解析真实流地址）或任意 m3u8/flv 直链；
            提交后服务端先<strong>探测可达性</strong>（8 秒超时），通过即创建直播间并自动拉流，
            拉流成功后出现在直播广场「精彩直播」。
          </p>
          <div className="field">
            <label style={{ display: "flex", alignItems: "center", gap: 8, cursor: "pointer" }}>
              <input
                type="checkbox"
                checked={consent}
                disabled={busy}
                onChange={(e) => setConsent(e.target.checked)}
              />
              本人自愿上传自己的直播源，并确认拥有相应授权
            </label>
          </div>
        </>
      )}

      {/* 所属标签：导入的频道批量绑标签（可多选可不选） */}
      <div className="field">
        <label>所属标签（导入频道统一挂上，可多选可不选）</label>
        <TagPicker tags={tags} selected={tagIds} onChange={setTagIds} disabled={busy} onTagsChanged={onTagsChanged} />
      </div>

      {uploadPct !== null && mode === "file" && (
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
        <button className="btn btn-primary" disabled={busy} onClick={submit}>
          {busy
            ? mode === "url"
              ? "拉取解析+逐条预检中…（大订阅约2-3分钟，请勿关闭）"
              : mode === "manual"
                ? "解析预检中…"
                : typeof uploadPct === "number"
                  ? `上传中 ${uploadPct}%…`
                  : "解析探活导入中，请勿关闭…"
            : "开始导入"}
        </button>
        <button className="btn" disabled={busy} onClick={onClose}>
          取消
        </button>
      </div>
    </Modal>
  );
}
