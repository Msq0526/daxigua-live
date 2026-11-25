import { Injectable, Logger, OnModuleDestroy, OnModuleInit } from "@nestjs/common";
import {
  getRoom,
  getRoomCheckFailed,
  listRedirectRoomUrls,
  setRoomCheckFailed,
  setRoomStatus,
} from "../common/room-store";
import { writeAdminAuditLog } from "../common/audit";
import { config } from "../config/config";

/** 浏览器 UA：部分源站对无 UA/脚本 UA 直接断连，探测必须伪装真实浏览器 */
export const PROBE_UA =
  "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Safari/537.36";

export interface HealthRoundStats {
  total: number;
  probed: number;
  alive: number;
  dead: number;
  markedDead: number;
  recovered: number;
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
 * 死链健康检查服务：定时批量探测 redirect 房 playback_url（Interval 默认 3 分钟，可配置）。
 * 连续 2 次不可达 → rooms.last_check_failed=1（/room/list 对该类房不返回，不能看的不展示）；
 * 连续失败后任一轮恢复可达 → 清标记。即 3 分钟/轮 × 2 轮 ≈ **6 分钟内下线**（用户拍板提速）。
 *
 * 「连续 2 次」的表达：DB 单列 last_check_failed + 进程内挂起表 pendingFail——
 * 未标记房第一次失败 → 挂起（pendingFail+1）；挂起房再失败 → 落标记；
 * 标记房成功 → 清标记。挂起表是进程态，重启后从 0 重新累计（无害：只延迟一轮落标记）。
 */
@Injectable()
export class RoomHealthService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(RoomHealthService.name);
  private timer: NodeJS.Timeout | null = null;
  private running = false;
  /** 进程内挂起表：roomId → 已连续失败次数 */
  private readonly pendingFail = new Map<string, number>();
  /** 最近一轮统计（启动首轮完成后有值） */
  lastStats: (HealthRoundStats & { trigger: string; finishedAt: number; durationMs: number }) | null =
    null;

  async onModuleInit(): Promise<void> {
    if (!config.roomHealthEnabled) {
      this.logger.log("room-health 已禁用（ROOM_HEALTH_ENABLED=false）");
      return;
    }
    // 首轮全量探测立即后台执行（redirect 房多时并发 10 需几分钟，不阻塞启动）
    void this.runRound("startup").catch((e: unknown) => {
      this.logger.error(`首轮探测失败: ${e instanceof Error ? e.message : String(e)}`);
    });
    this.timer = setInterval(() => void this.runRound("interval"), config.roomHealthIntervalMs);
    // 不持有事件循环：进程可正常退出
    this.timer.unref?.();
  }

