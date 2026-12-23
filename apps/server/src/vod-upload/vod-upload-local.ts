import { createHash } from "crypto";
import { createReadStream, createWriteStream } from "fs";
import fs from "fs";
import path from "path";
import { Transform } from "stream";
import { pipeline } from "stream/promises";
import { ErrorCode } from "@starlive/shared";
import { config } from "../config/config";
import { BizException } from "../common/errors";
import * as U from "./vod-upload.util";

/**
 * 服务器本地路径导入视频库：导入根目录的浏览、路径安全校验、递归扫描、安全复制与删源。
 *
 * 安全规则（所有路径都必须通过）：
 *   - 只能是导入根目录内的相对路径；拒绝空字节、绝对路径、`..`、越界路径。
 *   - 逐级 lstat 拒绝任何符号链接；final realpath 必须在根目录内；只允许普通文件 / 目录。
 *   - 读 / 复制 / 浏览只走只读导入根（Docker: /app/import）。
 *   - 勾选「导入后删除源文件」时，处理成功 ready 后才通过删除根（Docker: /app/import-rm，
 *     与导入根指向同一宿主目录；未配置时退回导入根）删除同一相对路径的源文件。
 */

export interface ImportEntry {
  name: string;
  path: string;
  isDir: boolean;
  size: number | null;
  ext: string;
  allowed: boolean;
  mtimeMs: number;
}

export interface ImportListResult {
  root: string;
  path: string;
  entries: ImportEntry[];
}

export interface ImportScanFile {
  rel: string;
  abs: string;
  name: string;
}

export interface ImportSkipped {
  path: string;
  reason: string;
}

export interface ImportScanResult {
  files: ImportScanFile[];
  skipped: ImportSkipped[];
}

interface RootInfo {
  /** 给页面展示的根目录（配置值，不暴露宿主真实路径） */
  display: string;
  root: string;
  realRoot: string;
}

/** 展示 / 默认读取的导入根：配置的 VOD_IMPORT_DIR（默认 ./import），不返回宿主真实路径 */
export function importDisplayRoot(): string {
  return String(config.vodImportDir ?? "").trim() || "./import";
}

export function importRoot(): string {
  return path.resolve(importDisplayRoot());
}

/** 删源根目录：配置了 VOD_IMPORT_DELETE_DIR 用它，否则退回导入根 */
export function importDeleteRoot(): string {
  const raw = String(config.vodImportDeleteDir ?? "").trim();
  return raw ? path.resolve(raw) : importRoot();
}

async function getRootInfo(mode: "read" | "delete"): Promise<RootInfo> {
  const readDisplay = importDisplayRoot();
  const delRaw = String(config.vodImportDeleteDir ?? "").trim();
  const display = mode === "delete" && delRaw ? delRaw : readDisplay;
  const root = path.resolve(display);
  const label = mode === "delete" && delRaw ? "导入源文件删除目录" : "导入目录";
  let st: fs.Stats;
  try {
    st = await fs.promises.lstat(root);
  } catch (e) {
    if ((e as NodeJS.ErrnoException)?.code === "ENOENT") {
      throw new BizException(
        ErrorCode.NOT_FOUND,
        `${label}不存在：${display}（请在服务器上创建该目录）`,
        404,
      );
    }
    throw new BizException(ErrorCode.INVALID_AMOUNT, `${label}无法访问：${display}`, 400);
  }
  if (st.isSymbolicLink()) {
    throw new BizException(ErrorCode.INVALID_AMOUNT, `${label}不能是符号链接：${display}`, 400);
  }
  if (!st.isDirectory()) {
    throw new BizException(ErrorCode.INVALID_AMOUNT, `${label}不是文件夹：${display}`, 400);
  }
  const realRoot = await fs.promises.realpath(root);
  return { display, root, realRoot };
}

/** 确认导入根目录存在且是文件夹（不存在时给出明确中文错误） */
export async function ensureImportRoot(): Promise<{ display: string; root: string }> {
  const info = await getRootInfo("read");
  return { display: info.display, root: info.root };
}

/**
 * 规范化导入相对路径（使用 / 分隔，根目录为 ""）。
 * 容错去掉页面展示根 / /app/import / import/ 前缀；之后任何绝对路径、..、空字节一律拒绝。
 */
