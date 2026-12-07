import { Injectable, Logger, type OnModuleInit } from "@nestjs/common";
import { q } from "../common/mysql";
import { config } from "../config/config";

/**
 * 房间状态对账（兜底），只管「主播开播的普通房」（room_type = normal）：
 * MediaMTX 的 HTTP auth 只在 publish/read 时回调，没有 unpublish 事件，
 * 推流端异常退出（崩溃/断网/进程被杀）后房间会一直卡在 active。
 * 这里周期性拉 MediaMTX paths/list 做双向对账：
 *   1) DB active 但媒体服务器上该房的推流路径不在播 → 复位 idle + 封盘场次；
 *   2) 媒体服务器上有主播的推流路径在播但 DB 是 idle → 置 active + 补建场次（钩子丢失 / 被误复位时自愈）。
 * 兼容 RTMP（streamKey=路径）与 WHIP（同一路径）。
 *
 * 导入频道房（redirect）不在这里对账：它们的状态由巡检按「源是否存活」决定，
 * 按需转推路径（od_<roomId>）只在有人观看时才存在——拿「没有转推路径」当「推流已断」
 * 会让存活频道在广场上反复消失/出现。
 *
 * 竞态说明（真机开播实测踩到）：推流钩子在握手阶段就把房间置为 active，
 * 而 MediaMTX 要等轨道收集完成才把路径置为 ready；旧实现「先取路径快照、再读 DB」，
 * 落在这个窗口里的新开播会被当成「推流已断」复位 idle —— 流在推，房间却从广场消失、
 * 场次被封盘、收益不再入场次。因此这里：先读 DB 再取快照，并且刚变更状态的房间
 * 先观察 GRACE_MS 再判定。
 */
@Injectable()
export class RoomReconciler implements OnModuleInit {
  private readonly logger = new Logger(RoomReconciler.name);
  private readonly intervalMs = 15_000;
  /** 刚置 active 的房间至少观察这么久才允许判定「推流已断」 */
  private readonly graceMs = 20_000;

  onModuleInit() {
    // 不阻塞启动，周期跑
    const tick = async () => {
      try {
        await this.reconcile();
      } catch (e) {
        this.logger.warn(`对账失败: ${e instanceof Error ? e.message : String(e)}`);
      }
      setTimeout(tick, this.intervalMs);
    };
    setTimeout(tick, this.intervalMs);
  }

  /** 当前 MediaMTX 上「就绪（可读）」的路径集合（取不到返回 null：媒体服务器不可达时不动 DB） */
  private async livePaths(): Promise<Set<string> | null> {
    try {
      const res = await fetch(`${config.mediamtxApi}/v3/paths/list`, {
        signal: AbortSignal.timeout(4000),
      });
      if (!res.ok) return null;
      const parsed = (await res.json()) as { items?: { name: string; ready?: boolean }[] };
      // 只认 ready：主播停播后 HLS 复用器会让路径继续存在一段时间（hlsMuxerCloseAfter），但已不可读
      return new Set((parsed.items ?? []).filter((i) => i.ready).map((i) => i.name));
    } catch {
      return null;
    }
  }

  async reconcile(): Promise<void> {
    const now = Date.now();

    // 0) 僵尸 live 场次对账：server 崩溃时 start 写了、end 丢失，场次永久 live 持续虚增收益统计。
    //    房间已不在播、且场次不是刚开的（避开开播瞬间状态尚未稳定的窗口）→ 一律封盘。
    //    放在取媒体服务器快照之前：这一步只依赖 DB，MediaMTX 不可达时也要照常封盘
    //    （主动下播 / 巡检把房间置 idle 后的场次不能一直挂着）。
    try {
      await q(
        `UPDATE live_sessions ls
           LEFT JOIN rooms r ON r.id = ls.room_id
            SET ls.status = 'ended', ls.ended_at = ?, ls.updated_at = ?
          WHERE ls.status = 'live' AND ls.started_at < ?
            AND (r.id IS NULL OR r.status <> 'active')`,
        [now, now, now - this.graceMs],
      );
    } catch (e) {
      this.logger.warn(`僵尸场次对账失败: ${e instanceof Error ? e.message : String(e)}`);
    }

    // 1) 先读 DB 里「在播」的主播房，再取媒体服务器快照（顺序反过来会放大开播瞬间的竞态）
    const activeRows = (
      await q(
        "SELECT id, stream_key, updated_at FROM rooms WHERE status = 'active' AND room_type = 'normal'",
      )
    ) as Array<{ id: string; stream_key: string | null; updated_at: number | string }>;
    const live = await this.livePaths();
    if (!live) return; // MediaMTX 不可达：保守不动 DB

    for (const r of activeRows) {
      // 推流路径 = stream_key（RTMP 与 WHIP 同一路径）
      const key = r.stream_key;
      if (!key || live.has(key)) continue;
      if (now - Number(r.updated_at) < this.graceMs) continue; // 刚开播：路径可能还在建连，下一轮再看
      const { setRoomStatus } = await import("../common/room-store");
      const { endLiveSession } = await import("../common/live-session-store");
      await setRoomStatus(r.id, "idle");
      await endLiveSession(r.id).catch(() => undefined);
      this.logger.log(`房间 ${r.id} 推流已断（路径 ${key} 不在播），复位 idle`);
    }

    // 2) 自愈：主播的推流路径在媒体服务器上存在，但房间不是 active
    //    （钩子没跑到 / 曾被竞态复位）→ 置 active 并补建场次，避免「流在推、房间却不在广场」
    const idleRows = (
      await q(
        "SELECT id, owner_id, title, stream_key FROM rooms WHERE status = 'idle' AND room_type = 'normal' AND banned = 0 AND stream_key IS NOT NULL AND stream_key <> ''",
      )
    ) as Array<{ id: string; owner_id: string; title: string | null; stream_key: string }>;
    for (const r of idleRows) {
      if (!live.has(r.stream_key)) continue;
      const { setRoomStatus } = await import("../common/room-store");
      const { startLiveSession } = await import("../common/live-session-store");
      await setRoomStatus(r.id, "active");
      await startLiveSession(r.id, r.owner_id, r.title ?? undefined).catch(() => undefined);
      this.logger.log(`房间 ${r.id} 推流路径 ${r.stream_key} 在播但状态为 idle，已自愈为 active`);
    }
  }
}
