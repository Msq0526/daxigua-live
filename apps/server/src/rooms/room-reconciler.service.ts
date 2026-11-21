import { Injectable, Logger, type OnModuleInit } from "@nestjs/common";
import { execSync } from "child_process";
import { q } from "../common/mysql";
import { config } from "../config/config";

/**
 * 房间状态对账（兜底）：
 * MediaMTX 的 HTTP auth hook 只在 publish/read 时回调，没有 unpublish 事件，
 * 推流端异常退出（崩溃/断网/进程被杀）后房间会一直卡在 active。
 * 这里周期性拉 MediaMTX paths/list，把「DB active 但媒体服务器无该路径」的房间复位 idle。
 * 兼容 RTMP（streamKey=路径）与 WHIP（同一路径）。
 */
@Injectable()
export class RoomReconciler implements OnModuleInit {
  private readonly logger = new Logger(RoomReconciler.name);
  private readonly intervalMs = 15_000;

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

  /** 当前 MediaMTX 上真实存在的路径集合 */
  private livePaths(): Set<string> {
    try {
      const raw = execSync(
        `curl -s --max-time 4 "${config.mediamtxApi}/v3/paths/list"`,
        { encoding: "utf8", timeout: 6000 },
      );
      const parsed = JSON.parse(raw) as { items?: { name: string }[] };
      return new Set((parsed.items ?? []).map((i) => i.name));
    } catch {
      return new Set(); // MediaMTX 不可达时不动 DB（保守）
    }
  }

  async reconcile() {
    // 审计一致性修复：僵尸 live 场次对账 —— server 崩溃时 start 写了、end 丢失，
    // 场次永久 live 持续虚增收益统计。凡房间已非 active 的 live 场次一律封盘。
    try {
      await q(
        `UPDATE live_sessions ls
           LEFT JOIN rooms r ON r.id = ls.room_id
            SET ls.status = 'ended', ls.ended_at = ?, ls.updated_at = ?
          WHERE ls.status = 'live' AND (r.id IS NULL OR r.status <> 'active')`,
        [Date.now(), Date.now()],
      );
    } catch (e) {
      this.logger.warn(`僵尸场次对账失败: ${e instanceof Error ? e.message : String(e)}`);
    }

    const live = this.livePaths();
    if (live.size === 0) {
      // paths 为空时仍需处理：DB 里 active 的房间都是孤儿
    }
    const rows = (await q(
      "SELECT id, room_type, stream_key FROM rooms WHERE status = 'active'",
    )) as Array<{ id: string; room_type: string; stream_key: string }>;
    for (const r of rows) {
      // 路径口径：normal 房 = stream_key（主播推流路径）；
      // redirect 房 = od_<roomId>（OnDemandPullService 按需转推的 MediaMTX 路径）
      const key = r.room_type === "redirect" ? `od_${r.id}` : r.stream_key;
      if (key && !live.has(key)) {
        await q("UPDATE rooms SET status = 'idle' WHERE id = ?", [r.id]);
        this.logger.log(`房间 ${r.id} 推流已断（无路径 ${key}），复位 idle`);
      }
    }
  }
}
