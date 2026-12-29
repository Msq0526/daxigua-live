import { spawn, type ChildProcess } from "child_process";
import fs from "fs";
import path from "path";
import { Injectable, type OnApplicationShutdown, type OnModuleInit } from "@nestjs/common";
import { config } from "../config/config";
import { getBizConfig } from "../common/config-store";
import { exec, q, q1 } from "../common/mysql";
import { createVodSource, updateVodSource } from "../vod/vod-store";
import type { ProbeInfo } from "./vod-upload.util";
import { recordUploadEvent } from "./vod-upload-audit";
import * as F from "./vod-upload-files";
import * as Local from "./vod-upload-local";
import * as U from "./vod-upload.util";
import { getUpload, updateUploadFields, type VodUploadRow } from "./vod-upload-store";

/**
 * 后台上传视频的后台处理：合并分片 → 看编码 → 原样保留 / 重新封装 / 转码 → 截封面 → 写入影视库。
 *
 * - 在平台进程里跑，一次只处理一个（转码很吃 CPU，排着来）；ffmpeg 是独立进程，不占事件循环。
 * - 平台重启（升级 / 容器重建）时正在处理的任务，启动后自动接着做：
 *   分片还在的重新合并；成品已经做出来的直接入库；正在转码的从头转。
 * - 管理员删除正在处理的视频 → cancel() 杀掉 ffmpeg、清掉文件，这个任务不再写库。
 */
@Injectable()
export class VodUploadProcessor implements OnModuleInit, OnApplicationShutdown {
  private readonly queue: string[] = [];
  private readonly queued = new Set<string>();
  private readonly cancelRequested = new Set<string>();
  private readonly children = new Map<string, Set<ChildProcess>>();
  /** 转码进度 0-100（只对重新编码的任务有意义；在内存里，重启后从 0 再算） */
  private readonly progress = new Map<string, number>();
  private running = false;
  private stopped = false;
  private cleanupTimer: NodeJS.Timeout | null = null;

  async onModuleInit(): Promise<void> {
    await F.ensureVodDirs().catch((e: unknown) => this.log(`建目录失败：${errMsg(e)}`));
    void this.resumeInterrupted();
    // 历史视频（升级前上传的）没有哈希：启动后在后台补算，之后重传同一文件也能被查重拦住
    void this.backfillLegacyHashes();
    // 每小时清一次 48 小时没动静的「上传中」会话（传了一半就关页面留下的分片）
    this.cleanupTimer = setInterval(() => void this.cleanupStale(), 60 * 60 * 1000);
    this.cleanupTimer.unref?.();
  }

  async onApplicationShutdown(): Promise<void> {
    this.stopped = true;
    if (this.cleanupTimer) clearInterval(this.cleanupTimer);
    this.queue.length = 0;
    this.queued.clear();
    for (const set of this.children.values()) for (const p of set) p.kill("SIGKILL");
    this.children.clear();
  }

  enqueue(id: string): void {
    if (this.stopped || this.queued.has(id)) return;
    this.queued.add(id);
    this.queue.push(id);
    void this.run();
  }

  /** 取消并清理一个（可能正在跑的）任务；之后它不会再写库 */
  cancel(id: string): void {
    this.cancelRequested.add(id);
    const at = this.queue.indexOf(id);
    if (at >= 0) this.queue.splice(at, 1);
    this.queued.delete(id);
    for (const p of this.children.get(id) ?? []) p.kill("SIGKILL");
    // 标记留一分钟：足够正在跑的那一轮走到「已取消」分支
    setTimeout(() => this.cancelRequested.delete(id), 60_000).unref?.();
  }

  progressOf(id: string): number | null {
    return this.progress.get(id) ?? null;
  }

  private async run(): Promise<void> {
    if (this.running) return;
    this.running = true;
    try {
      while (this.queue.length > 0 && !this.stopped) {
        const id = this.queue.shift()!;
        this.queued.delete(id);
        try {
          await this.process(id);
        } catch (e) {
          this.log(`${id} 处理异常：${errMsg(e)}`);
        }
      }
    } finally {
      this.running = false;
    }
  }

  /** 启动时把上次没处理完的接着做 */
  private async resumeInterrupted(): Promise<void> {
    try {
      const rows = await q<{ id: string }>("SELECT id FROM vod_uploads WHERE status IN ('merging', 'processing')");
      for (const r of rows) this.enqueue(r.id);
      if (rows.length > 0) this.log(`接着处理上次未完成的 ${rows.length} 个视频`);
    } catch (e) {
      this.log(`读取未完成的任务失败：${errMsg(e)}`);
    }
  }

