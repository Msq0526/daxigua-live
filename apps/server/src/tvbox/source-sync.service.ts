/**
 * 源目录自动同步：把源文件放进项目的 sources/ 目录，平台自己识别、拉取、探活、打标签，并定时和源保持一致。
 *
 * 相当于「内容源管理 → 批量导入 → 上传文件」的自动化版本，做在平台进程里：
 *   - 每 30 秒扫一眼目录。新放进来的、内容改过的文件，连续两次扫描大小和修改时间都没变才处理
 *    （避开正在拷贝 / 另存到一半的文件）；
 *   - 每个文件 = 「订阅源」里的一条（按文件名对应，改名就是新的源）；文件名以 _ 开头 = 暂停；
 *   - 每隔 SOURCES_SYNC_INTERVAL_MINUTES（默认 30）把每个源同步一轮：读文件 → 展开订阅链接 →
 *     和平台里这个源名下的内容对比（source-sync-plan.ts）→ 新增的探活后建出来、换了地址的原地更新、
 *     源里没有的移除（带骤减保护）；
 *   - 已导入频道的持续探活由 RoomHealthService 负责，这里不重复探活。
 *
 * 文件从目录里删掉 = 停止同步，已导入的内容保留（后台可以手动删）。
 * 聚合站那种要登录的源不在这里，仍由同步机器人负责。
 */
import { Injectable, Logger, OnModuleDestroy, OnModuleInit } from "@nestjs/common";
import fs from "node:fs";
import path from "node:path";
import { ErrorCode } from "@starlive/shared";
import { genId, writeAdminAuditLog } from "../common/audit";
import { BizException } from "../common/errors";
import { exec, q, q1 } from "../common/mysql";
import { createRedirectRoom, deleteRoomsBatch } from "../common/room-store";
import { config } from "../config/config";
import { classifyChannel } from "../content-import/auto-classify";
import { addContentTag, deleteContentTags } from "../tags/tag-store";
import { createVodSource, deleteVodSource, listExistingVodUrls, listVodBySub } from "../vod/vod-store";
import {
  isPausedSourceFile,
  isSourceFile,
  resolveSourceFile,
  sourceDisplayName,
  sourceFileKey,
  SOURCE_MAX_BYTES,
  SOURCE_MAX_FILES,
  SourceFileError,
  type ResolvedSource,
  type SourceEntry,
} from "./source-file";
import { normalizePlaybackUrl } from "./channel-dedupe";
import { planSourceSync, type SourceSyncPlan } from "./source-sync-plan";
import {
  bindSubRooms,
  countSubBindings,
  createTvboxSub,
  getSubBySourceFile,
  getTvboxSub,
  listAutoSyncSubs,
  listDueSyncSubs,
  listOrphanDirSubs,
  listOtherRoomTitles,
  listSubRooms,
  unbindSubRooms,
  updateSubSyncState,
  type SubSyncSummary,
  type TvboxSub,
} from "./tvbox-sub-store";
import { ensureTag } from "./tvbox.service";
import { nameFromBareUrl, probeTxtEntries } from "./txt-import.service";

/** 源目录状态（后台展示用） */
export interface SourceDirStatus {
  enabled: boolean;
  /** 目录的完整路径（相对进程工作目录解析后的；Docker 里是 /app/sources） */
  dir: string;
  exists: boolean;
  /** 目录里的源文件数（不含暂停的） */
  fileCount: number;
  pausedCount: number;
  intervalMinutes: number;
  lastScanAt: number | null;
  /** 目录读不了、文件数超限之类的说明 */
  error: string | null;
}

const SCAN_INTERVAL_MS = 30_000;
/** 自动同步建出来的直播间归「精彩直播」（和上传导入一致） */
const SYNC_CATEGORY = "精彩直播";
const UNKNOWN_FORMAT_MSG =
  "识别不出任何频道：支持 TVBox txt（名称,地址）、M3U、纯地址行、订阅链接、config.json、测活 JSON";
/** 审计日志和「创建人」里用的名义主体 */
const SYSTEM_ACTOR = "system";

/** 自动同步建出来的内容挂在谁名下：最早的一个超管（平台还没有管理员时本轮不建） */
async function pickSystemOwnerId(): Promise<string | null> {
  const row = await q1<{ id: string }>(
    "SELECT id FROM users WHERE disabled = 0 AND banned = 0 AND (is_super_admin = 1 OR role_id = 'super_admin') ORDER BY created_at ASC, id ASC LIMIT 1",
  );
  return row?.id ?? null;
}

