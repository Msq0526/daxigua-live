import { Injectable, Logger, OnModuleDestroy, OnModuleInit } from "@nestjs/common";
import { writeAdminAuditLog } from "../common/audit";
import { q } from "../common/mysql";
import { setRoomCheckFailed, setRoomStatus } from "../common/room-store";
import { config } from "../config/config";
import { isDirectSourceUrl, OnDemandPullService } from "./on-demand-pull.service";
import { PlazaPoolService } from "./plaza-pool.service";
import { ThumbnailService } from "./thumbnail.service";

/** 浏览器 UA：部分源站对无 UA/脚本 UA 直接断连，探测必须伪装真实浏览器 */
export const PROBE_UA =
  "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Safari/537.36";

/** 服务刚启动时给所有在播频道的额外宽限：几百路转推同时起，慢的机器要等一会才出画面 */
const BOOT_GRACE_MS = 60_000;
/** 还没看到过它出画面的在播频道（刚被后台置回在播、转推还在对账里排队）：最多等这么久 */
const FIRST_FRAME_MS = 40_000;
/** 拉起转推后最多等这么久看服务器自己的流出不出画面 */
const WARM_MS = 45_000;
/** 重新拉起后这么久进程就已经没了（源连不上）：不用等满，直接算这次没成 */
const WARM_FAST_FAIL_MS = 15_000;
/** 房间名单（数据库）多久重新读一次 */
const REGISTRY_TTL_MS = 15_000;

export interface HealthStats {
  /** 归这里管的导入频道数（没被封、源是第三方直链） */
  total: number;
  /** 在播：服务器自己转推出来的流有新画面 */
  live: number;
  /** 下架：源断了 */
  offline: number;
  /** 已经重新拉起来、在等出画面的 */
  warming: number;
  /** 多久没新画面算断流（毫秒） */
  stallMs: number;
  /** 最近一次看流服务器的时间 */
  watchedAt: number;
}

/**
 * 连续探不到第 failedProbes 次之后，隔多久再探一次（毫秒）：刚下线的查得勤，长期死的查得稀。
 * 第 1 次失败 → 10 秒，之后 20、40、80 秒、2、4、8 分钟，第 8 次起固定 10 分钟一次。
 */
export function nextProbeDelayMs(failedProbes: number): number {
  const steps = [10, 20, 40, 80, 120, 240, 480, 600];
  return steps[Math.min(Math.max(failedProbes, 1), steps.length) - 1] * 1000;
}

/** 归这里管的导入频道（数据库里的那一行） */
interface SrcRoom {
  id: string;
  url: string;
  status: string;
}

interface OfflineRec {
  since: number;
  nextProbeAt: number;
  /** 连续探不到（或探到了但服务器自己的流没出画面）的次数：决定下次隔多久再探 */
  failed: number;
  probing: boolean;
}

interface MtxPath {
  ready: boolean;
  bytesReceived?: number;
}

/**
 * 导入频道的健康检查：看「服务器自己转推出来的流」，不去探源站。
 *
 * 在播的频道转推是常驻的（OnDemandPullService），所以判断它能不能看，只要看流服务器上
 * 这一路流有没有新数据进来：每 5 秒看一次，超过 20 秒没有新画面就下架（广场立刻摘掉，
 * 别的频道补上来），并把那路没有产出的转推停掉。
 *
 * 下架的频道按「刚下线的查得勤、长期死的查得稀」的节奏去探源（10 秒、20 秒、40 秒、80 秒、
 * 2 分钟、4 分钟、8 分钟，之后 10 分钟一次）。探到源能播就重新拉起转推，但要等服务器自己的流
 * 真的出了画面才把房间置回在播、回到广场——所以广场上的频道都是确认能正常播放的。
 *
 * 对源站的请求量比以前（每轮全量探一遍）少一个数量级：在播的频道一次都不用探。
 *
 * 流服务器控制接口不可达时这一轮不看，不动任何频道（宁可多留一会，也不误杀）。
 */
