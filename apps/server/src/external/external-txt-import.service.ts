import { BadRequestException, Injectable } from "@nestjs/common";
import { ErrorCode } from "@starlive/shared";
import { BizException } from "../common/errors";
import { getRoom, setRoomStatus } from "../common/room-store";
import { createExternalSource, type ExternalSource } from "./external-store";
import { addContentTag } from "../tags/tag-store";
import {
  probeTxtEntries,
  parseTvboxTxt,
  applyGenrePrefix,
  dedupeByUrl,
  EXTERNAL_TXT_IMPORT_MAX,
  type UploadedTxtFile,
} from "../tvbox/txt-import.service";

/**
 * external 直链源 txt 批量导入——解析 + 内置探活 + 逐条建源建房推流。
 *
 * 与 tvbox txt 导入共用解析/探活实现（parseTvboxTxt / probeTxtEntries），产物不同：
 * 每条存活源走 external create 管道（建房 → 建源 → ffmpeg 拉流），同步执行并返回
 * 逐条结果 [{name,url,ok,roomId?,sourceId?,error?}]。
 *
 * 上限 50 条/次（EXTERNAL_TXT_IMPORT_MAX）：每条存活源常驻一个 ffmpeg 拉流进程
 * （遍历熔断同经验：8 核机 20 路转码 → Load 200+），防单次上传打满 CPU。
 * 命名沿用「genre-name」拼接防重名（与 tvbox txt 导入同模式）。
 */

/** external create 的窄接口（与 ExternalService.create 对齐，单测可注入桩） */
export interface ExternalCreateLike {
  create(
    userId: string,
    input: { name: string; sourceUrl: string; consent?: boolean; tagIds?: string[] },
  ): Promise<ExternalSource & { playbackUrl: string; whepUrl?: string }>;
}

/** 单条导入结果（同步逐条返回，失败不中断整体） */
export interface ExternalTxtItemResult {
  name: string;
  url: string;
  /** 建源+建房+拉流是否成功 */
  ok: boolean;
  /** 成功时：external_sources.id */
  sourceId?: string;
  /** 成功时：生成的 redirect 观看房 id */
  roomId?: string;
  /** 失败原因（探活过但解析失败/建房失败等） */
  error?: string;
  /** 同一路流已接入过（normalizePlaybackUrl 归一化地址判重命中）：跳过不建，不算失败 */
  skipped?: boolean;
}

export interface ExternalTxtImportResult {
  format: "txt";
  /** 解析出条目数（批内 URL 去重后、探活前） */
  parsed: number;
  /** 探活存活数 */
  alive: number;
  /** 探活失败数 */
  dead: number;
  /** 新建源数（= results 中 ok=true 的条数） */
  imported: number;
  /** 因同一归一化播放地址已存在而跳过的条数（用户需求：同一条流不要重复建） */
  skipped: number;
  /** 逐条结果 */
  results: ExternalTxtItemResult[];
}

@Injectable()
export class ExternalTxtImportService {
  /**
   * 上传 txt → 解析 → 内置探活 → 逐条建源建房推流（同步，单条失败不中断）。
   * 全部探活失败 → 业务错误（不建任何源/房）。
   */
  async importTxt(
    userId: string,
    external: ExternalCreateLike,
    input: {
      files: (UploadedTxtFile | undefined)[];
      name?: string;
      tagIds?: string[];
    },
  ): Promise<ExternalTxtImportResult> {
    const files = (input.files ?? []).filter(
      (f): f is UploadedTxtFile => !!f && Buffer.isBuffer(f.buffer) && f.size > 0,
    );
    if (files.length === 0) {
      throw new BadRequestException("缺少 txt 文件（multipart 字段名 file）");
    }

    const entries: { name: string; url: string; genre: string }[] = [];
    for (const f of files) {
      entries.push(...parseTvboxTxt(f.buffer.toString("utf8")));
    }
    if (entries.length === 0) {
      throw new BizException(
        ErrorCode.INVALID_AMOUNT,
        "txt 中解析不出任何频道（支持 TVBox txt / m3u / 纯 URL 行）",
      );
    }
    const channels = dedupeByUrl(applyGenrePrefix(entries));
    if (channels.length === 0) {
      throw new BizException(ErrorCode.INVALID_AMOUNT, "txt 中没有有效频道地址");
    }
    if (channels.length > EXTERNAL_TXT_IMPORT_MAX) {
      throw new BizException(
        ErrorCode.INVALID_AMOUNT,
        `txt 解析出 ${channels.length} 条频道，超过单次上限 ${EXTERNAL_TXT_IMPORT_MAX} 条（每条存活源会启动常驻拉流进程），请拆分后分批导入`,
      );
    }

    // 内置探活（与 tvbox txt 导入同实现同口径），只对存活的走建源管道
    const { alive, dead } = await probeTxtEntries(channels, { timeoutMs: 5000, concurrency: 8 });
    if (alive.length === 0) {
      throw new BizException(
        ErrorCode.INVALID_AMOUNT,
        `全部 ${dead.length} 条频道探活失败（不可达或无有效流），未创建任何直播源`,
      );
    }

    // 逐条建源建房推流（external create 管道：normalize → 预检 → 建房 → 建源 → startPull）
    const tagIds = Array.isArray(input.tagIds) ? input.tagIds : [];
    const results: ExternalTxtItemResult[] = [];
    let imported = 0;
    let skipped = 0;
    for (const ch of alive) {
      const title = (ch.name || "未命名频道").slice(0, 120);
      try {
        // create 自带 normalizeSourceUrl + probePlayable 预检 + 建房+建源+标签+拉流
        const created = await external.create(userId, {
          name: title,
          sourceUrl: ch.url,
          consent: true,
          tagIds,
        });
        // 探活后到拉流之间源可能又抖动：确认房间已置 live，滞留则兜底置位
        await this.ensureRoomActive(created.roomId);
        results.push({
          name: title,
          url: ch.url,
          ok: true,
          sourceId: created.id,
          roomId: created.roomId,
        });
        imported += 1;
      } catch (e) {
        // 同一路流已接入（不同名字 / 只差签名）→ 计「跳过」；其余按失败如实返回
        const duplicate = (e as { duplicateSource?: boolean } | null)?.duplicateSource === true;
        if (duplicate) skipped += 1;
        results.push({
          name: title,
          url: ch.url,
          ok: false,
          ...(duplicate ? { skipped: true } : {}),
          error: e instanceof Error ? e.message : String(e),
        });
      }
    }
    return {
      format: "txt",
      parsed: channels.length,
      alive: alive.length,
      dead: dead.length,
      imported,
      skipped,
      results,
    };
  }

  /** 建源成功但房间状态滞留时的兜底置位（create 正常路径已置 active，通常空操作） */
  async ensureRoomActive(roomId: string): Promise<void> {
    const room = await getRoom(roomId).catch(() => null);
    if (room && room.status !== "active") {
      await setRoomStatus(roomId, "active").catch(() => undefined);
    }
  }
}

/** 标签绑定走同一 addContentTag 口径（外部引用保持 tree-shakable） */
export const EXTERNAL_TXT_TAG_TYPES = ["external", "tvbox_channel"] as const;
void addContentTag;