  onModuleDestroy(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  async runRound(
    trigger: "startup" | "interval" | "manual" = "manual",
  ): Promise<HealthRoundStats> {
    if (this.running) {
      // 上一轮未结束（首轮 501 房要几分钟）则跳过本轮，避免叠加探测
      this.logger.warn("上一轮探测未结束，跳过本轮");
      return { total: 0, probed: 0, alive: 0, dead: 0, markedDead: 0, recovered: 0 };
    }
    this.running = true;
    const startedAt = Date.now();
    try {
      const rooms = await listRedirectRoomUrls();
      const stats: HealthRoundStats = {
        total: rooms.length,
        probed: 0,
        alive: 0,
        dead: 0,
        markedDead: 0,
        recovered: 0,
      };

      const processRoom = async (roomId: string, url: string | null): Promise<void> => {
        const wasMarked = await getRoomCheckFailed(roomId);
        let ok: boolean;
        if (url) {
          stats.probed += 1;
          // external 源房存的是相对播放地址（/hls/ext_x/index.m3u8）：fetch 不接受相对 URL，必须补全。
          // /hls/ 开头的直接探 MediaMTX 本机（流服务器的鉴权对本机来源放行）——
          // 不能再走 appBaseUrl 的 /hls 反代：反代现在要求带播放凭据，服务端自己的探活会被 403，
          // 结果就是所有 external 源房被判死、3 分钟内全部下线。
          // 其它相对路径仍按 appBaseUrl 补全（否则健康房恒判死）。
          const absolute = /^https?:\/\//i.test(url)
            ? url
            : url.startsWith("/hls/")
              ? `${config.hlsProxyTarget.replace(/\/+$/, "")}${url.slice(4)}`
              : `${(config.appBaseUrl ?? "").replace(/\/+$/, "")}${url.startsWith("/") ? "" : "/"}${url}`;
          // 深探测：轻探测(HTTP 200)过不掉「索引 cached 200 但流已断」的僵死房——
          // 那类房状态 active 却拉不到分片，观众点开永久转圈。probePlayable 取最新分片验证
          // （>10KB 视为真有流），对自托管 MediaMTX 路径开销可控（本机回环 + 20s 缓存不了也才一帧）。
          const light = await probeUrlOnce(absolute, config.roomHealthTimeoutMs);
          ok = light ? await probePlayable(absolute, config.roomHealthTimeoutMs) : false;
        } else {
          // 无播放地址：直接视为不可达，不消耗网络探测
          ok = false;
        }
        if (ok) {
          stats.alive += 1;
          this.pendingFail.delete(roomId);
          if (wasMarked) {
            stats.recovered += 1;
            await setRoomCheckFailed(roomId, false);
          }
          // 双向对账：探测通过 = MediaMTX 上有真实分片（ffmpeg 在推流），但房间可能仍是
          // idle——如启动竞态（startPull 置 active 后、流 ready 前被 RoomReconciler 打回 idle）。
          // 流活着就把房间拉回 active，广场/列表恢复展示；只对 redirect 房生效（探测范围即 redirect）。
          const room = await getRoom(roomId).catch(() => null);
          if (room && room.status !== "active") {
            await setRoomStatus(roomId, "active").catch(() => undefined);
          }
          return;
        }
        stats.dead += 1;
        if (wasMarked) {
          // 持续失败：保持标记不重写；并确保房间下线（僵死 ffmpeg 不退出时状态滞留 active → 广场挂着无流房）
          const room = await getRoom(roomId).catch(() => null);
          if (room?.status === "active") await setRoomStatus(roomId, "idle").catch(() => undefined);
          return;
        }
        const prev = this.pendingFail.get(roomId) ?? 0;
        if (prev + 1 >= 2) {
          stats.markedDead += 1;
          await setRoomCheckFailed(roomId, true);
          // 同步置 idle：广场/列表立刻摘除（不能看的不展示）
          await setRoomStatus(roomId, "idle").catch(() => undefined);
          this.pendingFail.delete(roomId);
        } else {
          this.pendingFail.set(roomId, prev + 1);
        }
      };

      // 并发窗口（默认 10）
      const concurrency = Math.max(1, config.roomHealthConcurrency);
      for (let i = 0; i < rooms.length; i += concurrency) {
        const batch = rooms.slice(i, i + concurrency);
        await Promise.all(
          batch.map((r) =>
            processRoom(r.id, r.playbackUrl).catch((e: unknown) => {
              this.logger.warn(
                `[${r.id}] 探测异常: ${e instanceof Error ? e.message : String(e)}`,
              );
            }),
          ),
        );
      }

      const durationMs = Date.now() - startedAt;
      this.lastStats = { ...stats, trigger, finishedAt: Date.now(), durationMs };
      this.logger.log(
        `探测完成(${trigger}) 总=${stats.total} 探测=${stats.probed} 活=${stats.alive} ` +
          `死=${stats.dead} 新标记=${stats.markedDead} 恢复=${stats.recovered} ` +
          `挂起=${this.pendingFail.size} 耗时=${(durationMs / 1000).toFixed(1)}s`,
      );
      // 探测结果写审计（system 触发），后台审计日志可见每轮健康状态
      await writeAdminAuditLog("room_health_round", "system", {
        trigger,
        ...stats,
        durationMs,
      }).catch(() => undefined);
      return stats;
    } finally {
      this.running = false;
    }
  }

  /** admin 手动立即触发一轮 */
  async triggerNow(): Promise<HealthRoundStats> {
    return this.runRound("manual");
  }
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