  /**
   * 给历史视频（sha256 为空）补算库里成品文件的 SHA-256，后台顺序执行，不挡启动也不挡上传。
   * 注意：老视频如果当年被重新封装 / 转码过，原片已经删了，这里算的是成品文件的哈希——
   * 之后重传当年的原片不一定对得上；原样保留入库的老视频能对上。
   */
  private async backfillLegacyHashes(): Promise<void> {
    try {
      const rows = await q<{ id: string; file_path: string }>(
        "SELECT id, file_path FROM vod_uploads WHERE status = 'ready' AND file_path IS NOT NULL AND (sha256 IS NULL OR sha256 = '')",
      );
      if (rows.length === 0) return;
      this.log(`给 ${rows.length} 个历史视频补算 SHA-256（后台进行）`);
      let done = 0;
      for (const r of rows) {
        if (this.stopped) return;
        if (!F.UPLOAD_ID_RE.test(r.id)) continue;
        const root = F.vodRoot();
        const file = path.resolve(root, r.file_path);
        if (!file.startsWith(root + path.sep)) continue;
        try {
          if (!(await F.fileExists(file))) continue;
          const sha = await F.hashFileSha256(file, () => this.stopped);
          await exec("UPDATE vod_uploads SET sha256 = ?, updated_at = ? WHERE id = ? AND (sha256 IS NULL OR sha256 = '')", [
            sha,
            Date.now(),
            r.id,
          ]);
          done += 1;
        } catch (e) {
          if (this.stopped) return;
          this.log(`补算 ${r.id} 哈希失败：${errMsg(e)}`);
        }
      }
      if (done > 0) this.log(`历史视频哈希补算完成：${done}/${rows.length}`);
    } catch (e) {
      this.log(`读取历史视频失败：${errMsg(e)}`);
    }
  }

  private async cleanupStale(): Promise<void> {
    try {
      const cutoff = Date.now() - 48 * 3600 * 1000;
      const rows = await q<{ id: string }>("SELECT id FROM vod_uploads WHERE status = 'uploading' AND updated_at < ?", [cutoff]);
      for (const r of rows) {
        if (!F.UPLOAD_ID_RE.test(r.id)) continue;
        await F.removeUploadFiles(r.id);
        await exec("DELETE FROM vod_uploads WHERE id = ? AND status = 'uploading'", [r.id]);
      }
      if (rows.length > 0) this.log(`清理了 ${rows.length} 个 48 小时没动静的上传残留`);
    } catch (e) {
      this.log(`清理上传残留失败：${errMsg(e)}`);
    }
  }

  private cancelled(id: string): boolean {
    return this.cancelRequested.has(id) || this.stopped;
  }

