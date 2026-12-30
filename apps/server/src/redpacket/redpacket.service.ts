import { Injectable, Logger, type OnModuleDestroy, type OnModuleInit } from "@nestjs/common";
import { createHash } from "crypto";
import { ErrorCode, type Redpacket, type RedpacketMode } from "@starlive/shared";
import { genId } from "../common/audit";
import { getBizConfig } from "../common/config-store";
import { BizException } from "../common/errors";
import { EVT, publishEvent } from "../common/event-bus";
import { q, q1, tx } from "../common/mysql";
import { redis, redisPipeline } from "../common/redis";
import { getRoom } from "../common/room-store";
import { Keys } from "@starlive/shared";

const EXPIRE_MS = 24 * 60 * 60 * 1000;

function splitAmounts(total: number, count: number, mode: RedpacketMode): number[] {
  if (mode === "equal") {
    const base = Math.floor(total / count);
    const parts = new Array(count).fill(base);
    parts[count - 1] += total - base * count;
    return parts;
  }
  const parts: number[] = [];
  let remaining = total;
  for (let i = 0; i < count - 1; i++) {
    const max = Math.max(1, Math.floor((remaining / (count - i)) * 2));
    const part = Math.max(1, Math.floor(Math.random() * max));
    parts.push(part);
    remaining -= part;
  }
  parts.push(Math.max(1, remaining));
  return parts;
}

interface RedpacketRow {
  id: string;
  room_id: string;
  sender_id: string;
  total: string | number;
  count: string | number;
  mode: RedpacketMode;
  amounts: string;
  remaining_count: string | number;
  created_at: string | number;
  expires_at: string | number;
  /** 过期后退回发送方的金额（0 = 尚未退回） */
  refunded_amount: string | number | null;
}

/** mysql2 遇 JSON 列 + dateStrings 时可能返回已解析对象：两种形态都兼容 */
function parseAmounts(raw: unknown): number[] {
  if (typeof raw === "string") return JSON.parse(raw) as number[];
  if (Array.isArray(raw)) return raw as number[];
  return JSON.parse(String(raw)) as number[];
}

/**
 * 红包资金全走 MySQL 事务（C3 修复）：
 * - create：同一事务内原子扣发送方余额（UPDATE ... WHERE coins >= ? 影响行数=0 即余额不足）
 *   + 写红包行 + 写发送方流水，杜绝「MySQL 校验、Redis 扣款」的两本账。
 * - claim：同一事务内 FOR UPDATE 锁红包行，取下一个份数序号，原子扣红包剩余份数
 *   + 加领取方余额 + 写 (redpacket_id, user_id) 领取记录（主键唯一兜底防重复领取）
 *   + 写领取方流水。DB 唯一约束 (redpacket_id, seq) 兜底「同一份金额并发领两次」（双花）。
 * - refundExpired：24 小时到期后没人抢的那几份退回发送方（旧逻辑这笔钱永久悬空）。
 * - Redis 仅保留房间红包索引（zset，供 list 接口拉取 ID），不再是资金事实源。
 */