export function normalizeImportRel(raw: unknown): string {
  let s = String(raw ?? "");
  if (s.includes("\0")) {
    throw new BizException(ErrorCode.INVALID_AMOUNT, "路径不合法：包含空字节", 400);
  }
  s = s.trim();
  if (!s) return "";
  s = s.replace(/\\/g, "/");

  const prefixes = new Set<string>();
  const display = importDisplayRoot().replace(/\\/g, "/").replace(/\/+$/g, "");
  if (display) {
    prefixes.add(display);
    if (display.startsWith("./")) prefixes.add(display.slice(2));
  }
  prefixes.add("/app/import");
  prefixes.add("import");
  for (const p of prefixes) {
    if (!p) continue;
    if (s === p) {
      s = "";
      break;
    }
    if (s.startsWith(p + "/")) {
      s = s.slice(p.length + 1);
      break;
    }
  }

  if (s.startsWith("/") || /^[A-Za-z]:\//.test(s)) {
    throw new BizException(ErrorCode.INVALID_AMOUNT, "路径不合法：不允许绝对路径", 400);
  }
  const segs = s.split("/").filter((seg) => seg !== "" && seg !== ".");
  for (const seg of segs) {
    if (seg === "..") {
      throw new BizException(ErrorCode.INVALID_AMOUNT, "路径不合法：不允许包含 ..", 400);
    }
  }
  const rel = segs.join("/");
  if (rel.length > 500) throw new BizException(ErrorCode.INVALID_AMOUNT, "路径过长", 400);
  return rel;
}

/**
 * 解析导入根目录内的相对路径：逐级 lstat 拒绝符号链接，final realpath 校验仍在根内，
 * 只允许普通文件 / 目录（按 expect 限制）。不合法时抛 BizException（400 / 404）。
 */
export async function resolveImportPath(
  relRaw: unknown,
  mode: "read" | "delete" = "read",
  expect: "file" | "dir" | "any" = "any",
): Promise<{
  rel: string;
  abs: string;
  stat: fs.Stats;
  display: string;
  root: string;
  realRoot: string;
}> {
  const rel = normalizeImportRel(relRaw);
  const info = await getRootInfo(mode);
  const segs = rel ? rel.split("/") : [];
  let current = info.realRoot;
  let st: fs.Stats | null = null;

  if (segs.length === 0) {
    st = await fs.promises.lstat(info.realRoot).catch(() => null);
    if (!st) throw new BizException(ErrorCode.NOT_FOUND, `导入目录不存在：${info.display}`, 404);
  } else {
    for (let i = 0; i < segs.length; i += 1) {
      const seg = segs[i]!;
      const cur = path.join(current, seg);
      let curStat: fs.Stats;
      try {
        curStat = await fs.promises.lstat(cur);
      } catch (e) {
        const code = (e as NodeJS.ErrnoException)?.code;
        if (code === "ENOENT" || code === "ENOTDIR") {
          throw new BizException(ErrorCode.NOT_FOUND, `文件或目录不存在：${rel}`, 404);
        }
        throw new BizException(ErrorCode.INVALID_AMOUNT, `无法访问路径：${rel}`, 400);
      }
      if (curStat.isSymbolicLink()) {
        throw new BizException(ErrorCode.INVALID_AMOUNT, "不允许访问符号链接", 400);
      }
      if (i < segs.length - 1 && !curStat.isDirectory()) {
        throw new BizException(ErrorCode.NOT_FOUND, `路径中包含非文件夹：${rel}`, 404);
      }
      current = cur;
      st = curStat;
    }
  }

  if (!st || st.isSymbolicLink()) {
    throw new BizException(ErrorCode.INVALID_AMOUNT, "不允许访问符号链接", 400);
  }

  let real: string;
  try {
    real = await fs.promises.realpath(current);
  } catch {
    throw new BizException(ErrorCode.NOT_FOUND, `文件或目录不存在：${rel || "."}`, 404);
  }
  const rootPrefix = info.realRoot.endsWith(path.sep) ? info.realRoot : info.realRoot + path.sep;
  if (real !== info.realRoot && !real.startsWith(rootPrefix)) {
    throw new BizException(ErrorCode.INVALID_AMOUNT, "路径越界：只能访问导入目录内的文件", 400);
  }

  if (expect === "file" && !st.isFile()) {
    throw new BizException(ErrorCode.INVALID_AMOUNT, `只能选择普通文件：${rel || "."}`, 400);
  }
  if (expect === "dir" && !st.isDirectory()) {
    throw new BizException(ErrorCode.INVALID_AMOUNT, `不是文件夹：${rel || "."}`, 400);
  }
  if (expect === "any" && !st.isFile() && !st.isDirectory()) {
    throw new BizException(ErrorCode.INVALID_AMOUNT, `只支持普通文件或文件夹：${rel || "."}`, 400);
  }

  return {
    rel,
    abs: current,
    stat: st,
    display: info.display,
    root: info.root,
    realRoot: info.realRoot,
  };
}

