/**
 * 导入频道转推（redirect 房：源为第三方 flv/m3u8 直链）。
 *
 * 为什么要有转推：
 * 1) 协议统一——App 播放器（expo-video）只支持 HLS，flv 直链播不了；
 * 2) 签名/时效——聚合站直链带短时效签名，直链透传过期即黑屏；转推用启动时的签名，
 *    流固化到 MediaMTX 后观众侧与签名无关；
 * 3) CORS/跨域——服务端拉流不受浏览器限制。
 *
 * 生命周期（2026-11-25 起默认「常驻」）：
 * - 房间在播（status=active）就一直推，跟有没有观众无关：服务启动时自动拉起全部在播频道，
 *   之后每 20 秒对账一次——在播缺进程就补、进程挂了就按退避重试、房间下播/被封才停。
 * - 「在播 / 下播」由巡检（RoomHealthService）看服务器自己转推出来的流有没有新画面来决定：
 *   流断了房间置 idle，这里就停推；源恢复后巡检调 restartPull 重新拉起，等流出了画面才把房间置回在播。
 *   观众看到的播放地址恒为 restreamPath(roomId)（/hls/od_<roomId>/index.m3u8），源站地址不下发。
 * - 宽限期：转推起不满 idleGraceMs（90 秒）时，对账不会因为房间不在播就掐它
 *   （巡检重新拉起后要等流出了画面才会把房间置回在播，这期间房间还是 idle），
 *   超过宽限期仍不在播才停。被封 / 被删 / 播放源换了不受宽限期保护，照旧立即停。
 * - 源地址被同步机器人刷新（新签名）时，对账检测到 URL 变了会自动用新地址重启。
 * - `OD_ALWAYS_ON=0` 可退回旧的「按需」模式：观众打开房间才拉，无观众 OD_IDLE_KILL_MINUTES
 *   分钟后回收。
 *
 * 路径命名 od_<roomId>，鉴权钩子（stream.controller hook）对 od_ 前缀放行
 * （校验 roomId 对应 redirect 房存在）。
 */
import { Injectable, Logger, type OnModuleDestroy, type OnModuleInit } from "@nestjs/common";
import { spawn, type ChildProcessByStdio } from "child_process";
import type { Readable } from "stream";
import { ErrorCode } from "@starlive/shared";
import { BizException } from "../common/errors";
import { getRoom } from "../common/room-store";
import { q } from "../common/mysql";
import { config } from "../config/config";

const UA =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Safari/537.36";

/** stdout 忽略（flv 无尽输出防内存积压），stderr 保留供 DTS 检测 */
type PullProc = ChildProcessByStdio<null, null, Readable>;

interface PullRec {
  proc: PullProc;
  startedAt: number;
  transcode: boolean;
  /** 启动时使用的源地址：源被刷新后与房间当前地址不一致 → 需要用新地址重启 */
  src: string;
  /** 连续失败次数（成功跑稳后清零），用于退避 */
  retries: number;
  /** 下一次允许尝试的时间（失败退避） */
  nextAttemptAt: number;
}

/** 失败退避：3s 起，每次翻倍，最长 60s（源站抖动时快速恢复，源真没了也不会疯狂重试） */
export function retryDelayMs(retries: number): number {
  return Math.min(60_000, 3_000 * 2 ** Math.max(0, Math.min(retries, 5)));
}

/**
 * redirect 房的 playback_url 是不是「第三方直链」（http / https 开头的绝对地址）。
 * 后台「外部直播源」建的房间写的是平台自己转推出来的相对地址（/hls/ext_…/index.m3u8）：
 * 那是给观众看的播放地址，不是源——拉它没有播放凭据，只会 403。
 */
export function isDirectSourceUrl(url: string | null | undefined): url is string {
  return /^https?:\/\//i.test(url ?? "");
}

/**
 * 是不是「服务器替它转推」的导入频道：redirect 房 + 源是第三方直链。
 * 这类频道的观众一律看服务器自己转推出来的流，不看源站地址（源地址也不再下发给观众）。
 */
export function isRestreamRoom(room: {
  roomType?: string;
  playbackUrl?: string | null;
} | null | undefined): boolean {
  return !!room && room.roomType === "redirect" && isDirectSourceUrl(room.playbackUrl);
}

/** 服务器转推出来的播放地址（观众看到的地址；拉取时由 /hls 反代校验播放凭据） */
export function restreamPath(roomId: string): string {
  return `/hls/od_${roomId}/index.m3u8`;
}