@Injectable()
export class RedpacketService implements OnModuleDestroy, OnModuleInit {
  private readonly logger = new Logger(RedpacketService.name);
  private sweepTimer: NodeJS.Timeout | null = null;
  async create(input: {
    roomId: string;
    senderId: string;
    total: number;
    count: number;
    mode: RedpacketMode;
  }) {
    const total = Math.floor(input.total);
    const count = Math.floor(input.count);
    if (total <= 0) throw new BizException(ErrorCode.INVALID_AMOUNT, "红包金额无效");
    if (count < 1 || count > 100) throw new BizException(ErrorCode.INVALID_AMOUNT, "红包个数 1-100");
    if (total < count) throw new BizException(ErrorCode.INVALID_AMOUNT, "金额不能小于个数");

    const room = await getRoom(input.roomId);
    if (!room) throw new BizException(ErrorCode.NOT_FOUND, "房间不存在");

    // admin（超管）为纯管理角色：不消费——禁止发红包
    {
      const { resolveAdmin } = await import("../common/admin");
      const admin = await resolveAdmin(input.senderId).catch(() => null);
      if (admin?.isSuperAdmin) {
        throw new BizException(ErrorCode.FORBIDDEN, "管理员账号不支持发红包", 403);
      }
    }

    const id = genId("rp_");
    const now = Date.now();
    const amounts = splitAmounts(total, count, input.mode);

    // 钱包行预建在事务外（幂等 UPSERT），减少事务内锁范围
    await q(
      `INSERT INTO wallets (user_id, coins, frozen_coins, total_recharged, total_withdrawn, total_received, updated_at)
       VALUES (?, 0, 0, 0, 0, 0, ?) ON DUPLICATE KEY UPDATE user_id = user_id`,
      [input.senderId, now],
    );

    await tx(async (conn) => {
      // 原子条件扣款：WHERE coins >= ? 保证并发下不会扣成负数（影响行数=0 即余额不足）
      const [res] = await conn.execute(
        `UPDATE wallets SET coins = coins - ?, updated_at = ? WHERE user_id = ? AND coins >= ?`,
        [total, now, input.senderId, total],
      );
      if (Number((res as { affectedRows?: number }).affectedRows ?? 0) === 0) {
        const currency = (await getBizConfig()).currency_name || "星币";
        throw new BizException(ErrorCode.INSUFFICIENT_BALANCE, `${currency}余额不足`);
      }
      const balRow = (await conn.query("SELECT coins FROM wallets WHERE user_id = ? LIMIT 1", [
        input.senderId,
      ])) as unknown as [{ coins: string | number }[]];
      const after = Number(balRow[0][0]?.coins ?? 0);

      await conn.execute(
        `INSERT INTO redpackets (id, room_id, sender_id, total, count, mode, amounts, remaining_count, created_at, expires_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [id, input.roomId, input.senderId, total, count, input.mode, JSON.stringify(amounts), count, now, now + EXPIRE_MS],
      );
      await conn.execute(
        `INSERT INTO wallet_transactions (id, user_id, type, amount, balance_after, ref_id, meta, created_at)
         VALUES (?, ?, 'redpacket_send', ?, ?, ?, ?, ?)`,
        [genId("tx_"), input.senderId, -total, after, id, `redpacket:${id}`, Date.now()],
      );
    });

    const packet: Redpacket = {
      id,
      roomId: input.roomId,
      senderId: input.senderId,
      total,
      count,
      mode: input.mode,
      createdAt: now,
      expiresAt: now + EXPIRE_MS,
    };
    // 房间红包索引进 Redis zset（仅 ID 索引供 list 用；资金与领取态全在 MySQL）
    await redisPipeline((p) => {
      p.zadd(Keys.roomRedpackets(input.roomId), now, id);
    });

    publishEvent(EVT.REDPACKET_CREATED, { id, roomId: input.roomId, total, count, mode: input.mode, ts: now });
    return { id: packet.id };
  }

  async claim(redpacketId: string, userId: string) {
    const now = Date.now();

    // 领取记录主键 (redpacket_id, user_id)：先撞一次唯一约束，快速路径免锁。
    // 占位行 seq 用「每用户唯一」的负数（-userId 哈希），避免两个并发占位行撞
    // (redpacket_id, seq) 唯一键；真实 seq 在事务内更新。
    const placeholderSeq = -1 - Math.abs(parseInt(createHash("md5").update(userId).digest("hex").slice(0, 6), 16) % 1_000_000_000);
    try {
      await q(
        `INSERT INTO redpacket_claims (redpacket_id, user_id, amount, seq, created_at)
         VALUES (?, ?, 0, ?, ?)`,
        [redpacketId, userId, placeholderSeq, now],
      );
    } catch (e) {
      if ((e as Error & { code?: string }).code === "ER_DUP_ENTRY") {
        throw new BizException(ErrorCode.DUPLICATE_CLAIM, "你已经领取过该红包");
      }
      throw e;
    }

    // 钱包行预建在事务外（幂等 UPSERT）
    await q(
      `INSERT INTO wallets (user_id, coins, frozen_coins, total_recharged, total_withdrawn, total_received, updated_at)
       VALUES (?, 0, 0, 0, 0, 0, ?) ON DUPLICATE KEY UPDATE user_id = user_id`,
      [userId, now],
    );

    try {
      const amount = await tx(async (conn) => {
        const rows = (await conn.query("SELECT * FROM redpackets WHERE id = ? LIMIT 1 FOR UPDATE", [
          redpacketId,
        ])) as unknown as [RedpacketRow[]];
        const rp = rows[0][0];
        if (!rp) throw new BizException(ErrorCode.NOT_FOUND, "红包不存在");
        if (Number(rp.expires_at) < now) {
          throw new BizException(ErrorCode.REDPACKET_EXPIRED, "红包已过期");
        }
        const remaining = Number(rp.remaining_count);
        if (remaining <= 0) throw new BizException(ErrorCode.REDPACKET_EMPTY, "红包已抢完");

        const amounts = parseAmounts(rp.amounts);
        const seq = amounts.length - remaining; // 按序领取：下一位 = 总份数 - 剩余份数
        const amount = amounts[seq];
        if (!Number.isFinite(amount) || amount <= 0) {
          throw new BizException(ErrorCode.INTERNAL, "红包拆分数据异常");
        }

        // 原子扣剩余份数：WHERE remaining_count = ? 保证并发下只有一请求成功扣同一份
        const [decRes] = await conn.execute(
          `UPDATE redpackets SET remaining_count = remaining_count - 1 WHERE id = ? AND remaining_count = ?`,
          [redpacketId, remaining],
        );
        if (Number((decRes as { affectedRows?: number }).affectedRows ?? 0) === 0) {
          throw new BizException(ErrorCode.REDPACKET_EMPTY, "红包已抢完");
        }

        // 加领取方余额（事务内，无需再校验：入账恒为正数）
        await conn.execute(
          `UPDATE wallets SET coins = coins + ?, updated_at = ? WHERE user_id = ?`,
          [amount, now, userId],
        );
        const balRow = (await conn.query("SELECT coins FROM wallets WHERE user_id = ? LIMIT 1", [
          userId,
        ])) as unknown as [{ coins: string | number }[]];
        const after = Number(balRow[0][0]?.coins ?? 0);

        // 领取记录落地（快速路径占位行更新金额与 seq；(redpacket_id, seq) 唯一键兜底双花）
        await conn.execute(
          `UPDATE redpacket_claims SET amount = ?, seq = ? WHERE redpacket_id = ? AND user_id = ?`,
          [amount, seq, redpacketId, userId],
        );
        await conn.execute(
          `INSERT INTO wallet_transactions (id, user_id, type, amount, balance_after, ref_id, meta, created_at)
           VALUES (?, ?, 'redpacket_receive', ?, ?, ?, ?, ?)`,
          [genId("tx_"), userId, amount, after, redpacketId, `redpacket:${redpacketId}`, now],
        );

        return amount;
      });

      publishEvent(EVT.REDPACKET_CLAIMED, {
        redpacketId,
        roomId: await this.roomIdOf(redpacketId),
        userName: userId,
        amount,
        ts: Date.now(),
      });
      return { amount };
    } catch (e) {
      // 业务失败（抢完/过期/数据异常）时清掉占位行，允许用户后续再试其它红包状态
      if ((e as { code?: number })?.code !== ErrorCode.DUPLICATE_CLAIM) {
        await q("DELETE FROM redpacket_claims WHERE redpacket_id = ? AND user_id = ? AND amount = 0", [
          redpacketId,
          userId,
        ]).catch(() => undefined);
      }
      throw e;
    }
  }

  /**
   * 红包过期后退回未领部分：24 小时到期后还剩几份没人抢，这些钱原本会永久停在
   * 「已从发送方扣掉、却没人领到」的悬空状态。退回金额 = 剩余份数对应的金额之和。
   * 幂等：refunded_amount 非 0 即已退过；退完把剩余份数清零（过期后本来也不能再抢）。
   * 返回本次退回金额（无需退回时返回 0）。
   */
  async refundExpired(redpacketId: string): Promise<number> {
    return tx(async (conn) => {
      const rows = (await conn.query("SELECT * FROM redpackets WHERE id = ? LIMIT 1 FOR UPDATE", [
        redpacketId,
      ])) as unknown as [RedpacketRow[]];
      const rp = rows[0][0];
      if (!rp) return 0;
      const remaining = Number(rp.remaining_count);
      if (remaining <= 0 || Number(rp.expires_at) >= Date.now() || Number(rp.refunded_amount ?? 0) > 0) {
        return 0;
      }
      const amounts = parseAmounts(rp.amounts);
      const refund = amounts.slice(amounts.length - remaining).reduce((s, n) => s + (Number(n) || 0), 0);
      const now = Date.now();
      if (refund > 0) {
        await conn.execute(
          `INSERT INTO wallets (user_id, coins, frozen_coins, total_recharged, total_withdrawn, total_received, updated_at)
           VALUES (?, 0, 0, 0, 0, 0, ?) ON DUPLICATE KEY UPDATE user_id = user_id`,
          [rp.sender_id, now],
        );
        await conn.execute("UPDATE wallets SET coins = coins + ?, updated_at = ? WHERE user_id = ?", [
          refund,
          now,
          rp.sender_id,
        ]);
        const balRow = (await conn.query("SELECT coins FROM wallets WHERE user_id = ? LIMIT 1", [
          rp.sender_id,
        ])) as unknown as [{ coins: string | number }[]];
        const after = Number(balRow[0][0]?.coins ?? 0);
        await conn.execute(
          `INSERT INTO wallet_transactions (id, user_id, type, amount, balance_after, ref_id, meta, created_at)
           VALUES (?, ?, 'redpacket_refund', ?, ?, ?, ?, ?)`,
          [genId("tx_"), rp.sender_id, refund, after, rp.id, `redpacket:${rp.id}`, now],
        );
      }
      await conn.execute("UPDATE redpackets SET refunded_amount = ?, remaining_count = 0 WHERE id = ?", [
        refund,
        rp.id,
      ]);
      return refund;
    });
  }

  /** 定时清理：把已过期且还有剩余的红包逐个退回（单条失败不影响其余，下一轮重试） */
  async sweepExpired(now = Date.now()): Promise<{ checked: number; refunded: number }> {
    const rows = await q<{ id: string }>(
      "SELECT id FROM redpackets WHERE expires_at < ? AND remaining_count > 0 AND refunded_amount = 0 LIMIT 200",
      [now],
    );
    let coins = 0;
    for (const r of rows) {
      try {
        coins += await this.refundExpired(r.id);
      } catch (e) {
        this.logger.warn(`[redpacket:${r.id}] 过期退回失败: ${e instanceof Error ? e.message : String(e)}`);
      }
    }
    return { checked: rows.length, refunded: coins };
  }

  onModuleInit(): void {
    this.sweepTimer = setInterval(() => {
      void this.sweepExpired().catch((e) =>
        this.logger.warn(`红包过期清理失败: ${e instanceof Error ? e.message : String(e)}`),
      );
    }, 5 * 60_000);
    this.sweepTimer.unref?.();
  }

  onModuleDestroy(): void {
    if (this.sweepTimer) clearInterval(this.sweepTimer);
  }

  async list(roomId: string) {
    const now = Date.now();
    // 只取最新 50 个 ID（Redis zset 仅作索引），详情一律以 MySQL 为准
    const ids = await redis().zrevrange(Keys.roomRedpackets(roomId), 0, 49);
    if (ids.length === 0) return [];

    const placeholders = ids.map(() => "?").join(",");
    const rows = await q<RedpacketRow & { claimed_count: string | number }>(
      `SELECT r.id, r.room_id, r.sender_id, r.total, r.count, r.mode, r.remaining_count, r.created_at, r.expires_at,
              r.refunded_amount,
              (SELECT COUNT(*) FROM redpacket_claims c WHERE c.redpacket_id = r.id) AS claimed_count
         FROM redpackets r
        WHERE r.id IN (${placeholders})
        ORDER BY r.created_at DESC`,
      ids,
    );
    // 有人打开红包面板时顺手把过期未领完的退回（不等 5 分钟一轮的定时清理）
    for (const r of rows) {
      if (Number(r.expires_at) < now && Number(r.remaining_count) > 0 && Number(r.refunded_amount ?? 0) === 0) {
        const refundedCoins = await this.refundExpired(r.id).catch((e) => {
          this.logger.warn(`[redpacket:${r.id}] 过期退回失败: ${e instanceof Error ? e.message : String(e)}`);
          return 0;
        });
        if (refundedCoins > 0) {
          r.refunded_amount = refundedCoins;
          r.remaining_count = 0;
        }
      }
    }
    const out: Array<Record<string, unknown>> = [];
    for (const r of rows) {
      if (!r?.id) continue;
      const total = Number(r.total);
      const count = Number(r.count);
      const claimed = Number(r.claimed_count);
      // 退回后剩余份数已清零：是否「抢光」要看实际领取数，而不是剩余份数
      const refunded = Number(r.refunded_amount ?? 0) > 0;
      const remainingCount = refunded ? count - claimed : Number(r.remaining_count);
      out.push({
        id: r.id,
        roomId: r.room_id,
        senderId: r.sender_id,
        total,
        count,
        mode: r.mode,
        createdAt: Number(r.created_at),
        expiresAt: Number(r.expires_at),
        claimed,
        expired: Number(r.expires_at) < now,
        empty: remainingCount <= 0,
        /** 未领完的部分已退回发送方 */
        refunded,
      });
    }
    return out;
  }

  /** 单个红包详情（抢红包前校验可用性） */
  async detail(redpacketId: string) {
    return q1<Record<string, unknown>>("SELECT * FROM redpackets WHERE id = ? LIMIT 1", [redpacketId]);
  }

  /** 领取事件广播需要 roomId：从红包行补读（事务外，容错） */
  private async roomIdOf(redpacketId: string): Promise<string> {
    const r = await q1<{ room_id: string }>("SELECT room_id FROM redpackets WHERE id = ? LIMIT 1", [
      redpacketId,
    ]);
    return r?.room_id ?? "";
  }
}