/** 目录浏览器：只列普通文件 / 目录，跳过符号链接；目录在前、文件在后，按名称排序 */
export async function listImportDir(relRaw: unknown = ""): Promise<ImportListResult> {
  const target = await resolveImportPath(relRaw, "read", "dir");
  let dirents: fs.Dirent[];
  try {
    dirents = await fs.promises.readdir(target.abs, { withFileTypes: true });
  } catch {
    throw new BizException(ErrorCode.INVALID_AMOUNT, `读取目录失败：${target.rel || "."}`, 400);
  }
  const entries: ImportEntry[] = [];
  for (const d of dirents) {
    if (d.isSymbolicLink()) continue;
    const childAbs = path.join(target.abs, d.name);
    const childRel = target.rel ? `${target.rel}/${d.name}` : d.name;
    let st: fs.Stats;
    try {
      st = await fs.promises.lstat(childAbs);
    } catch {
      continue;
    }
    if (st.isSymbolicLink()) continue;
    if (!st.isDirectory() && !st.isFile()) continue;
    const isDir = st.isDirectory();
    const ext = isDir ? "" : U.extOf(d.name);
    entries.push({
      name: d.name,
      path: childRel,
      isDir,
      size: isDir ? null : st.size,
      ext,
      allowed: !isDir && U.isAllowedExt(ext),
      mtimeMs: st.mtimeMs,
    });
  }
  entries.sort((a, b) => {
    if (a.isDir !== b.isDir) return a.isDir ? -1 : 1;
    return a.name.localeCompare(b.name);
  });
  return { root: target.display, path: target.rel, entries };
}

/**
 * 展开导入选择：文件直接保留（不支持的格式进 skipped），目录递归扫描支持的视频扩展名，
 * 跳过符号链接 / 不支持的格式 / 无法访问的条目；单个条目的问题不影响其它条目。
 */
export async function scanImportSelection(rawPaths: unknown): Promise<ImportScanResult> {
  await ensureImportRoot();
  const inputList = Array.isArray(rawPaths) ? rawPaths : [];
  const files: ImportScanFile[] = [];
  const skipped: ImportSkipped[] = [];
  const seen = new Set<string>();

  const addFile = (rel: string, abs: string, name: string): void => {
    if (seen.has(rel)) return;
    seen.add(rel);
    files.push({ rel, abs, name });
  };

  const walk = async (relDir: string, absDir: string): Promise<void> => {
    let dirents: fs.Dirent[];
    try {
      dirents = await fs.promises.readdir(absDir, { withFileTypes: true });
    } catch {
      skipped.push({ path: relDir, reason: "目录无法读取" });
      return;
    }
    dirents.sort((a, b) => a.name.localeCompare(b.name));
    for (const d of dirents) {
      if (d.isSymbolicLink()) continue;
      const childAbs = path.join(absDir, d.name);
      const childRel = relDir ? `${relDir}/${d.name}` : d.name;
      let st: fs.Stats;
      try {
        st = await fs.promises.lstat(childAbs);
      } catch {
        continue;
      }
      if (st.isSymbolicLink()) continue;
      if (st.isDirectory()) {
        await walk(childRel, childAbs);
      } else if (st.isFile()) {
        const ext = U.extOf(d.name);
        if (U.isAllowedExt(ext)) addFile(childRel, childAbs, d.name);
      }
    }
  };

  for (const rawEntry of inputList) {
    const rawText = String(rawEntry ?? "").trim();
    if (!rawText) {
      skipped.push({ path: String(rawEntry ?? ""), reason: "路径为空" });
      continue;
    }
    let rel: string;
    try {
      rel = normalizeImportRel(rawText);
    } catch (e) {
      skipped.push({ path: rawText, reason: e instanceof Error ? e.message : "路径不合法" });
      continue;
    }
    let resolved: Awaited<ReturnType<typeof resolveImportPath>>;
    try {
      resolved = await resolveImportPath(rel, "read", "any");
    } catch (e) {
      skipped.push({ path: rel || rawText, reason: e instanceof Error ? e.message : "无法访问" });
      continue;
    }
    if (resolved.stat.isFile()) {
      const name = resolved.rel.split("/").pop() ?? "";
      const ext = U.extOf(name);
      if (!U.isAllowedExt(ext)) {
        skipped.push({ path: resolved.rel, reason: `不支持的格式 .${ext || "?"}` });
        continue;
      }
      addFile(resolved.rel, resolved.abs, name);
    } else if (resolved.stat.isDirectory()) {
      await walk(resolved.rel, resolved.abs);
    } else {
      skipped.push({ path: resolved.rel, reason: "只支持普通文件或文件夹" });
    }
  }

  return { files, skipped };
}

/** 解析一个导入源文件（只读根内普通文件，拒绝软链 / 越界 / 不存在） */
export async function resolveImportSource(relRaw: unknown): Promise<{
  rel: string;
  abs: string;
  size: number;
  display: string;
}> {
  const rel = normalizeImportRel(relRaw);
  if (!rel) throw new BizException(ErrorCode.INVALID_AMOUNT, "导入源文件路径为空", 400);
  const r = await resolveImportPath(rel, "read", "file");
  return { rel: r.rel, abs: r.abs, size: r.stat.size, display: r.display };
}

