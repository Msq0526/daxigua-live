import { Injectable, Logger, OnModuleDestroy, OnModuleInit } from "@nestjs/common";
import { writeAdminAuditLog } from "../common/audit";
import { deleteTagsByIds, listEmptyTagIds } from "./tag-store";

/** 多久查一次 */
const INTERVAL_MS = 10 * 60_000;
/** 创建不满这么久的标签不参与自动清理（管理员可能刚建、正准备用） */
const MIN_AGE_MS = 60 * 60_000;
/** 名义主体（和源目录自动同步一致） */
const SYSTEM_ACTOR = "system";

/**
 * 空标签自动清理（用户拍板：没有直播间也没有视频的标签自动删掉）。
 * 标签只在导入时不断新建、从来没人回收：源里的频道被同步删掉以后，标签就成了孤儿，
 * 标签栏越积越乱。这里每 10 分钟清一次。
 *
 * 「连续两轮都是空的」才删：刚建出来还没来得及绑内容的标签、或者两轮之间正在绑的，不会被误删。
 * 放在平台自己的定时任务里，不放进同步机器人——机器人是可选组件，不部署它这件事也得生效。
 */
@Injectable()
export class TagCleanupService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(TagCleanupService.name);
  private timer: NodeJS.Timeout | null = null;
  private running = false;
  /** 上一轮就是空的标签 id；这一轮还是空才删 */
  private seenEmpty = new Set<string>();

  onModuleInit(): void {
    this.timer = setInterval(() => void this.tick().catch(() => 0), INTERVAL_MS);
    // 不持有事件循环：进程可以正常退出
    this.timer.unref?.();
  }

  onModuleDestroy(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  /** 定时任务的一轮：返回删掉的个数 */
  async tick(): Promise<number> {
    if (this.running) return 0;
    this.running = true;
    try {
      const empty = new Set(await listEmptyTagIds(Date.now() - MIN_AGE_MS));
      const doomed = [...empty].filter((id) => this.seenEmpty.has(id));
      this.seenEmpty = empty;
      if (doomed.length === 0) return 0;
      const n = await deleteTagsByIds(doomed);
      if (n > 0) {
        this.logger.log(`自动清理了 ${n} 个空标签`);
        await writeAdminAuditLog("tags.auto_cleanup", SYSTEM_ACTOR, { count: n });
      }
      return n;
    } catch (e) {
      // 数据库暂时不可用：这一轮跳过，下一轮再试
      this.logger.warn(`空标签清理失败（本轮跳过）: ${e instanceof Error ? e.message : String(e)}`);
      return 0;
    } finally {
      this.running = false;
    }
  }

  /** 后台「立即清理空标签」：不用等两轮，创建满一小时、现在为空的都删；返回删掉的个数 */
  async cleanupNow(): Promise<number> {
    const ids = await listEmptyTagIds(Date.now() - MIN_AGE_MS);
    const n = await deleteTagsByIds(ids);
    this.seenEmpty.clear();
    if (n > 0) this.logger.log(`后台手动清理了 ${n} 个空标签`);
    return n;
  }
}