@Injectable()
export class RoomHealthService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(RoomHealthService.name);
  /** 频道名单：roomId → 数据库里的那一行 */
  private readonly known = new Map<string, SrcRoom>();
  private loadedAt = 0;
  /** roomId → 上一次看到转推进程是什么时候起的；变了 = 转推重启过，字节数从头累计 */
  private readonly procStart = new Map<string, number>();
  /** roomId → 上一次看到的已收字节数（判断有没有新数据进来的基线） */
  private readonly bytes = new Map<string, number>();
  /** roomId → 最近一次看到服务器自己的流有新画面的时间（在播的频道用） */
  private readonly advanceAt = new Map<string, number>();
  /** 在播、但这次还没看到过它出画面的频道（等对账把转推拉起来） */
  private readonly waiting = new Set<string>();
  /** 下架的频道 */
  private readonly offline = new Map<string, OfflineRec>();
  /** 重新拉起来了、在等出画面的频道：roomId → 拉起的时间 */
  private readonly warming = new Map<string, number>();

  private watchTimer: NodeJS.Timeout | null = null;
  private probeTimer: NodeJS.Timeout | null = null;
  private watching = false;
  private probing = false;
  private readonly bootAt = Date.now();
  private warnedNoBytes = false;
  lastStats: HealthStats | null = null;

  constructor(
    private readonly od: OnDemandPullService,
    private readonly thumbs: ThumbnailService,
    private readonly plaza?: PlazaPoolService,
  ) {}

  async onModuleInit(): Promise<void> {
    if (!config.roomHealthEnabled) {
      this.logger.log("导入频道健康检查已禁用（ROOM_HEALTH_ENABLED=false）");
      return;
    }
    // 等转推先起来（它启动 5 秒后开始拉），再开始看
    const first = setTimeout(() => void this.watchTick(), 8_000);
    first.unref?.();
    this.watchTimer = setInterval(
      () => void this.watchTick().catch((e: unknown) => {
        this.logger.error(`看流失败: ${e instanceof Error ? e.message : String(e)}`);
      }),
      Math.max(1000, config.roomHealthWatchMs),
    );
    this.watchTimer.unref?.();
    this.probeTimer = setInterval(
      () =>
        void this.probeTick().catch((e: unknown) => {
          this.logger.error(`探源失败: ${e instanceof Error ? e.message : String(e)}`);
        }),
      5_000,
    );
    this.probeTimer.unref?.();
  }

  onModuleDestroy(): void {
    if (this.watchTimer) clearInterval(this.watchTimer);
    if (this.probeTimer) clearInterval(this.probeTimer);
    this.watchTimer = null;
    this.probeTimer = null;
  }

  /** 后台「立即检查」：马上看一轮服务器自己的流，下架的频道也全部马上探一遍 */
  async triggerNow(): Promise<HealthStats> {
    if (!config.roomHealthEnabled) {
      return { total: 0, live: 0, offline: 0, warming: 0, stallMs: config.roomHealthStallMs, watchedAt: 0 };
    }
    this.loadedAt = 0; // 名单强制重读
    await this.watchTick();
    await this.probeTick(true);
    const empty: HealthStats = {
      total: this.known.size,
      live: 0,
      offline: this.offline.size,
      warming: this.warming.size,
      stallMs: config.roomHealthStallMs,
      watchedAt: this.lastStats?.watchedAt ?? 0,
    };
    const stats = this.lastStats ?? empty;
    await writeAdminAuditLog("room_health_round", "system", {
      trigger: "manual",
      ...stats,
    }).catch(() => undefined);
    return stats;
  }

  /** 流服务器上的全部路径：name → { ready, bytesReceived }；控制接口不可达返回 null */
  private async listPaths(): Promise<Map<string, MtxPath> | null> {
    try {
      const res = await fetch(`${config.mediamtxApi}/v3/paths/list`, {
        signal: AbortSignal.timeout(4000),
      });
      if (!res.ok) return null;
      const body = (await res.json()) as {
        items?: Array<{ name?: string; ready?: boolean; bytesReceived?: number }>;
      };
      const map = new Map<string, MtxPath>();
      for (const it of body.items ?? []) {
        if (it.name) map.set(it.name, { ready: it.ready === true, bytesReceived: it.bytesReceived });
      }
      return map;
    } catch {
      return null;
    }
  }

  /** 重新读频道名单，认出新导入的、被删的、被别处改过状态的 */
  private async reloadRegistry(): Promise<void> {
    const now = Date.now();
    if (now - this.loadedAt < REGISTRY_TTL_MS) return;
    const rows = await q<{ id: string; playback_url: string | null; status: string; banned: number }>(
      `SELECT id, playback_url, status, banned FROM rooms
        WHERE room_type = 'redirect' AND playback_url IS NOT NULL AND playback_url <> ''`,
    );
      const seen = new Set<string>();
      for (const r of rows) {
        // 被封的、播放地址不是第三方直链的（后台「外部直播源」的房间由那边自己管）不归这里
        if (r.banned || !isDirectSourceUrl(r.playback_url)) continue;
        const id = r.id;
        seen.add(id);
        const next: SrcRoom = { id, url: r.playback_url, status: r.status };
        const prev = this.known.get(id);
        if (prev && prev.status === next.status && prev.url === next.url) continue;
        if (!prev || prev.url !== next.url) {
          // 第一次认出 / 源地址被刷新了（新签名，转推会被对账重启）：基线作废重新取
          this.bytes.delete(id);
          this.procStart.delete(id);
        }
        if (!prev) {
          if (next.status === "active") {
            // 服务启动时就已经在播的：等它出画面
            this.waiting.add(id);
            this.advanceAt.set(id, now);
          } else {
            // 刚导入的 / 上次就是下架的：马上探一次
            this.offline.set(id, { since: now, nextProbeAt: now, failed: 0, probing: false });
          }
        } else if (prev.status !== next.status) {
          if (next.status === "active") {
            // 被别处置回了在播（后台批量刷新）：按在播处理，但一样要等服务器自己的流出画面
            this.offline.delete(id);
            this.warming.delete(id);
            this.waiting.add(id);
            this.advanceAt.set(id, now);
          } else {
            // 被别处置为不在播（后台强推下播）：记为下架，交给探源
            this.warming.delete(id);
            this.waiting.delete(id);
            this.advanceAt.delete(id);
            this.offline.set(id, { since: now, nextProbeAt: now, failed: 0, probing: false });
          }
        }
        this.known.set(id, next);
      }
      for (const id of [...this.known.keys()]) {
        if (seen.has(id)) continue;
        this.known.delete(id);
        this.procStart.delete(id);
        this.bytes.delete(id);
        this.advanceAt.delete(id);
        this.waiting.delete(id);
        this.offline.delete(id);
        this.warming.delete(id);
      }
      this.loadedAt = now;
    }

  /** 看一轮服务器自己的流：有新画面的算在播，太久没动的下架，等出画面的确认上架 */
  private async watchTick(): Promise<HealthStats | null> {
    if (this.watching) return null;
    this.watching = true;
    try {
      await this.reloadRegistry();
      const paths = await this.listPaths();
      if (!paths) {
        this.logger.warn("流服务器控制接口不可达，这一轮不看（不动任何频道的上下架）");
        return null;
      }
      const now = Date.now();
      let live = 0;
      let warming = 0;
      let idleNoPull = 0;
      for (const room of this.known.values()) {
        const warmSince = this.warming.get(room.id);
        if (this.offline.has(room.id) && warmSince === undefined) continue; // 下架的交给探源
        const startedAt = this.od.pullStartedAt(room.id);
        if (startedAt === undefined && warmSince === undefined && !this.od.alwaysOnMode) {
          idleNoPull += 1; // 按需模式：没人在看的频道没有转推，既不算在播也不算下架
          continue;
        }

        // 转推重启过（进程换了一个，字节数从头累计）→ 基线作废，重新取
        const knownStart = this.procStart.get(room.id);
        if (startedAt !== knownStart) {
          if (knownStart !== undefined && startedAt !== undefined) this.bytes.delete(room.id);
          if (startedAt === undefined) this.procStart.delete(room.id);
          else this.procStart.set(room.id, startedAt);
        }

        const p = paths.get(`od_${room.id}`);
        let advanced = false;
        if (p?.ready) {
          if (typeof p.bytesReceived !== "number") {
            // 这版流服务器的接口没有字节数：只能按「路径就绪」算，看不出「连着但不出画面」
            if (!this.warnedNoBytes) {
              this.warnedNoBytes = true;
              this.logger.warn("流服务器接口没有返回字节数，健康检查退化为只看路径是否就绪");
            }
            advanced = true;
          } else {
            const prev = this.bytes.get(room.id);
            if (prev === undefined) {
              this.bytes.set(room.id, p.bytesReceived); // 第一次只记基线
            } else if (p.bytesReceived > prev) {
              this.bytes.set(room.id, p.bytesReceived);
              advanced = true;
            } else if (p.bytesReceived > 0 && p.bytesReceived < prev) {
              // 字节数变小 = 流服务器自己重启过、计数从头来（有新数据进来才会有计数）：基线作废重新取
              this.bytes.set(room.id, p.bytesReceived);
              advanced = true;
            }
          }
        }

        if (advanced) {
          this.advanceAt.set(room.id, now);
          this.waiting.delete(room.id);
          if (warmSince !== undefined) await this.markOnline(room, now);
          live += 1;
          continue;
        }

        // 重新拉起后这么久进程就已经没了（源连不上）：不用等满，直接算这次没成
        if (warmSince !== undefined && startedAt === undefined && now - warmSince > WARM_FAST_FAIL_MS) {
          await this.markOffline(room, now, true);
          continue;
        }

        const since = warmSince ?? this.advanceAt.get(room.id) ?? now;
        // 等出画面的最多等 WARM_MS；在播的严格按 stallMs 算断流。
        // 两种情况多给一点时间：服务刚启动（几百路转推同时起），以及还没看到过它出画面、转推在对账里排队的
        const limit =
          warmSince !== undefined
            ? WARM_MS
            : Math.max(
                config.roomHealthStallMs,
                this.bootAt + BOOT_GRACE_MS - since,
                this.waiting.has(room.id) ? FIRST_FRAME_MS : 0,
              );
        if (now - since <= limit) {
          if (warmSince !== undefined) warming += 1;
          else live += 1;
          continue;
        }
        await this.markOffline(room, now, warmSince !== undefined);
      }

      const stats: HealthStats = {
        total: this.known.size,
        live,
        offline: this.known.size - live - warming - idleNoPull,
        warming,
        stallMs: config.roomHealthStallMs,
        watchedAt: now,
      };
      this.lastStats = stats;
      return stats;
    } finally {
      this.watching = false;
    }
  }

  /** 到点该探的下架频道探一遍（并发受限；失败得越多的越往后排） */
  private async probeTick(force = false): Promise<void> {
    if (this.probing) return;
    this.probing = true;
    try {
      await this.reloadRegistry();
      const now = Date.now();
      const due: Array<{ room: SrcRoom; rec: OfflineRec }> = [];
      for (const [id, rec] of this.offline) {
        const room = this.known.get(id);
        if (!room || rec.probing || this.warming.has(id)) continue;
        if (force || rec.nextProbeAt <= now) due.push({ room, rec });
      }
      due.sort((a, b) => a.rec.failed - b.rec.failed);
      let next = 0;
      const worker = async () => {
        while (next < due.length) {
          const { room, rec } = due[next++];
          await this.probeOne(room, rec).catch((e: unknown) => {
            this.logger.warn(`[${room.id}] 探源异常: ${e instanceof Error ? e.message : String(e)}`);
          });
        }
      };
      await Promise.all(
        Array.from({ length: Math.min(Math.max(1, config.roomHealthConcurrency), due.length) }, worker),
      );
    } finally {
      this.probing = false;
    }
  }

  /** 探一个下架的频道：源能播就重新拉起转推、等它出画面；探不到就按间隔排下一次 */
  private async probeOne(room: SrcRoom, rec: OfflineRec): Promise<void> {
    rec.probing = true;
    try {
      const timeout = config.roomHealthTimeoutMs;
      const ok = (await probeUrlOnce(room.url, timeout))
        ? await probePlayable(room.url, timeout)
        : false;
      if (this.offline.get(room.id) !== rec) return; // 探的过程中状态已经变了（被删 / 被置回在播）
      if (ok && (await this.od.restartPull(room.id, room.url))) {
        this.bytes.delete(room.id);
        this.procStart.delete(room.id);
        this.warming.set(room.id, Date.now());
        this.logger.log(`[${room.id}] 源恢复了，重新拉起转推，等服务器自己的流出画面`);
        return;
      }
      rec.failed += 1;
      rec.nextProbeAt = Date.now() + nextProbeDelayMs(rec.failed);
    } finally {
      rec.probing = false;
    }
  }

  /** 服务器自己的流出画面了：置回在播、回到广场，让封面服务截这一场的封面 */
  private async markOnline(room: SrcRoom, now: number): Promise<void> {
    this.warming.delete(room.id);
    this.offline.delete(room.id);
    this.advanceAt.set(room.id, now);
    room.status = "active";
    await setRoomCheckFailed(room.id, false).catch(() => undefined);
    await setRoomStatus(room.id, "active").catch(() => undefined);
    this.thumbs.onLive(room.id, now);
    // 广场马上重算：这个频道立刻回到广场上
    void this.plaza?.refresh().catch(() => undefined);
  }

  /**
   * 下架：房间置为不在播 + 标记检查失败（广场 / 列表都不再返回），停掉那路没有产出的转推，
   * 排进探源队列。fromWarming = 这次是「探到源了、重新拉起来了，但没出画面」：
   * 这种源（索引还在、流已经不动）要按间隔越探越稀，不能一直重试。
   */
  private async markOffline(room: SrcRoom, now: number, fromWarming: boolean): Promise<void> {
    const prev = this.offline.get(room.id);
    const failed = fromWarming && prev ? prev.failed + 1 : 0;
    const wasActive = room.status === "active";
    this.warming.delete(room.id);
    this.waiting.delete(room.id);
    this.advanceAt.delete(room.id);
    this.bytes.delete(room.id);
    this.od.stopPull(room.id);
    this.offline.set(room.id, {
      since: prev?.since ?? now,
      failed,
      nextProbeAt: fromWarming ? now + nextProbeDelayMs(failed) : now,
      probing: false,
    });
    this.thumbs.onOffline(room.id);
    room.status = "idle";
    if (wasActive) {
      this.logger.warn(
        `[${room.id}] 服务器上的流超过 ${Math.round(config.roomHealthStallMs / 1000)} 秒没有新画面，下架`,
      );
    }
    await setRoomCheckFailed(room.id, true).catch(() => undefined);
    if (wasActive) {
      await setRoomStatus(room.id, "idle").catch(() => undefined);
      // 广场马上重算：这个频道立刻从广场上摘掉，由别的补上
      void this.plaza?.refresh().catch(() => undefined);
    }
  }
}