  private async process(id: string): Promise<void> {
    let row = await getUpload(id);
    if (!row || (row.status !== "merging" && row.status !== "processing")) return;
    if (this.cancelled(id)) return;
    try {
      // 1. 成品已经做出来（上次在入库前被打断）→ 直接入库
      let produced: { finalPath: string; transcoded: boolean } = {
        finalPath: (await F.findOutput(id)) ?? "",
        transcoded: false,
      };
      // 2. 准备原片：网页上传合并分片；本地导入把只读导入根里的源文件复制到 files/<id>/source.<ext>
      //    （上次复制 / 合并完的源片已在则跳过；本地导入复制到一半被打断会重来）
      if (!produced.finalPath) {
        const src = F.sourcePath(id, row.ext);
        const isLocal = row.sourceType === "local_import";
        let sha256 = row.sha256;
        if (!(await F.fileExists(src))) {
          if (isLocal) {
            if (!row.sourcePath) throw new Error("本地导入源文件路径缺失，无法继续处理");
            const copied = await Local.copyImportSourceTo(row.sourcePath, src, {
              shouldAbort: () => this.cancelled(id),
              onProgress: (pct) => this.progress.set(id, pct),
            });
            sha256 = copied.sha256;
          } else {
            if (row.status === "processing") throw new Error("原文件不存在，无法继续处理，请重新上传");
            const received = await F.listParts(id, row.size, row.chunkSize);
            const total = U.chunkCount(row.size, row.chunkSize);
            if (received.length !== total) throw new Error(`分片不齐全（${received.length}/${total}），请重新上传`);
            sha256 = await this.merge(id, row);
          }
        }
        if (this.cancelled(id)) return;
        // 升级前合并好的老任务没有哈希：补算。然后核对客户端声明 / 导入时记录的哈希并兜底查重。
        if (!sha256) sha256 = await F.hashFileSha256(src, () => this.cancelled(id));
        await this.verifyAndRecordHash(id, row, sha256);
        if (this.cancelled(id)) return;
        await updateUploadFields(id, { status: "processing" });
        row = (await getUpload(id)) ?? row;
        await recordUploadEvent({
          uploadId: id,
          vodId: row.vodId,
          title: row.title,
          fileName: row.fileName,
          action: "processing_start",
          detail: { sourceType: row.sourceType },
        });
        if (this.cancelled(id)) return;
        produced = await this.produce(id, row, src);
      }
      if (this.cancelled(id)) return;
      const ready = await this.finalize(id, row, produced.finalPath, produced.transcoded);
      row.vodId = ready.vodId;
      await recordUploadEvent({
        uploadId: id,
        vodId: ready.vodId,
        title: row.title,
        fileName: row.fileName,
        action: "processing_ready",
        detail: {
          filePath: ready.filePath,
          fileSize: ready.fileSize,
          durationMs: ready.durationMs,
          width: ready.width,
          height: ready.height,
          vcodec: ready.vcodec,
          acodec: ready.acodec,
          transcoded: produced.transcoded,
        },
      });
      // 本地导入：仅处理成功 ready 且导入时勾选了删除源文件，才通过删除根删除导入源文件
      if (row.sourceType === "local_import" && row.deleteSource && row.sourcePath) {
        try {
          await Local.deleteImportSource(row.sourcePath);
          await recordUploadEvent({
            uploadId: id,
            vodId: ready.vodId,
            title: row.title,
            fileName: row.fileName,
            action: "local_source_deleted",
            detail: { path: row.sourcePath },
          });
        } catch (e) {
          const err = errMsg(e).slice(0, 255);
          await recordUploadEvent({
            uploadId: id,
            vodId: ready.vodId,
            title: row.title,
            fileName: row.fileName,
            action: "local_source_delete_failed",
            detail: { path: row.sourcePath, error: err },
          });
          this.log(`${id} 删除导入源文件失败：${err}`);
        }
      }
      this.log(`${id} 处理完成：${row.title}`);
    } catch (e) {
      const msg = errMsg(e).slice(0, 255);
      // 兜底查重拒绝 / 哈希不一致：这次传上来的分片、合并文件 / 复制副本、临时成品全部删掉（只保留失败提示），
      // 绝不能去删已有的那条已入库视频文件，也绝不删除本地导入的原始源文件。
      const rejectDuplicate =
        msg.includes("该视频已经上传过") || msg.includes("文件校验失败");
      if (rejectDuplicate) {
        await F.removeUploadFiles(id).catch(() => undefined);
      } else {
        // 其它失败清掉半成品；已取消（被删除）的不再写库
        for (const ext of [".mp4", ".webm"] as const) {
          await fs.promises.rm(F.tmpPathOf(F.outputPath(id, ext)), { force: true }).catch(() => undefined);
        }
      }
      if (this.cancelled(id)) return;
      await updateUploadFields(id, { status: "failed", error: msg }).catch(() => undefined);
      if (rejectDuplicate) {
        await recordUploadEvent({
          uploadId: id,
          vodId: row.vodId,
          title: row.title,
          fileName: row.fileName,
          action: "dedup_rejected",
          detail: { reason: msg },
        });
      }
      await recordUploadEvent({
        uploadId: id,
        vodId: row.vodId,
        title: row.title,
        fileName: row.fileName,
        action: "processing_failed",
        detail: { error: msg },
      });
      this.log(`${id} 处理失败：${msg}`);
    } finally {
      this.progress.delete(id);
    }
  }

  private async merge(id: string, row: VodUploadRow): Promise<string> {
    await updateUploadFields(id, { status: "merging" });
    await fs.promises.mkdir(F.fileDir(id), { recursive: true });
    // 上次合并到一半留下的临时文件先清掉
    await fs.promises.rm(`${F.sourcePath(id, row.ext)}.tmp`, { force: true });
    const merged = await F.mergeParts(id, row.size, row.chunkSize, row.ext, () => this.cancelled(id));
    return merged.sha256;
  }