export async function importSourceExists(relRaw: unknown): Promise<boolean> {
  try {
    await resolveImportSource(relRaw);
    return true;
  } catch {
    return false;
  }
}

/**
 * 导入前流式计算源文件 SHA-256：重新解析路径后用 O_NOFOLLOW 打开（防校验后被替换成软链），
 * 并核对打开后的文件仍是普通文件。
 */
export async function hashImportFileSafe(relRaw: unknown): Promise<{
  rel: string;
  abs: string;
  size: number;
  sha256: string;
}> {
  const src = await resolveImportSource(relRaw);
  const nofollow = (fs.constants as unknown as { O_NOFOLLOW?: number }).O_NOFOLLOW ?? 0;
  const fh = await fs.promises.open(src.abs, fs.constants.O_RDONLY | nofollow);
  try {
    const st = await fh.stat();
    if (!st.isFile()) {
      throw new BizException(ErrorCode.INVALID_AMOUNT, `只能选择普通文件：${src.rel}`, 400);
    }
    const hash = createHash("sha256");
    const stream = fh.createReadStream({ autoClose: false });
    for await (const chunk of stream) {
      hash.update(chunk as Buffer);
    }
    return { rel: src.rel, abs: src.abs, size: st.size, sha256: hash.digest("hex") };
  } finally {
    await fh.close().catch(() => undefined);
  }
}

/** 处理成功 ready 且勾选删除源文件时，通过删除根删除同一相对路径的源文件（逐级校验，拒绝软链 / 越界） */
export async function deleteImportSource(relRaw: unknown): Promise<void> {
  const rel = normalizeImportRel(relRaw);
  if (!rel) throw new BizException(ErrorCode.INVALID_AMOUNT, "导入源文件路径为空", 400);
  const r = await resolveImportPath(rel, "delete", "file");
  await fs.promises.unlink(r.abs);
}

export interface CopyImportOptions {
  shouldAbort?: () => boolean;
  onProgress?: (percent: number) => void;
}

/**
 * 把只读导入根里的源文件流式复制到 VOD_DIR/files/<id>/source.<ext>：
 *   - 复制前重新解析源文件（必须在导入根内、非软链、普通文件）；
 *   - 边复制边算 SHA-256、汇报进度、按 shouldAbort 取消（取消 / 失败清掉 .tmp）；
 *   - 临时文件写完核对大小后原子改名成目标文件。
 */
export async function copyImportSourceTo(
  relRaw: unknown,
  destPath: string,
  opts: CopyImportOptions = {},
): Promise<{ sha256: string; size: number }> {
  const src = await resolveImportSource(relRaw);
  await fs.promises.mkdir(path.dirname(destPath), { recursive: true });
  const tmp = `${destPath}.tmp`;
  await fs.promises.rm(tmp, { force: true });
  if (opts.shouldAbort?.()) throw new Error("已取消");

  const hash = createHash("sha256");
  let bytes = 0;
  const expected = src.size;
  const counter = new Transform({
    transform(chunk: Buffer, _enc, cb) {
      if (opts.shouldAbort?.()) {
        cb(new Error("已取消"));
        return;
      }
      bytes += chunk.length;
      hash.update(chunk);
      if (expected > 0) {
        opts.onProgress?.(Math.min(99, Math.floor((bytes / expected) * 100)));
      }
      cb(null, chunk);
    },
  });

  try {
    // 打开前已逐级 lstat + realpath 校验；再以普通只读方式打开，若中途被替换成软链由下面的大小 / 哈希校验兜底
    const fh = await fs.promises.open(src.abs, fs.constants.O_RDONLY | ((fs.constants as { O_NOFOLLOW?: number }).O_NOFOLLOW ?? 0));
    try {
      await pipeline(fh.createReadStream({ autoClose: true }), counter, createWriteStream(tmp, { flags: "w" }));
    } finally {
      await fh.close().catch(() => undefined);
    }
    if (opts.shouldAbort?.()) throw new Error("已取消");
    const st = await fs.promises.stat(tmp);
    if (st.size !== expected) throw new Error("复制后的文件大小与源文件不一致");
    await fs.promises.rename(tmp, destPath);
    return { sha256: hash.digest("hex"), size: st.size };
  } catch (e) {
    await fs.promises.rm(tmp, { force: true }).catch(() => undefined);
    if ((e as NodeJS.ErrnoException)?.code === "ENOENT") {
      throw new Error(`导入源文件不存在或已被删除：${src.rel}`);
    }
    throw e;
  }
}