/**
 * 单条 URL 探测：GET + 浏览器 UA + 超时 + 跟随 ≤3 跳；读到响应头即判定，不下载 body。
 * 用 GET 而非 HEAD：不少 m3u8 源站对 HEAD 返回 405。2xx 可达；4xx/5xx/超时/连接错误均不可达。
 */
export async function probeUrlOnce(url: string, timeoutMs: number): Promise<boolean> {
  // 手动跟随重定向时需回传 Set-Cookie：MediaMTX v1.21+ 的 HLS 端点有 cookieCheck——
  // 首次请求 302 + Set-Cookie(cookieCheck=...)，带 cookie 重试才返回 m3u8，否则 302 循环。
  let cookieJar = "";
  for (let redirectLeft = 3; redirectLeft >= 0; redirectLeft--) {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), timeoutMs);
    try {
      const res = await fetch(url, {
        method: "GET",
        redirect: "manual",
        signal: ctrl.signal,
        headers: {
          "User-Agent": PROBE_UA,
          Accept: "*/*",
          ...(cookieJar ? { Cookie: cookieJar } : {}),
        },
      });
      // 只看状态码判定可达，不下载 body（m3u8 虽小但视频类直链可能很大）
      void res.body?.cancel().catch(() => undefined);
      const setCookie = res.headers.get("set-cookie");
      if (setCookie) cookieJar = setCookie.split(";")[0];
      if (res.status >= 300 && res.status < 400) {
        const loc = res.headers.get("location");
        if (loc && redirectLeft > 0) {
          try {
            url = new URL(loc, url).toString();
            continue;
          } catch {
            return false;
          }
        }
        return false;
      }
      return res.status >= 200 && res.status < 300;
    } catch {
      return false;
    } finally {
      clearTimeout(timer);
    }
  }
  return false;
}