  /**
   * 核对合并出来的原片哈希：与浏览器 init 时声明的哈希不一致 → 传输 / 计算有问题，失败让人重传；
   * 再查一遍库里有没有别的同哈希活跃任务 / 已入库视频（防并发或老数据绕过 init 的查重）。
   */
  private async verifyAndRecordHash(id: string, row: VodUploadRow, sha256: string): Promise<void> {
    if (row.sha256 && row.sha256 !== sha256) {
      throw new Error("文件校验失败：上传的内容与校验值不一致，请重新上传");
    }
    const dup = await q1<{ id: string }>(
      "SELECT id FROM vod_uploads WHERE sha256 = ? AND id <> ? AND status IN ('uploading', 'merging', 'processing', 'ready') LIMIT 1",
      [sha256, id],
    );
    if (dup) throw new Error("该视频已经上传过，无需重复上传");
    if (!row.sha256) {
      await updateUploadFields(id, { sha256 });
      row.sha256 = sha256;
    }
  }

  /** 探测编码，决定保留 / 重新封装 / 转码，产出成品文件 */
  private async produce(id: string, row: VodUploadRow, src: string): Promise<{ finalPath: string; transcoded: boolean }> {
    const info = await this.probe(id, src);
    const faststart = info?.mp4Like ? U.isFaststart(await F.readHead(src)) : false;
    const policy = U.normalizeTranscodePolicy((await getBizConfig()).vod_upload_transcode);
    const decision = U.decideAction(info, policy, faststart);
    if ("error" in decision) throw new Error(decision.error);
    const finalPath = F.outputPath(id, U.outExtOf(decision.action));
    const tmp = F.tmpPathOf(finalPath);
    await fs.promises.mkdir(F.fileDir(id), { recursive: true });
    await fs.promises.rm(finalPath, { force: true });
    await fs.promises.rm(tmp, { force: true });
    this.progress.set(id, 1);
    switch (decision.action) {
      case "keep":
      case "keep-webm":
        // 本来就能直接播：原片就是成品
        await fs.promises.rename(src, finalPath);
        break;
      case "remux":
        await this.ffmpeg(id, config.ffmpegPath, U.remuxArgs(src, tmp));
        await fs.promises.rename(tmp, finalPath);
        break;
      case "remux-audio":
        await this.ffmpeg(id, config.ffmpegPath, U.remuxAudioArgs(src, tmp));
        await fs.promises.rename(tmp, finalPath);
        break;
      case "transcode": {
        // 转码期间原片和成品并存：先确认磁盘放得下
        const free = await F.freeBytes(F.vodRoot());
        if (free !== null && free < row.size + 512 * U.MB) {
          throw new Error(`服务器磁盘空间不足（剩余 ${U.formatSize(free)}，转换约需 ${U.formatSize(row.size)}），请清理后重试`);
        }
        const durationSec = (info?.durationMs ?? 0) / 1000;
        let buf = "";
        await this.ffmpeg(id, config.ffmpegPath, U.transcodeArgs(src, tmp), (text) => {
          buf = (buf + text).slice(-4096);
          const sec = U.parseOutTimeSeconds(buf);
          if (sec !== null && durationSec > 0) {
            this.progress.set(id, Math.min(99, Math.max(1, Math.round((sec / durationSec) * 100))));
          }
        });
        await fs.promises.rename(tmp, finalPath);
        break;
      }
    }
    if (this.cancelled(id)) return { finalPath, transcoded: false };
    // 成品是另存的文件时，原片不再需要
    if (decision.action !== "keep" && decision.action !== "keep-webm") await fs.promises.rm(src, { force: true });
    return { finalPath, transcoded: decision.action === "transcode" };
  }