@Injectable()
export class OnDemandPullService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(OnDemandPullService.name);
  /** roomId → 转推进程 */
  private readonly procs = new Map<string, PullRec>();
  /** roomId → 最后一次观众触发时间（仅按需模式使用） */
  private readonly lastActive = new Map<string, number>();
  /** roomId → 是否已自动升级转码（直拷 DTS 报错后升级一次，防循环升级） */
  private readonly upgraded = new Set<string>();
  /** 运行超过这个时长视为「跑稳了」，失败计数清零 */
  private readonly stableMs = 60_000;
  /**
   * 刚拉起的转推至少观察这么久：巡检探到源恢复后重新拉起的转推，要等服务器自己的流出了画面
   * 房间才会被置回在播——这段时间对账不能因为房间还是 idle 就掐它。只是最多晚停 90 秒，极少发生。
   */
  private readonly idleGraceMs = 90_000;
  private sweepTimer: NodeJS.Timeout | null = null;
  private bootTimer: NodeJS.Timeout | null = null;
  /** 常驻模式：房间在播就一直推（默认开）；设 OD_ALWAYS_ON=0 退回按需 */
  private readonly alwaysOn = (process.env.OD_ALWAYS_ON ?? "1") !== "0";

  get alwaysOnMode(): boolean {
    return this.alwaysOn;
  }

  /** 这间房的转推是什么时候起的；没有在推返回 undefined（巡检据此认出「转推重启了」） */
  pullStartedAt(roomId: string): number | undefined {
    return this.procs.get(roomId)?.startedAt;
  }
  /**
   * 并发上限：常驻模式默认不设上限（要求是「在播就必须推」）；
   * 机器带宽/内存吃紧时用 OD_MAX_PULLS 显式限制（超出的频道会排队，等有槽位再拉）。
   */
  private readonly maxPulls = Number(
    process.env.OD_MAX_PULLS ?? (this.alwaysOn ? 0 : (config.maxTotalPulls ?? 8)),
  );
  private readonly idleKillMs = Number(process.env.OD_IDLE_KILL_MINUTES ?? 5) * 60_000;
  /** 上限打满时别每分钟刷日志 */
  private lastCapLogAt = 0;

  onModuleInit(): void {
    if (!this.alwaysOn) return;
    // 等数据库 / MediaMTX 就绪再拉起；之后每 20 秒对账（补拉、重启、停掉已下播的）
    this.bootTimer = setTimeout(() => void this.sweep(), 5_000);
    this.bootTimer.unref?.();
    this.startSweep(20_000);
  }

  onModuleDestroy(): void {
    if (this.sweepTimer) clearInterval(this.sweepTimer);
    if (this.bootTimer) clearTimeout(this.bootTimer);
    for (const [, v] of this.procs) {
      try {
        v.proc.kill("SIGKILL");
      } catch {
        /* 忽略 */
      }
    }
    this.procs.clear();
    this.lastActive.clear();
  }

  /**
   * 观众打开直链频道房：确保转推在跑，返回平台 HLS 播放地址。
   * 游客也能调（只带 guest 时）：游客只能看已经确认在播的频道——没确认的频道由巡检去探，
   * 不让未登录的人随便把几百个 idle 频道的转推都点起来。
   */
  async ensurePull(
    roomId: string,
    opts: { guest?: boolean } = {},
  ): Promise<{ playUrl: string; reused: boolean }> {
    const room = await getRoom(roomId);
    if (!room || room.roomType !== "redirect" || !isDirectSourceUrl(room.playbackUrl)) {
      throw new BizException(ErrorCode.NOT_FOUND, "频道不存在或无可用播放源", 404);
    }
    // 常驻模式 + 巡检开着：「在播」只认巡检的结论（服务器自己的流出画面才算）。巡检判过线的频道
    // 拉起来也会在宽限期后被对账掐掉，所以干脆不拉，等巡检确认源恢复后自动上架。
    // 巡检关着时没有谁去把频道置为在播，只能照旧让观众自己触发。
    const mustBeLive = (this.alwaysOn && config.roomHealthEnabled) || opts.guest;
    if (mustBeLive && room.status !== "active") {
      throw new BizException(ErrorCode.NOT_FOUND, "频道暂时无法播放，请稍后再试", 404);
    }
    this.lastActive.set(roomId, Date.now());

    const playUrl = restreamPath(roomId);
    const running = this.procs.get(roomId);
    if (running) {
      // 常驻模式下源地址可能已被同步机器人刷新：观众触发时顺便校正
      if (this.alwaysOn && running.src !== room.playbackUrl) {
        this.logger.log(`[od:${roomId}] 源地址已更新，用新地址重启转推`);
        this.stopPull(roomId);
      } else {
        return { playUrl, reused: true };
      }
    }

    if (this.capReached()) {
      throw new BizException(ErrorCode.RATE_LIMITED, "当前转推路数已满，请稍后再试", 429);
    }
    await this.startPull(roomId, room.playbackUrl);
    return { playUrl, reused: false };
  }

  /**
   * 巡检探到源恢复后调用：不管房间现在是什么状态，立刻起一路转推。
   * 要不要上架由巡检看着服务器自己的流出没出画面来决定（出了画面才把房间置为在播）。
   * 起不了（路数满了 / 地址不是直链）返回 false。
   */
  async restartPull(roomId: string, src: string): Promise<boolean> {
    if (!isDirectSourceUrl(src)) return false;
    this.stopPull(roomId);
    this.pendingRetry.delete(roomId);
    if (this.capReached()) return false;
    await this.startPull(roomId, src);
    return true;
  }

  /** 手动停止某个房间的转推（管理员停用 / 删除房间时调用） */
  stopPull(roomId: string): void {
    const v = this.procs.get(roomId);
    if (!v) return;
    this.procs.delete(roomId);
    try {
      v.proc.kill("SIGKILL");
    } catch {
      /* 忽略 */
    }
    this.logger.log(`[od:${roomId}] 转推已停止`);
  }

  /** 启动一路转推（调用方负责容量与状态判断） */
  private async startPull(roomId: string, playbackUrl: string): Promise<void> {
    if (this.procs.has(roomId)) return;
    const src = /^https?:\/\//i.test(playbackUrl)
      ? playbackUrl
      : `${(config.appBaseUrl ?? "http://127.0.0.1:3000").replace(/\/+$/, "")}${playbackUrl}`;
    const target = `rtmp://127.0.0.1:1935/od_${roomId}`;
    const transcode = this.upgraded.has(roomId);

    const proc = this.spawnPull(src, target, transcode);
    const rec: PullRec = { proc, startedAt: Date.now(), transcode, src, retries: 0, nextAttemptAt: 0 };
    this.procs.set(roomId, rec);
    this.logger.log(
      `[od:${roomId}] 转推启动 pid=${proc.pid ?? "?"} ← ${src.slice(0, 60)}… (${transcode ? "转码" : "直拷"})`,
    );

    // stderr：DTS 错误（B帧流直拷必报）→ kill 并标记升级转码，对账时用转码重新拉起
    proc.stderr.on("data", (c: Buffer) => {
      const errText = String(c);
      if (errText.trim()) this.logger.warn(`[od:${roomId}] ffmpeg: ${errText.slice(0, 300)}`);
      if (!transcode && /Non-monotonous DTS|Invalid DTS/i.test(errText)) {
        if (!this.upgraded.has(roomId)) {
          this.upgraded.add(roomId);
          this.logger.warn(`[od:${roomId}] 直拷 DTS 报错，改为转码重新拉起`);
          this.stopPull(roomId);
        }
      }
    });

    // 退出：源断流 / 签名过期 / 房间下播停推。常驻模式下由对账按退避自动重拉。
    proc.on("close", (code) => {
      const cur = this.procs.get(roomId);
      if (cur?.proc !== proc) return; // 已被替换/手动停止
      this.procs.delete(roomId);
      const ranMs = Date.now() - rec.startedAt;
      const retries = ranMs >= this.stableMs ? 0 : rec.retries + 1;
      if (this.alwaysOn) {
        this.logger.warn(
          `[od:${roomId}] 转推进程退出 code=${code}（跑了 ${Math.round(ranMs / 1000)}s），` +
            `${Math.round(retryDelayMs(retries) / 1000)}s 后重试`,
        );
        // 记录退避时间，对账循环据此决定何时重拉（房间已下播则不会再拉）
        this.pendingRetry.set(roomId, { at: Date.now() + retryDelayMs(retries), retries });
      } else {
        this.logger.log(`[od:${roomId}] 转推进程退出 code=${code}`);
      }
    });
    proc.on("error", (e) => {
      this.logger.warn(`[od:${roomId}] ffmpeg 错误: ${e.message}`);
      if (this.procs.get(roomId)?.proc === proc) this.procs.delete(roomId);
    });
  }

  /** roomId → 失败退避信息（进程已退出、等待重拉） */
  private readonly pendingRetry = new Map<string, { at: number; retries: number }>();

  private capReached(): boolean {
    if (this.maxPulls <= 0) return false; // 0 = 不限制
    if (this.procs.size < this.maxPulls) return false;
    if (Date.now() - this.lastCapLogAt > 60_000) {
      this.lastCapLogAt = Date.now();
      this.logger.warn(`转推路数已达上限 ${this.maxPulls}（OD_MAX_PULLS），其余频道等待槽位`);
    }
    return true;
  }

  private startSweep(intervalMs = 60_000): void {
    if (this.sweepTimer) return;
    this.sweepTimer = setInterval(() => void this.sweep(), intervalMs);
    this.sweepTimer.unref?.();
  }

  /**
   * 对账（常驻模式每 20 秒）：
   * 1) 被封 / 被删 / 播放源不再是第三方直链 → 立即停推；房间还在、只是不在播（status≠active）的，
   *    转推起不满 idleGraceMs 的先留着等巡检确认，超过宽限期才停；
   * 2) 在播房间的源地址变了（同步机器人换了新签名）→ 用新地址重启；
   * 3) 在播但没进程（服务刚启动 / 进程挂了 / 之前被上限挡住）→ 补拉（带退避）；
   * 4) 按需模式额外做旧的「无观众回收」。
   */
  private async sweep(): Promise<void> {
    if (!this.alwaysOn) {
      await this.sweepOnDemand();
      return;
    }

    // roomId → 源地址：在播且没被封（该推的）
    let active: Map<string, string> | null = null;
    // roomId → 源地址：没被封、源还是直链，但 status 不是 active（不主动拉，只用来判断要不要停）
    const notActive = new Map<string, string>();
    try {
      // 不按 status 过滤：要能看见 idle 房，才分得清「房间没了」和「只是巡检还没确认」
      const rows = await q<{ id: string; playback_url: string | null; status: string; banned: number }>(
        `SELECT id, playback_url, status, banned FROM rooms
          WHERE room_type = 'redirect' AND playback_url IS NOT NULL AND playback_url <> ''`,
      );
      // 常驻转推只针对第三方直链。后台「外部直播源」建的房间 playback_url 是平台自己转推出来的
      // /hls/ext_…（要带播放凭据才能取），不是源地址：拿它当源只会 403 后无限重试，
      // 那类房间的拉流由 ExternalService 负责，这里不碰。
      active = new Map<string, string>();
      for (const r of rows) {
        // 被封的也不进任何一张表：对账时查不到 → 立即停，不享受宽限期
        if (r.banned || !isDirectSourceUrl(r.playback_url)) continue;
        (r.status === "active" ? active : notActive).set(r.id, r.playback_url);
      }
    } catch (e) {
      // 数据库暂时不可用：不要误停任何转推，下一轮再对账
      this.logger.warn(`转推对账读房间失败（本轮跳过）: ${e instanceof Error ? e.message : String(e)}`);
      return;
    }

    const now = Date.now();
    // 1/2) 停掉不该在推的；源地址变了的用新地址重启
    for (const roomId of [...this.procs.keys()]) {
      const rec = this.procs.get(roomId);
      if (!rec) continue;
      const url = active.get(roomId);
      if (url === undefined) {
        if (!notActive.has(roomId)) {
          // 查不到 = 被删 / 被封 / 播放源不再是第三方直链
          this.logger.log(`[od:${roomId}] 房间已删除/被封/播放源已变更，停止转推`);
          this.stopPull(roomId);
          this.pendingRetry.delete(roomId);
          continue;
        }
        // 房间在、没被封，只是不在播（巡检还没确认，或已判死）。刚起的转推先留着等巡检确认，
        // 不能把观众正在看的流掐掉；宽限期内不刷日志（20 秒一轮会重复刷）。
        // 源地址变了也先不重启：重启会重置 startedAt、变相延长宽限，等房间在播后再用新地址重启。
        if (now - rec.startedAt >= this.idleGraceMs) {
          this.logger.log(
            `[od:${roomId}] 房间不在播已超过宽限期 ${Math.round(this.idleGraceMs / 1000)}s，停止转推`,
          );
          this.stopPull(roomId);
          this.pendingRetry.delete(roomId);
        }
        continue;
      }
      if (rec.src !== url) {
        this.logger.log(`[od:${roomId}] 源地址已更新，用新地址重启转推`);
        this.stopPull(roomId);
      }
    }

    // 3) 在播但没进程 → 补拉（退避期内跳过）
    for (const [roomId, url] of active) {
      if (this.procs.has(roomId)) continue;
      const wait = this.pendingRetry.get(roomId);
      if (wait && now < wait.at) continue;
      if (this.capReached()) break; // 上限打满：保留退避信息，下一轮继续
      try {
        await this.startPull(roomId, url);
        this.pendingRetry.delete(roomId);
      } catch (e) {
        const retries = (wait?.retries ?? 0) + 1;
        this.pendingRetry.set(roomId, { at: now + retryDelayMs(retries), retries });
        this.logger.warn(
          `[od:${roomId}] 拉起失败: ${e instanceof Error ? e.message : String(e)}（${Math.round(
            retryDelayMs(retries) / 1000,
          )}s 后重试）`,
        );
      }
    }
  }

  /** 旧行为（OD_ALWAYS_ON=0）：无观众超时回收 */
  private async sweepOnDemand(): Promise<void> {
    if (this.procs.size === 0) return;
    let readers: Map<string, number> | null = null;
    try {
      const api = (config.mediamtxApi ?? "").replace(/\/+$/, "");
      if (api) {
        const resp = await fetch(`${api}/v3/paths/list`, { signal: AbortSignal.timeout(4000) });
        const body = (await resp.json()) as { items?: { name: string; readersCount?: number }[] };
        readers = new Map((body.items ?? []).map((it) => [it.name, it.readersCount ?? 0]));
      }
    } catch {
      /* MediaMTX 不可达时跳过本轮 readers 判定，仅按时间兜底 */
    }
    const now = Date.now();
    for (const [roomId, v] of [...this.procs]) {
      const rc = readers?.get(`od_${roomId}`);
      const idleFor = now - Math.max(this.lastActive.get(roomId) ?? v.startedAt, v.startedAt);
      const hasReader = readers === null ? true : (rc ?? 0) > 0;
      if (hasReader) {
        this.lastActive.set(roomId, now);
        continue;
      }
      if (idleFor >= this.idleKillMs || now - v.startedAt > 30 * 60_000) {
        this.logger.log(`[od:${roomId}] 无观众超过 ${Math.round(idleFor / 60_000)} 分钟，回收转推`);
        this.stopPull(roomId);
      }
    }
  }

  /** spawn ffmpeg：直拷优先（参数与 external 管道一致），升级转码时用 libx264 */
  private spawnPull(src: string, target: string, transcode: boolean): PullProc {
    const base = [
      "-hide_banner",
      "-loglevel",
      "warning",
      "-rw_timeout",
      "15000000", // 15s 读写超时（微秒）：源断/签名过期快速退出
      "-reconnect",
      "1",
      "-reconnect_streamed",
      "1",
      "-reconnect_delay_max",
      "2",
      "-user_agent",
      UA,
      "-referer",
      src,
      "-i",
      src,
    ];
    const out = ["-c:v", "copy", "-c:a", "copy", "-f", "flv", target];
    const transcodeOut = [
      "-c:v",
      "libx264",
      "-preset",
      "veryfast",
      "-b:v",
      "2000k",
      "-maxrate",
      "2500k",
      "-bufsize",
      "5000k",
      "-c:a",
      "copy",
      "-f",
      "flv",
      target,
    ];
    return spawn(config.ffmpegPath, [...base, ...(transcode ? transcodeOut : out)], {
      stdio: ["ignore", "ignore", "pipe"],
      // ⚠️ 清掉代理环境变量（.env 的 HTTP_PROXY 被 dotenv 灌入 process.env 并被
      // spawn 继承）——ffmpeg 的 http 协议会读 http_proxy 走代理：代理软件没运行时
      // flv 源拉流直接失败（实测 Connection to 127.0.0.1:7897 failed）。
      // 聚合站/源站的 CDN 直连可达，转推不走代理。
      env: Object.fromEntries(
        Object.entries(process.env).filter(
          ([k]) => !/^(http_proxy|https_proxy|HTTP_PROXY|HTTPS_PROXY|all_proxy|ALL_PROXY)$/i.test(k),
        ),
      ),
    });
  }
}