function cleanName(name: string): string {
  return (name ?? "").replace(/[\r\n]+/g, " ").trim();
}

@Injectable()
export class SourceSyncService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(SourceSyncService.name);
  private timer: NodeJS.Timeout | null = null;
  private ticking = false;
  /** 正在同步的订阅（同一个源不重叠） */
  private readonly syncing = new Set<string>();
  /** 处理过内容的文件签名（大小:修改时间） */
  private readonly settled = new Map<string, string>();
  /** 第一次看到的文件签名：下次扫描还是它才处理 */
  private readonly pending = new Map<string, string>();
  private status: SourceDirStatus = {
    enabled: config.sourcesSyncEnabled,
    dir: path.resolve(config.sourcesDir),
    exists: false,
    fileCount: 0,
    pausedCount: 0,
    intervalMinutes: Math.round(config.sourcesSyncIntervalMs / 60_000),
    lastScanAt: null,
    error: null,
  };

  getStatus(): SourceDirStatus {
    return { ...this.status };
  }

  async onModuleInit(): Promise<void> {
    if (!config.sourcesSyncEnabled) {
      this.logger.log("源目录自动同步已关闭（SOURCES_SYNC_ENABLED=false）");
      return;
    }
    this.logger.log(`源目录自动同步：${this.status.dir}（每 ${this.status.intervalMinutes} 分钟同步一轮）`);
    this.timer = setInterval(() => void this.tick().catch((e: unknown) => this.logError("扫描源目录", e)), SCAN_INTERVAL_MS);
    // 不持有事件循环：进程可正常退出
    this.timer.unref?.();
    void this.tick().catch((e: unknown) => this.logError("扫描源目录", e));
  }

  onModuleDestroy(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  private logError(what: string, e: unknown): void {
    this.logger.error(`${what}出错: ${e instanceof Error ? e.message : String(e)}`);
  }

  /** 一轮：先看目录（登记新源 / 发现删除），再把到点的源同步掉 */
  async tick(): Promise<void> {
    if (this.ticking) return;
    this.ticking = true;
    try {
      await this.scan();
      await this.runDue();
    } finally {
      this.ticking = false;
    }
  }

  /* ---------------- 目录扫描 ---------------- */

  private async scan(): Promise<void> {
    const dir = config.sourcesDir;
    const st = this.status;
    st.lastScanAt = Date.now();

    let names: string[];
    try {
      names = fs.readdirSync(dir);
    } catch (e) {
      const code = (e as NodeJS.ErrnoException).code;
      st.exists = false;
      st.fileCount = 0;
      st.pausedCount = 0;
      st.error = code === "ENOENT" ? null : `源目录读取失败：${(e as Error).message}`;
      // 目录没了等同于文件全没了：挂着的源都停掉（已导入的内容保留）
      this.settled.clear();
      this.pending.clear();
      await this.deactivateMissing(new Set());
      return;
    }
    st.exists = true;
    st.error = null;

    let files = names.filter((n) => isSourceFile(n)).sort();
    if (files.length > SOURCE_MAX_FILES) {
      st.error = `源目录里有 ${files.length} 个源文件，只处理按文件名排序的前 ${SOURCE_MAX_FILES} 个`;
      files = files.slice(0, SOURCE_MAX_FILES);
    }
    st.fileCount = files.filter((n) => !isPausedSourceFile(n)).length;
    st.pausedCount = files.length - st.fileCount;

    for (const name of files) {
      let size: number;
      let mtime: number;
      try {
        const stat = fs.statSync(path.join(dir, name));
        if (!stat.isFile()) continue;
        size = stat.size;
        mtime = Math.floor(stat.mtimeMs);
      } catch {
        continue; // 扫描的间隙被删了：下一轮再说
      }
      const sig = `${size}:${mtime}`;
      if (this.settled.get(name) === sig) continue;
      if (this.pending.get(name) !== sig) {
        // 第一次看到这个内容：等下一次扫描确认它没在变
        this.pending.set(name, sig);
        continue;
      }
      try {
        await this.adopt(name, sig, size);
        this.pending.delete(name);
        this.settled.set(name, sig);
      } catch (e) {
        // 没登记成功：下一轮重新来（不然要等文件再变一次才会被处理）
        this.pending.delete(name);
        this.logError(`登记源文件「${name}」`, e);
        st.error = `源文件「${name}」登记失败：${e instanceof Error ? e.message : String(e)}`;
      }
    }

    // 目录里已经没有的文件：忘掉它的签名
    const presentNames = new Set(files);
    for (const n of [...this.settled.keys(), ...this.pending.keys()]) {
      if (!presentNames.has(n)) {
        this.settled.delete(n);
        this.pending.delete(n);
      }
    }
    const present = new Set(files.map((n) => sourceFileKey(n)));
    await this.deactivateMissing(present);
  }

  /** 一个内容稳定下来的源文件：对应到一条订阅（没有就建），并决定要不要马上同步 */
  private async adopt(fileName: string, sig: string, size: number): Promise<void> {
    const key = sourceFileKey(fileName);
    const displayName = sourceDisplayName(fileName);
    let sub = await getSubBySourceFile(key);

    if (isPausedSourceFile(fileName)) {
      // 暂停：只停定时同步，订阅和已导入的内容都留着；去掉开头的下划线就恢复
      if (sub && sub.autoSync) await updateSubSyncState(sub.id, { autoSync: false, nextSyncAt: null });
      return;
    }
    if (size > SOURCE_MAX_BYTES) {
      // 太大就不读内容了，把原因写在订阅上让人看见；文件改小后自动恢复
      if (!sub) sub = await this.createSubFor(key, displayName, false);
      await updateSubSyncState(sub.id, {
        autoSync: false,
        nextSyncAt: null,
        lastSyncOk: false,
        lastSyncError: `文件有 ${(size / 1024 / 1024).toFixed(1)}MB，超过 ${SOURCE_MAX_BYTES / 1024 / 1024}MB 上限，没有读取`,
      });
      return;
    }

    if (!sub) {
      // 文件是新名字。内容（大小 + 修改时间）和某条「源文件已经不在了」的订阅上次同步的一模一样，
      // 就是同一个文件改了名：沿用那条订阅（频道不用重导），只改名字和对应的文件
      const renamed = await this.findRenamed(sig);
      if (renamed) {
        await updateSubSyncState(renamed.id, {
          name: displayName,
          subUrl: `dir://${key}`.slice(0, 512),
          autoSync: true,
          syncSourceFile: key,
          nextSyncAt: Date.now(),
        });
        this.logger.log(`源目录：「${renamed.name}」改名为「${fileName}」，沿用原来的订阅继续同步`);
        return;
      }
      await this.createSubFor(key, displayName, true);
      this.logger.log(`源目录：发现新源「${fileName}」，马上同步`);
      return;
    }
    // 已有的源：内容和上次同步成功时一样，就按原来的节奏；不一样（或之前被停掉过）才马上同步
    const sameAsLastSync = sub.lastSyncOk === true && sub.lastSyncSummary?.fileSig === sig;
    const patch: Parameters<typeof updateSubSyncState>[1] = { autoSync: true, syncSourceFile: key };
    if (!sameAsLastSync || sub.nextSyncAt === null) {
      patch.nextSyncAt = Date.now();
      this.logger.log(`源目录：「${fileName}」有更新，马上同步`);
    }
    if (sub.name !== displayName) patch.name = displayName;
    await updateSubSyncState(sub.id, patch);
  }

  /** 改了名的文件对应哪条旧订阅：已停止同步的源目录订阅里，上次同步的文件签名和它一样的那个 */
  private async findRenamed(sig: string): Promise<TvboxSub | null> {
    const orphans = await listOrphanDirSubs();
    return orphans.find((s) => s.lastSyncSummary?.fileSig === sig) ?? null;
  }

  /**
   * 后台删掉了某条订阅：让它对应的文件回到「没见过」的状态。
   * 文件还留在目录里 → 接下来两次扫描会重新登记、重新同步（目录里有文件 = 有这个源）；
   * 已经移走的本来就不会再出现。
   */
  forgetSource(key: string): void {
    for (const name of [key, `_${key}`]) {
      this.settled.delete(name);
      this.pending.delete(name);
    }
  }

  private createSubFor(key: string, displayName: string, autoSync: boolean): Promise<TvboxSub> {
    return createTvboxSub({
      id: genId("sub_"),
      name: displayName,
      subUrl: `dir://${key}`.slice(0, 512),
      channelCount: 0,
      createdBy: SYSTEM_ACTOR,
      autoSync,
      syncSourceFile: key,
      nextSyncAt: autoSync ? Date.now() : null,
    });
  }

  /** 挂着定时同步、但源文件已经不在目录里的：停掉（已导入的内容保留） */
  private async deactivateMissing(present: Set<string>): Promise<void> {
    const active = await listAutoSyncSubs();
    for (const s of active) {
      if (present.has(s.syncSourceFile ?? "")) continue;
      await updateSubSyncState(s.id, { autoSync: false, syncSourceFile: null, nextSyncAt: null });
      this.logger.log(`源目录：「${s.name}」的源文件已经不在目录里，停止同步（已导入的内容保留）`);
    }
  }

  /* ---------------- 同步 ---------------- */

  /** 到点的源逐个同步（串行：不对多个源同时探活、拉取；一个失败不影响别的） */
  private async runDue(): Promise<void> {
    const due = await listDueSyncSubs(Date.now());
    for (const sub of due) {
      if (this.syncing.has(sub.id)) continue;
      await this.syncSub(sub, "schedule", SYSTEM_ACTOR).catch((e: unknown) => this.logError(`同步「${sub.name}」`, e));
    }
  }

  /**
   * 后台「立即同步」：现在就把这个源同步一轮。
   * force = 管理员确认过「源确实缩水了」：不再拦骤减保护，照常移除。
   */
  async syncNow(subId: string, actor: string, force = false): Promise<SubSyncSummary> {
    const sub = await getTvboxSub(subId);
    if (!sub) throw new BizException(ErrorCode.NOT_FOUND, "订阅不存在");
    if (!sub.syncSourceFile) throw new BizException(ErrorCode.INVALID_AMOUNT, "这条订阅不是来自源目录，没有可同步的源文件");
    if (this.syncing.has(sub.id)) throw new BizException(ErrorCode.INVALID_AMOUNT, "这个源正在同步，稍后再试");
    if (!fs.existsSync(this.locateFile(sub.syncSourceFile))) {
      throw new BizException(ErrorCode.INVALID_AMOUNT, "源文件已经不在源目录里了（放回去才会继续同步）");
    }
    return this.syncNowInner(sub, actor, force);
  }

  private async syncNowInner(sub: TvboxSub, actor: string, force: boolean): Promise<SubSyncSummary> {
    // 手动触发时失败会直接抛出，所以这里拿到的要么是结果、要么不会返回
    const summary = await this.syncSub(sub, "manual", actor, { force });
    if (!summary) throw new BizException(ErrorCode.INTERNAL, "同步没有完成，请刷新后查看这个源的同步结果");
    return summary;
  }

  /** 源文件的实际路径：正常是「文件名」，暂停的是「_文件名」 */
  private locateFile(key: string): string {
    const dir = config.sourcesDir;
    const normal = path.join(dir, key);
    if (fs.existsSync(normal)) return normal;
    return path.join(dir, `_${key}`);
  }

  /** 文件名里只有路径分隔符之类、想跳出源目录的：直接不认（目录里的文件名来自 readdir，正常不会有） */
  private safeKey(key: string): boolean {
    return !!key && !key.includes("/") && !key.includes("\\") && key !== "." && key !== "..";
  }

  /**
   * 同步一个源。成功和失败都写回订阅行和审计日志。
   * 手动触发的失败会抛出业务错误给后台看；定时同步的失败只记下来（返回 null），不打断别的源。
   */
  async syncSub(
    sub: TvboxSub,
    trigger: "schedule" | "manual",
    actor: string,
    opts: { force?: boolean } = {},
  ): Promise<SubSyncSummary | null> {
    const key = sub.syncSourceFile ?? "";
    const finish = (patch: Parameters<typeof updateSubSyncState>[1]) =>
      updateSubSyncState(sub.id, { nextSyncAt: Date.now() + config.sourcesSyncIntervalMs, ...patch });
    this.syncing.add(sub.id);
    try {
      if (!this.safeKey(key)) throw new SourceFileError("这条订阅没有对应的源文件");
      const full = this.locateFile(key);
      let stat: fs.Stats;
      try {
        stat = await fs.promises.stat(full);
      } catch {
        throw new SourceFileError("源文件已经不在源目录里了（放回去才会继续同步）");
      }
      if (stat.size > SOURCE_MAX_BYTES) {
        throw new SourceFileError(`文件有 ${(stat.size / 1024 / 1024).toFixed(1)}MB，超过 ${SOURCE_MAX_BYTES / 1024 / 1024}MB 上限，没有读取`);
      }
      const sig = `${stat.size}:${Math.floor(stat.mtimeMs)}`;
      const text = await fs.promises.readFile(full, "utf8");
      const resolved = await resolveSourceFile(text);
      if (resolved.live.length + resolved.vod.length === 0) throw new SourceFileError(UNKNOWN_FORMAT_MSG);

      // 全局按地址去重的「已占用地址」：别的订阅的 redirect 房 + 后台外部直播源的源地址
      // （本订阅名下的房间单独由 ownedRooms 处理，不放进这里，避免把自己的房当成占用者）。
      const [ownedRooms, otherTitles, otherRoomUrls, externalUrls, ownedVod, existingVodUrls, ownerId] =
        await Promise.all([
          listSubRooms(sub.id),
          listOtherRoomTitles(sub.id),
          q<{ playback_url: string | null }>(
            `SELECT r.playback_url FROM rooms r
              WHERE r.room_type = 'redirect' AND r.banned = 0
                AND r.playback_url IS NOT NULL AND r.playback_url <> ''
                AND NOT EXISTS (
                  SELECT 1 FROM tvbox_sub_rooms s WHERE s.room_id = r.id AND s.sub_id = ?
                )`,
            [sub.id],
          ).catch(() => []),
          q<{ source_url: string | null; origin_url: string | null }>(
            `SELECT source_url, origin_url FROM external_sources`,
          ).catch(() => []),
          listVodBySub(sub.id),
          listExistingVodUrls(resolved.vod.map((v) => v.url)),
          pickSystemOwnerId(),
        ]);
      const occupiedUrls = new Set<string>();
      for (const r of otherRoomUrls) {
        const key = normalizePlaybackUrl(r.playback_url ?? "");
        if (key) occupiedUrls.add(key);
      }
      for (const s of externalUrls) {
        const key = normalizePlaybackUrl(s.source_url ?? "");
        if (key) occupiedUrls.add(key);
        const originKey = normalizePlaybackUrl(s.origin_url ?? "");
        if (originKey) occupiedUrls.add(originKey);
      }
      const plan = planSourceSync({
        live: resolved.live,
        vod: resolved.vod,
        ownedRooms,
        otherTitles,
        occupiedUrls,
        ownedVod,
        existingVodUrls,
        allowMassRemoval: opts.force === true,
      });
      if (!ownerId && plan.add.length + plan.vodAdd.length > 0) {
        throw new SourceFileError("平台还没有管理员账号，自动同步的内容没法定房主；先用网页初始化创建管理员");
      }

      const summary = await this.apply(sub, plan, resolved, ownerId ?? "");
      summary.fileSig = sig;
      const channelCount = ownedRooms.length - plan.removeRoomIds.length + summary.added;
      await finish({
        channelCount,
        lastSyncAt: Date.now(),
        lastSyncOk: true,
        lastSyncError: null,
        lastSyncSummary: summary,
      });
      this.logger.log(
        `源目录：「${sub.name}」同步完成（${trigger}）：新增 ${summary.added}、更新 ${summary.updated}、` +
          `移除 ${summary.removed}${summary.removalHeld ? `（清单骤减，${summary.heldCount} 条未移除）` : ""}、` +
          `重复 ${summary.duplicated}、探活不过 ${summary.dead}`,
      );
      await writeAdminAuditLog("tvbox.sub_sync", actor, {
        id: sub.id,
        name: sub.name,
        file: key,
        trigger,
        forced: opts.force === true,
        ok: true,
        ...summary,
      }).catch(() => undefined);
      return summary;
    } catch (e) {
      const msg =
        e instanceof SourceFileError ? e.message : `同步出错：${e instanceof Error ? e.message : String(e)}`;
      await finish({
        lastSyncAt: Date.now(),
        lastSyncOk: false,
        lastSyncError: msg.slice(0, 500),
      }).catch((err: unknown) => this.logError(`写入「${sub.name}」的同步结果`, err));
      this.logger.warn(`源目录：「${sub.name}」同步失败：${msg}`);
      await writeAdminAuditLog("tvbox.sub_sync", actor, {
        id: sub.id,
        name: sub.name,
        file: key,
        trigger,
        ok: false,
        error: msg.slice(0, 200),
      }).catch(() => undefined);
      if (trigger === "manual") throw new BizException(ErrorCode.INVALID_AMOUNT, msg);
      return null;
    } finally {
      this.syncing.delete(sub.id);
    }
  }

  /** 按对比结果改平台：换地址 → 新增（先探活）→ 移除 → 点播 */
  private async apply(
    sub: TvboxSub,
    plan: SourceSyncPlan,
    resolved: ResolvedSource,
    ownerId: string,
  ): Promise<SubSyncSummary> {
    const summary: SubSyncSummary = {
      format: resolved.format,
      parsed: resolved.parsed,
      truncated: resolved.truncated,
      added: 0,
      updated: plan.update.length,
      kept: plan.kept,
      dead: 0,
      duplicated: plan.duplicated,
      removed: 0,
      vodAdded: 0,
      vodRemoved: 0,
      removalHeld: plan.removalHeld,
      heldCount: plan.heldCount,
      linkFailed: resolved.linkFailed,
      fileSig: "",
    };

    // 1) 同名换了地址：原地更新，房间 ID 不变；顺手清掉死链标记，健康检查会很快重新确认
    for (const u of plan.update) {
      await exec("UPDATE rooms SET playback_url = ?, updated_at = ?, last_check_failed = 0 WHERE id = ?", [
        u.url,
        Date.now(),
        u.roomId,
      ]);
    }

    // 2) 新增：先探活，连不上的不进（和手动导入一致）
    const candidates = [...plan.add, ...plan.vodAdd];
    const aliveUrls = new Set<string>();
    let deadCount = 0;
    if (candidates.length > 0) {
      const probed = await probeTxtEntries(
        candidates.map((e) => ({ name: e.name, url: e.url })),
        { timeoutMs: 5000, concurrency: 8 },
      );
      deadCount = probed.dead.length;
      for (const a of probed.alive) aliveUrls.add(a.url);
    }
    summary.dead = deadCount;

    const newRoomIds: string[] = [];
    for (const e of plan.add) {
      if (!aliveUrls.has(e.url)) continue;
      const roomId = genId("room_");
      await createRedirectRoom({
        id: roomId,
        title: cleanName(e.name).slice(0, 120) || "未命名频道",
        ownerId,
        category: SYNC_CATEGORY,
        status: "idle",
        playbackUrl: e.url,
      });
      // 自动归类标签：按域名特征 / 清单分组 / 名称关键词，标签不存在自动创建
      const tag = await ensureTag(classifyChannel(e.name, e.url, e.genre));
      await addContentTag("tvbox_channel", roomId, tag.id);
      newRoomIds.push(roomId);
    }
    summary.added = newRoomIds.length;
    await bindSubRooms(sub.id, [...newRoomIds, ...plan.update.map((u) => u.roomId)]);

    // 3) 源里已经没有的：先和本订阅解绑；还有别的订阅在用的房间留着，没人用的删掉
    if (plan.removeRoomIds.length > 0) {
      await unbindSubRooms(sub.id, plan.removeRoomIds);
      const bindings = await countSubBindings(plan.removeRoomIds);
      const gone = plan.removeRoomIds.filter((id) => (bindings.get(id) ?? 0) === 0);
      await deleteRoomsBatch(gone);
      for (const id of gone) await deleteContentTags("tvbox_channel", id).catch(() => undefined);
      summary.removed = plan.removeRoomIds.length;
    }

    // 4) 点播：进影视库（会员门禁不变），记下是这个源带进来的
    for (const e of plan.vodAdd) {
      if (!aliveUrls.has(e.url)) continue;
      const tag = await ensureTag(classifyChannel(e.name, e.url, e.genre));
      await createVodSource({
        name: cleanName(e.name).slice(0, 120) || nameFromBareUrl(e.url, 1),
        url: e.url,
        tagIds: [tag.id],
        subId: sub.id,
      });
      summary.vodAdded += 1;
    }
    for (const id of plan.vodRemoveIds) {
      await deleteVodSource(id);
      summary.vodRemoved += 1;
    }
    return summary;
  }
}