  /** 截封面 + 写入影视库（幂等：同一个上传只会有一条影视条目） */
  private async finalize(
    id: string,
    row: VodUploadRow,
    finalPath: string,
    transcoded: boolean,
  ): Promise<{
    vodId: string;
    filePath: string;
    fileSize: number;
    durationMs: number | null;
    width: number | null;
    height: number | null;
    vcodec: string | null;
    acodec: string | null;
  }> {
    const coverOk = await this.cover(id, finalPath);
    const info = await this.probe(id, finalPath);
    const url = `${U.LOCAL_URL_PREFIX}${id}`;
    const fields = {
      name: row.title || U.titleOf(row.fileName),
      cover: coverOk ? `/api/vod-cover/${id}` : null,
      category: row.category || "电影",
      sort: row.sort,
    };
    let vodId = row.vodId;
    if (!vodId) {
      // 上次入库后、回写上传记录前被打断：条目其实已经建了，复用它
      const dup = await q1<{ id: string }>("SELECT id FROM vod_sources WHERE url = ? LIMIT 1", [url]);
      vodId = dup?.id ?? null;
    }
    if (vodId) {
      await updateVodSource(vodId, { ...fields, tagIds: row.tagIds });
    } else {
      vodId = (await createVodSource({ ...fields, url, tagIds: row.tagIds })).id;
    }
    const st = await fs.promises.stat(finalPath);
    const filePath = path.relative(F.vodRoot(), finalPath);
    const durationMs = info?.durationMs ?? null;
    const width = info?.width ?? null;
    const height = info?.height ?? null;
    const vcodec = info?.vcodec ?? null;
    const acodec = info?.acodec ?? null;
    await updateUploadFields(id, {
      vod_id: vodId,
      status: "ready",
      error: null,
      file_path: filePath,
      file_size: st.size,
      duration_ms: durationMs,
      width,
      height,
      vcodec,
      acodec,
      transcoded: transcoded ? 1 : 0,
    });
    return { vodId, filePath, fileSize: st.size, durationMs, width, height, vcodec, acodec };
  }

  /**
   * 读编码 / 时长。返回 null 表示「服务器上没有 ffprobe，判断不了」，调用方按「原样保留」处理。
   *
   * ffprobe 没启动起来（spawn 报 ENOENT）时不能直接当成「没装」：资源紧张时 spawn 也可能报 ENOENT，
   * 可执行文件其实好好的。当成「没装」的话，这次上传就会跳过格式检查直接入库——坏文件、不是视频的文件
   * 也成了「可播放的视频」。所以以可执行文件在不在为准（U.binaryExists）：
   *   - 真不在 → 确实没装，维持「不做格式转换，按原文件提供播放」；
   *   - 在，只是没启动起来 → 重试一次；还不行就报错，让任务以 failed 结束（管理员可以点重试），绝不入库。
   */
  private async probe(id: string, file: string): Promise<ProbeInfo | null> {
    const bin = U.ffprobeBin();
    const args = ["-v", "error", "-print_format", "json", "-show_format", "-show_streams", file];
    let r = await this.spawnAndWait(id, bin, args, { timeoutMs: 60_000 });
    if (r.missing) {
      if (!(await U.binaryExists(bin))) {
        if (!VodUploadProcessor.warnedNoProbe) {
          VodUploadProcessor.warnedNoProbe = true;
          this.log("服务器上没有 ffprobe：上传的视频不做格式转换，按原文件提供播放");
        }
        return null;
      }
      // 可执行文件在，只是这次没启动起来：重试一次（任务已取消 / 服务在停：不再起新进程）
      if (this.cancelled(id)) throw new Error("已取消");
      r = await this.spawnAndWait(id, bin, args, { timeoutMs: 60_000 });
      if (r.missing) throw new Error("读不出视频信息（检测工具启动失败，请稍后重试）");
    }
    if (r.code !== 0) throw new Error("读不出视频信息（文件可能已损坏，或不是视频文件）");
    try {
      const info = U.parseProbe(JSON.parse(r.stdout || "null"));
      if (info) return info;
    } catch {
      /* 输出不是 JSON：按读不出处理 */
    }
    throw new Error("读不出视频信息（文件可能已损坏，或不是视频文件）");
  }

  /** 截一帧当封面；截不到不算失败（条目照样入库，只是没有封面） */
  private async cover(id: string, video: string): Promise<boolean> {
    const out = F.coverPath(id);
    const tmp = F.tmpPathOf(out);
    // 先建好目录：ffmpeg 不会替我们建目录
    await fs.promises.mkdir(path.dirname(out), { recursive: true });
    try {
      await this.ffmpeg(id, config.ffmpegPath, U.thumbnailArgs(video, tmp, 1));
    } catch {
      // 不到 1 秒的视频：从头截
      try {
        await this.ffmpeg(id, config.ffmpegPath, U.thumbnailArgs(video, tmp, 0));
      } catch {
        return false;
      }
    }
    if (!(await F.fileExists(tmp))) return false;
    await fs.promises.mkdir(path.dirname(out), { recursive: true });
    await fs.promises.rename(tmp, out);
    return true;
  }