/**
 * 深度探测（添加预检专用）：不只查索引 2xx，还要拉首个视频分片验证内容真实可播。
 * 空转源（索引 200 但分片只有几字节）会被拦下——「等待直播信号」的根源。
 * m3u8：解析索引取首个分片 URL（相对路径按索引地址补全），拉前 64KB 判断 > 10KB；
 * mp4/其他直链：Range 拉 64KB 判断 > 10KB。
 */
export async function probePlayable(url: string, timeoutMs = 8000): Promise<boolean> {
  const fetchPart = async (u: string, range: string): Promise<{ ok: boolean; bytes: number; text?: string; finalUrl: string }> => {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), timeoutMs);
    try {
      let cur = u;
      // 手动跟随重定向需回传 Set-Cookie：MediaMTX v1.21+ HLS cookieCheck（302 + Set-Cookie，
      // 带 cookie 重试才返回内容，否则 302 循环直到重定向次数耗尽 → 恒判死）
      let cookieJar = "";
      for (let i = 0; i < 4; i++) {
        const res = await fetch(cur, {
          redirect: "manual",
          signal: ctrl.signal,
          headers: {
            "User-Agent": PROBE_UA,
            Accept: "*/*",
            Range: range,
            ...(cookieJar ? { Cookie: cookieJar } : {}),
          },
        });
        const setCookie = res.headers.get("set-cookie");
        if (setCookie) cookieJar = setCookie.split(";")[0];
        if (res.status >= 300 && res.status < 400) {
          const loc = res.headers.get("location");
          if (!loc) return { ok: false, bytes: 0, finalUrl: cur };
          cur = new URL(loc, cur).toString();
          continue;
        }
        if (res.status < 200 || res.status >= 300) return { ok: false, bytes: 0, finalUrl: cur };
        // 流式读前 ~64KB 就断开：flv/ts 直播流是无尽推送（多数源站忽略 Range 头持续推数据），
        // arrayBuffer() 会等完整响应体——对直播流永远等不完 → 8s 超时 → 活流被误判死链。
        const reader = res.body?.getReader();
        if (!reader) return { ok: false, bytes: 0, finalUrl: cur };
        const chunks: Uint8Array[] = [];
        let bytes = 0;
        for (;;) {
          const { done, value } = await reader.read();
          if (done || !value) break;
          chunks.push(value);
          bytes += value.length;
          if (bytes >= 131072) break; // 读够 128KB 即停（判定阈值 10KB，留足余量）
        }
        await reader.cancel().catch(() => undefined);
        const buf = new Uint8Array(bytes);
        let off = 0;
        for (const c of chunks) {
          buf.set(c, off);
          off += c.length;
        }
        return { ok: true, bytes, text: new TextDecoder().decode(buf.slice(0, 65536)), finalUrl: cur };
      }
      return { ok: false, bytes: 0, finalUrl: cur };
    } catch {
      return { ok: false, bytes: 0, finalUrl: u };
    } finally {
      clearTimeout(timer);
    }
  };

  const isPlaylist = /\.m3u8?(\?|$)/i.test(url);
  if (!isPlaylist) {
    // mp4/flv 等直链：Range 拉头部，>10KB 视为有内容
    const r = await fetchPart(url, "bytes=0-65535");
    return r.ok && r.bytes > 10 * 1024;
  }
  // m3u8 索引：拉全文
  const idx = await fetchPart(url, "bytes=0-262143");
  if (!idx.ok || !idx.text || !idx.text.includes("#EXTM3U")) return false;
  const lines = idx.text.split(/\r?\n/);
  // media playlist：直接找 .ts/.m4s 分片；master playlist：先跟进首个子索引
  // 注意：直播 m3u8 分片滚动极快（B站 4s/个），必须取【最后一个】分片（最新，未滚出窗口），
  // 取第一个会命中已过期的旧分片 → 404 → 误判不可达（auto-import 实测 61% 误杀）。
  let seg = lastSegment(lines);
  let segBase = idx.finalUrl;
  if (!seg) {
    const sub = lines.find((l) => l.trim() && !l.startsWith("#") && /\.m3u8?(\?|$)/i.test(l.trim()));
    if (!sub) return false;
    const subUrl = new URL(sub.trim(), idx.finalUrl).toString();
    const subIdx = await fetchPart(subUrl, "bytes=0-262143");
    if (!subIdx.ok || !subIdx.text) return false;
    seg = lastSegment(subIdx.text.split(/\r?\n/));
    if (!seg) return false;
    segBase = subUrl;
  }
  // 拉最新分片；分片滚动竞态 → 重拉 m3u8 一次取新分片再试（直播源分片 4s 滚一个，偶发命中刚滚走的）
  for (let attempt = 0; attempt < 2; attempt++) {
    const r = await fetchPart(new URL(seg!.trim(), segBase).toString(), "bytes=0-65535");
    if (r.ok && r.bytes > 10 * 1024) return true;
    if (attempt === 0) {
      // 重拉最新 m3u8（media 或子流），取最新分片
      const reIdx = await fetchPart(segBase, "bytes=0-262143");
      if (!reIdx.ok || !reIdx.text) return false;
      const reSeg = lastSegment(reIdx.text.split(/\r?\n/));
      if (!reSeg || reSeg === seg) return false; // 无新分片 → 确属不可达
      seg = reSeg;
    }
  }
  return false;
}

function looksLikeSegment(line: string): boolean {
  return /\.(ts|m4s|mp4|aac)(\?|$)/i.test(line);
}

/** 取最后一个分片/媒体行（直播 m3u8 分片滚动快，最后一个最新、未过期） */
function lastSegment(lines: string[]): string | undefined {
  let found: string | undefined;
  for (const l of lines) {
    const t = l.trim();
    if (t && !t.startsWith("#") && looksLikeSegment(t)) found = t;
  }
  return found;
}