  /**
   * 跑一次 ffmpeg，非 0 退出抛错（带 stderr 的最后一行）。
   *
   * spawn 报 ENOENT 时先确认可执行文件在不在（资源紧张时 spawn 也可能报 ENOENT，不能直接当成没装）：
   * 在 → 只是没启动起来，提示稍后重试（任务失败是安全的，管理员可以点重试）；不在 → 确实没装。
   */
  private async ffmpeg(id: string, bin: string, args: string[], onStdout?: (text: string) => void): Promise<void> {
    const r = await this.spawnAndWait(id, bin, args, { onStdout });
    if (r.missing) {
      if (await U.binaryExists(bin)) throw new Error("转换失败（ffmpeg 启动失败，请稍后重试）");
      throw new Error("服务器上没有 ffmpeg，无法转换视频格式");
    }
    if (r.code !== 0 || r.timedOut) {
      const detail = r.stderr.trim().split("\n").pop()?.trim() ?? "";
      throw new Error(`转换失败（ffmpeg ${r.timedOut ? "超时" : `退出码 ${r.code}`}）${detail ? `：${detail}` : ""}`.slice(0, 255));
    }
  }

  private async spawnAndWait(
    id: string,
    bin: string,
    args: string[],
    opts: { timeoutMs?: number; onStdout?: (text: string) => void } = {},
  ): Promise<{ code: number | null; signal: string | null; stdout: string; stderr: string; missing: boolean; timedOut: boolean }> {
    return new Promise((resolve) => {
      // 标准输出一律接管道：ffprobe 的结果打在标准输出上（即使不要进度也要读）
      // 生产环境设置 VOD_FFMPEG_NICE 后让 VOD 的 ffmpeg/ffprobe 低优先级运行，直播高峰时先保推流和转封装。
      const niceLevel = Number(process.env.VOD_FFMPEG_NICE ?? "");
      const useNice = process.platform === "linux" && Number.isFinite(niceLevel) && niceLevel > 0;
      const child = useNice
        ? spawn("nice", ["-n", String(Math.trunc(niceLevel)), bin, ...args], { stdio: ["ignore", "pipe", "pipe"] })
        : spawn(bin, args, { stdio: ["ignore", "pipe", "pipe"] });
      const set = this.children.get(id) ?? new Set<ChildProcess>();
      set.add(child);
      this.children.set(id, set);
      let stdout = "";
      let stderr = "";
      let timedOut = false;
      let settled = false;
      const timer = opts.timeoutMs
        ? setTimeout(() => {
            timedOut = true;
            child.kill("SIGKILL");
          }, opts.timeoutMs)
        : null;
      const finish = (code: number | null, signal: string | null) => {
        if (settled) return;
        settled = true;
        if (timer) clearTimeout(timer);
        set.delete(child);
        if (set.size === 0) this.children.delete(id);
        resolve({ code, signal, stdout, stderr, missing: false, timedOut });
      };
      child.stdout?.on("data", (c: Buffer) => {
        const text = c.toString();
        // 不需要进度的调用只留开头 1MB（ffprobe 的 JSON 远小于它）
        if (opts.onStdout) opts.onStdout(text);
        else if (stdout.length < 1024 * 1024) stdout += text.slice(0, 1024 * 1024 - stdout.length);
      });
      child.stderr?.on("data", (c: Buffer) => {
        if (stderr.length < 8192) stderr += c.toString().slice(0, 8192 - stderr.length);
      });
      child.on("error", (e: NodeJS.ErrnoException) => {
        if (settled) return;
        if (e.code === "ENOENT") {
          // spawn 报 ENOENT：不一定是可执行文件不存在（资源紧张时也会报它）。
          // 这里只标出来，由调用方去看可执行文件到底在不在，再决定算「没装」还是「跑失败」
          settled = true;
          if (timer) clearTimeout(timer);
          set.delete(child);
          resolve({ code: null, signal: null, stdout: "", stderr: "", missing: true, timedOut: false });
          return;
        }
        finish(null, null);
      });
      child.on("close", (code, signal) => finish(code, signal));
    });
  }

  private static warnedNoProbe = false;

  private log(msg: string): void {
    // eslint-disable-next-line no-console
    console.log(`[vod-upload] ${msg}`);
  }
}

function errMsg(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}
