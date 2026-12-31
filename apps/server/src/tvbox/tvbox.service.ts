import { Injectable } from "@nestjs/common";
import { ErrorCode } from "@starlive/shared";
import { genId } from "../common/audit";
import { BizException } from "../common/errors";
import { signJwt, verifyJwt } from "../common/jwt";
import { q, q1 } from "../common/mysql";
import { userHasVipRole } from "../common/role-store";
import { withPlayToken } from "../common/play-session";
import { config } from "../config/config";
import {
  createRedirectRoom,
  deleteRoomsBatch,
  getRoom,
  setRoomStatus,
} from "../common/room-store";
import { probePlayable } from "../rooms/room-health.service";
import { addContentTag, createTag, getTagByName, normalizeTagName } from "../tags/tag-store";
import { deleteVodBySub } from "../vod/vod-store";

/** 按名取标签，不存在则创建（并发撞名时重查兜底）。名字先规范化：空白压成一个，最长 30 字 */
export async function ensureTag(rawName: string): Promise<{ id: string; name: string }> {
  const name = normalizeTagName(rawName).slice(0, 30);
  if (!name) throw new Error("标签创建失败: 名字为空");
  const exist = await getTagByName(name);
  if (exist) return exist;
  try {
    return await createTag(name);
  } catch {
    const again = await getTagByName(name);
    if (again) return again;
    throw new Error(`标签创建失败: ${name}`);
  }
}
import { MixService } from "../mix/mix.service";
import {
  bindSubRooms,
  createTvboxSub,
  deleteSubRooms,
  deleteTvboxSub,
  getTvboxSub,
  listSubRoomIds,
  listTvboxSubs,
  type TvboxSub,
} from "./tvbox-sub-store";
import { fetchSubscriptionText, parseSubscription } from "./tvbox-sub-parser";
import { ChannelDedupeIndex, normalizePlaybackUrl } from "./channel-dedupe";

/** 平台名（直播源分组名，三个接口共用） */
export const TVBOX_GROUP = "大西瓜直播";

/** EPG 节目单（公共 diyp 接口，TVBox 频道墙显示节目信息用；无节目时留空即可） */
export const TVBOX_EPG = "http://epg.51zmt.top:8000/api/diyp/";

/** TVBox 专用 token 有效期：电视盒子不便频繁重新配置，签 30 天长 token */
const TVBOX_TOKEN_TTL_SECONDS = 30 * 24 * 3600;

export interface TvboxChannel {
  name: string;
  url: string;
}

export interface TvboxUrls {
  token: string;
  expiresAt: number;
  txtUrl: string;
  m3uUrl: string;
  configUrl: string;
}

/** 订阅摄入公共返回结构（订阅行 + 计数 + 建房明细） */
export type TvboxIngestResult = TvboxSub & {
  imported: number;
  skipped: number;
  /** 去重跳过数：同名同址 / 不同名同址 / 批内归一化地址重复 */
  duplicated: number;
  /** 同名异址的既有房地址更新数（聚合站地址轮换场景） */
  updated: number;
  rooms: { id: string; title: string; status: string }[];
};

/**
 * 频道名单行转义：TVBox TXT 格式按逗号切分「名称,地址」，
 * 房间名里的半角/全角逗号都会破坏解析，统一替换为 ·；换行符压成空格。
 */
export function sanitizeChannelName(name: string): string {
  const cleaned = (name ?? "")
    .replace(/[\r\n]+/g, " ")
    .replace(/[,，]/g, "·")
    .trim();
  return cleaned || "未命名频道";
}

/** HLS 播放地址：统一走 server :3000 的 /hls 反代（单端口部署，可达性与 API 一致） */
export function hlsUrl(appBaseUrl: string, streamKey: string): string {
  const base = appBaseUrl.replace(/\/+$/, "");
  return `${base}/hls/${streamKey}/index.m3u8`;
}

/** TVBox 直播源 TXT 格式：首行「分组名,#genre#」，其后每行「频道名,播放地址」 */
export function buildTxt(channels: TvboxChannel[], group = TVBOX_GROUP): string {
  const lines = [`${group},#genre#`];
  for (const c of channels) {
    lines.push(`${sanitizeChannelName(c.name)},${c.url}`);
  }
  return lines.join("\n") + "\n";
}

/** M3U 格式：部分壳（OK影视/影视仓部分版本）只认 #EXTM3U */
export function buildM3u(
  channels: TvboxChannel[],
  group = TVBOX_GROUP,
  logo = "",
): string {
  const lines = ["#EXTM3U"];
  for (const c of channels) {
    lines.push(
      `#EXTINF:-1 tvg-logo="${logo}" group-title="${group}",${sanitizeChannelName(c.name)}`,
      c.url,
    );
  }
  return lines.join("\n") + "\n";
}

/** TVBox 点播配置壳：填一个地址即配好直播源；点播（vod）暂留空数组 */
export function buildConfig(appBaseUrl: string, group = TVBOX_GROUP): string {
  const base = appBaseUrl.replace(/\/+$/, "");
  const cfg = {
    live: [
      {
        name: group,
        type: 0,
        url: `${base}/api/tvbox/live.txt`,
        epg: TVBOX_EPG,
        logo: "",
      },
    ],
    // 点播源（rooms 侧 vod）：毕业设计暂不开放，留空数组占位，TVBox 忽略空分组
    vod: [],
    _notice: "大西瓜直播（毕业设计）仅提供直播源，点播暂未开放",
  };
  return JSON.stringify(cfg, null, 2) + "\n";
}

interface ChannelRow {
  id: string;
  title: string;
  stream_key: string | null;
}

/**
 * TVBox 直播源接口（毕业设计局域网演示场景）。
 *
 * ⚠️ 会员门禁：TVBox 壳不支持登录态，无法带 JWT/Cookie，
 * 采用「token 化地址」——个人专属地址里带 ?token=<JWT>（同 jwtSecret 签发的 30 天长 token），
 * 无 token / token 无效 / 会员过期 → 403「会员无效」（壳上表现为订阅失败）。
 * 生产环境建议：独立 token 表（可吊销）+ HTTPS + 访问日志脱敏，见 docs/TVBox接入.md。
 */
/** 会员判定：memberships 存在未过期记录，或账号挂了带会员权益的角色（与 VipService 同一口径） */
async function memberActive(userId: string): Promise<boolean> {
  const [row, roleVip] = await Promise.all([
    q1<{ n: string | number }>(
      "SELECT COUNT(*) AS n FROM memberships WHERE user_id = ? AND expires_at > ? LIMIT 1",
      [userId, Date.now()],
    ),
    userHasVipRole(userId),
  ]);
  return Number(row?.n ?? 0) > 0 || roleVip;
}

/**
 * 校验 TVBox 专用 token：必须是 scope=tvbox 的 30 天 token 且会员仍有效。
 * 除订阅接口外，播放鉴权也用它——订阅里每个频道地址都带 tok=sub:<token>，
 * 电视盒子拉流时凭「会员资格」放行（token 过期或会员到期 → 订阅和拉流一起失效）。
 */
export async function authorizeTvboxToken(token: string | undefined): Promise<{ userId: string } | null> {
  if (!token) return null;
  const payload = await verifyJwt(token);
  if (!payload?.sub || payload.scope !== "tvbox") return null;
  if (!(await memberActive(payload.sub))) return null;
  return { userId: payload.sub };
}

@Injectable()
export class TvboxService {
  constructor(private readonly mix: MixService) {}

  /**
   * 频道列表 = 在播（active）+ 公开 + 无密码 + 已有推流 key 的房间；
   * 私密房/密码房不出现在电视端（避免绕过进房密码）；混流中的房间切 mix_<roomId>。
   * playSid：播放会话（订阅 token 即凭据），追加到每个频道地址上。
   */
  async listChannels(playSid?: string): Promise<TvboxChannel[]> {
    const rows = await q<ChannelRow>(
      `SELECT id, title, stream_key
         FROM rooms
        WHERE status = 'active'
          AND banned = 0
          AND is_public = 1
          AND password_hash IS NULL
          AND stream_key IS NOT NULL
        ORDER BY created_at DESC
        LIMIT 200`,
    );
    const out: TvboxChannel[] = [];
    for (const r of rows) {
      // 活跃混流：与 Web 端行为一致，观众看合成流（主画面 + 连麦小窗）
      const key = this.mix.hasActiveMix(r.id) ? `mix_${r.id}` : r.stream_key!;
      out.push({ name: r.title, url: withPlayToken(hlsUrl(config.appBaseUrl, key), playSid) });
    }
    return out;
  }

  /** 会员判定：memberships 存在未过期记录（与 VipService.isVipActive 同一口径） */
  async isMember(userId: string): Promise<boolean> {
    return memberActive(userId);
  }

  /** 校验 ?token=：必须是 TVBox 专用 token（scope=tvbox，30 天）+ 会员有效才放行。
   *  M3：普通登录 JWT（无 scope 或 scope≠tvbox）一律拒绝——
   *  否则 7 天会话 token 可被当 30 天订阅 token 使用，语义混淆且无法独立吊销。 */
  async authorize(token: string | undefined): Promise<{ ok: boolean; userId?: string }> {
    const who = await authorizeTvboxToken(token);
    return who ? { ok: true, userId: who.userId } : { ok: false };
  }

  /** 为「我的」页签发个人专属 TVBox token（30 天），并拼出三个完整订阅地址 */
  async issueMyUrls(userId: string): Promise<TvboxUrls> {
    const token = await signJwt({ sub: userId, scope: "tvbox" }, TVBOX_TOKEN_TTL_SECONDS);
    const base = config.appBaseUrl.replace(/\/+$/, "");
    const qs = `token=${encodeURIComponent(token)}`;
    return {
      token,
      expiresAt: Date.now() + TVBOX_TOKEN_TTL_SECONDS * 1000,
      txtUrl: `${base}/api/tvbox/live.txt?${qs}`,
      m3uUrl: `${base}/api/tvbox/m3u?${qs}`,
      configUrl: `${base}/api/tvbox/config.json?${qs}`,
    };
  }

  /* ---------------- TVBox 订阅源摄入（admin 内容源管理第三 tab） ---------------- */

  /** 订阅频道房间归类分区（用户拍板：归影视类） */
  static readonly SUB_CATEGORY = "热门影视";

  /**
   * 摄入订阅源：拉取 → 解析（TXT/M3U/config.json 自动探测，单条失败跳过）→
   * 每条频道**先预检**（5s 超时浏览器 UA，不可达跳过不入库）→ 跨订阅**去重**
   * （归一名+地址 + 全局地址去重，重复频道不建新房）→ 批量创建 room_type=redirect 房间
   * （归影视区 + 绑定所选标签）→ 登记订阅与映射。
   * 返回 { imported, skipped, duplicated, rooms }：
   * imported=入库频道数，skipped=预检不可达跳过数，duplicated=重复去重合并数
   * （同名同址跳过 + 同名不同址更新已有房 + 不同名同址跳过）。
   */
  async ingestSub(
    userId: string,
    input: { name: string; subUrl: string; tagIds?: string[] },
  ): Promise<TvboxIngestResult> {
    const name = (input.name ?? "").trim();
    if (!name || name.length > 128) {
      throw new BizException(ErrorCode.INVALID_AMOUNT, "请填写订阅名称（≤128 字）");
    }
    const subUrl = (input.subUrl ?? "").trim();
    if (!/^https?:\/\//i.test(subUrl) || subUrl.length > 512) {
      throw new BizException(ErrorCode.INVALID_AMOUNT, "订阅地址必须以 http(s):// 开头且 ≤512 字");
    }

    const text = await fetchSubscriptionText(subUrl).catch((e: unknown) => {
      throw new BizException(
        ErrorCode.INVALID_AMOUNT,
        `订阅拉取失败：${e instanceof Error ? e.message : String(e)}`,
      );
    });
    const { format, channels } = parseSubscription(text);
    if (channels.length === 0) {
      throw new BizException(ErrorCode.INVALID_AMOUNT, "订阅内容解析不出任何频道（支持 TXT/M3U/config.json）");
    }
    return this.ingestChannels(userId, {
      name,
      subUrl,
      channels,
      tagIds: input.tagIds,
      probeTimeoutMs: 8000,
    });
  }

  /**
   * 订阅摄入公共管道（URL 订阅 ingestSub、本地 JSON/TXT 导入、统一内容导入共用）：
   * 逐条**先预检**（并发窗口 8，不可达跳过不入库）→ 跨订阅 / 跨导入入口**去重**
   * （归一名+地址 + 全局地址，重复频道不建新房）→ 批量创建 room_type=redirect 房间
   * （归影视区 + 绑定所选标签）→ 登记订阅与映射。
   * 返回 { imported, skipped, duplicated, rooms }：
   * imported=入库频道数，skipped=预检不可达跳过数，duplicated=重复去重合并数
   * （同名同址跳过 + 同名不同址更新已有房 + 不同名同址跳过）。
   */
  async ingestChannels(
    userId: string,
    input: {
      name: string;
      subUrl: string;
      channels: { name: string; url: string }[];
      tagIds?: string[];
      probeTimeoutMs?: number;
      /**
       * 跳过管道内预检（txt 导入专用：探活已在 txt-import.service 内置完成，
       * 不再重复探测一遍；此时传入的 channels 即已验活的存活列表）
       */
      skipProbe?: boolean;
      /** 房间归类分区；缺省沿用订阅导入的「热门影视」（统一上传导入传「精彩直播」） */
      category?: string;
      /** 登记订阅时 channelCount 的追加计数（统一上传导入把点播条目也计入订阅频道数） */
      subChannelCountBonus?: number;
      /** 每频道自动归类标签回调：返回标签名则 ensure 标签并绑定到频道房（null 跳过） */
      autoTagger?: (ch: { name: string; url: string }) => string | null;
    },
  ): Promise<TvboxIngestResult> {
    const name = input.name;
    const subUrl = input.subUrl;

    // 逐条预检（并发窗口 8，防大订阅几十条并发探测打爆源站）；
    // 不可达频道直接跳过不入库（用户拍板：死链不进库，导入统计里如实汇报）。
    // skipProbe=true（txt 导入）：探活已在 txt-import.service 内置完成，跳过避免重复探测。
    // 先把批内「归一化后同一地址」的重复条目去掉：同一路流被源站换了名字（或只换了签名 query）
    // 时不必重复探活，也不该走到建房（用户反馈：名字不同内容相同的频道会在广场重复）。
    const rawCandidates = input.channels.slice(0, 500).filter((ch) => ch.url);
    let duplicated = 0;
    const seenCandidateUrls = new Set<string>();
    const candidates = rawCandidates.filter((ch) => {
      const key = normalizePlaybackUrl(ch.url);
      if (seenCandidateUrls.has(key)) {
        duplicated += 1;
        return false;
      }
      seenCandidateUrls.add(key);
      return true;
    });
    const importedChans: { name: string; url: string }[] = [];
    let skipped = 0;
    if (input.skipProbe) {
      importedChans.push(...candidates);
    } else {
      const CONC = 8;
      const probeTimeoutMs = input.probeTimeoutMs ?? 8000;
      for (let i = 0; i < candidates.length; i += CONC) {
        const batch = candidates.slice(i, i + CONC);
        const results = await Promise.all(
          batch.map(async (ch) => ({
            ch,
            ok: await probePlayable(ch.url, probeTimeoutMs).catch(() => false),
          })),
        );
        for (const r of results) {
          if (r.ok) importedChans.push(r.ch);
          else skipped += 1;
        }
      }
      if (importedChans.length === 0) {
        throw new BizException(
          ErrorCode.INVALID_AMOUNT,
          `全部 ${skipped} 条频道均不可达，已取消导入（未写入任何频道）`,
        );
      }
    }

    // 跨订阅 / 跨导入入口去重（用户需求：名字不同、内容相同的直播间不要在广场重复）。
    // 索引 = 全局现存 redirect 房（title+playback_url+roomId）+ 后台「外部直播源」的源地址，
    // 批内入库一条登记一条。
    // - 同归一名同址 → 跳过建新房（计 duplicated）
    // - 同归一名异址 → **更新已有房 playback_url**（聚合站等源站地址会轮换，
    //   同名频道以最新地址为准；旧房不删不重建，on-demand 转推下次打开用新地址）
    // - 不同名同归一化地址 → 跳过建新房（计 duplicated；无论 query 签名是否不同）
    const dedupe = new ChannelDedupeIndex();
    const existingRooms = await q<{ id: string; title: string; playback_url: string | null }>(
      `SELECT id, title, playback_url FROM rooms WHERE room_type = 'redirect' AND banned = 0`,
    );
    for (const r of existingRooms) {
      if (r.playback_url) dedupe.add(r.title, r.playback_url, r.id);
    }
    // 外部直播源（external_sources）的 redirect 房 playback_url 是平台自己的 /hls/ext_…，
    // 源地址只存在源表里；把它们也登记进地址索引，避免同一条流被 tvbox 再导入一次。
    // 查询失败不影响导入（退化为只按 redirect 房地址去重）。
    const externalSources = await q<{ source_url: string | null; origin_url: string | null; room_id: string | null }>(
      `SELECT source_url, origin_url, room_id FROM external_sources`,
    ).catch(() => []);
    for (const s of externalSources) {
      if (s?.source_url) dedupe.addUrl(s.source_url, s.room_id ?? undefined);
      if (s?.origin_url) dedupe.addUrl(s.origin_url, s.room_id ?? undefined);
    }

    // 每条可达频道一个 redirect 观看房（归影视区）；单条失败跳过不阻断
    const tagIds = Array.isArray(input.tagIds) ? input.tagIds : [];
    const createdRooms: { id: string; title: string; status: string }[] = [];
    const roomIds: string[] = [];
    let imported = 0;
    let updated = 0;
    for (const ch of importedChans) {
      // 频道名兜底清洗（解析层已清洗，防御性再过一遍）
      const title = (ch.name || "未命名频道").slice(0, 120);
      // 同归一名判定：
      // - 同址 → 已在库，跳过（计 duplicated）
      // - 异址 → **更新已有房 playback_url**（聚合站等源站地址轮换，同名频道以最新地址为准）
      const hit = dedupe.match(title, ch.url);
      if (hit) {
        if (hit.type === "same_url" || !hit.roomId) {
          duplicated += 1;
          continue;
        }
        // 新地址若已被另一间房占用（不同名同址），更新会制造「两房同一地址」——
        // 直接按重复跳过，保证一个地址只对应一间 redirect 房。
        const urlHit = dedupe.matchUrl(ch.url);
        if (urlHit?.roomId && urlHit.roomId !== hit.roomId) {
          duplicated += 1;
          continue;
        }
        // 同名异址：更新既有房地址（不删不重建，房间 id 稳定——收藏/订阅引用不失效）
        try {
          await q("UPDATE rooms SET playback_url = ?, updated_at = ? WHERE id = ?", [
            ch.url,
            Date.now(),
            hit.roomId,
          ]);
          dedupe.add(title, ch.url, hit.roomId);
          roomIds.push(hit.roomId);
          updated += 1;
        } catch {
          duplicated += 1;
        }
        continue;
      }
      // 不同名同址：已有 redirect 房（含其它订阅 / 外部直播源）占用同一路流 → 不建新房
      if (dedupe.matchUrl(ch.url)) {
        duplicated += 1;
        continue;
      }
      const roomId = genId("room_");
      try {
        await createRedirectRoom({
          id: roomId,
          title,
          ownerId: userId,
          category: input.category ?? TvboxService.SUB_CATEGORY,
          status: "idle",
          playbackUrl: ch.url,
        });
      } catch {
        // 单条失败（如 id 撞车）跳过，不阻断整体摄入
        continue;
      }
      // 入库成功登记进去重索引：批内后续同归一名/同址频道直接判重
      dedupe.add(title, ch.url, roomId);
      roomIds.push(roomId);
      imported += 1;
      // 标签绑定（可多选可不选）：tvbox_channel 口径按房间 id 记
      for (const t of tagIds) await addContentTag("tvbox_channel", roomId, t);
      // 自动归类标签：按规则判定（福利视频/电视频道/体育/电影…），标签不存在自动创建
      if (input.autoTagger) {
        try {
          const autoName = input.autoTagger(ch);
          if (autoName) {
            const tag = await ensureTag(autoName);
            await addContentTag("tvbox_channel", roomId, tag.id);
          }
        } catch {
          // 自动标签失败不影响入库
        }
      }
      createdRooms.push({ id: roomId, title, status: "idle" });
    }
    if (roomIds.length === 0 && duplicated === 0) {
      throw new BizException(ErrorCode.INTERNAL, "订阅频道全部创建失败");
    }
    // roomIds 为空但 duplicated>0：全部频道与现有直播间重复——导入「成功」但零新增，
    // 照常登记订阅行（channelCount=0）并返回三计数，前端提示「导入 0 条/去重合并 N 条」

    const sub = await createTvboxSub({
      id: genId("sub_"),
      name,
      subUrl,
      // roomIds 含新建与同名更新的既有房（更新分支可能重复收集同一房）——去重计数
      channelCount: [...new Set(roomIds)].length + (input.subChannelCountBonus ?? 0),
      createdBy: userId,
    });
    await bindSubRooms(sub.id, roomIds);
    return {
      ...sub,
      imported,
      skipped,
      duplicated,
      updated,
      rooms: createdRooms,
    };
  }

  /** 订阅列表 */
  async listSubs(): Promise<TvboxSub[]> {
    return listTvboxSubs();
  }

  /**
   * 删除订阅：连同其生成的 redirect 房间一起删（含标签映射级联清理）；
   * 来自源目录的订阅，它带进来的影视条目也一并删。
   * sourceFile：这条订阅对应目录里的哪个文件（不是来自目录的为 null）——调用方据此让源目录忘掉它，
   * 文件还在目录里的话下一次扫描会重新登记。
   */
  async deleteSub(id: string): Promise<{ ok: true; removedRooms: number; sourceFile: string | null }> {
    const sub = await getTvboxSub(id);
    if (!sub) throw new BizException(ErrorCode.NOT_FOUND, "订阅不存在");
    const roomIds = await listSubRoomIds(id);
    // 先删映射再删房最后删订阅（任一步失败重试即可，无半态危害）
    await deleteSubRooms(id);
    await deleteRoomsBatch(roomIds);
    await deleteTvboxSub(id);
    // 级联删频道标签映射（tvbox_channel 口径按房间 id 记）
    const { deleteContentTags } = await import("../tags/tag-store");
    for (const roomId of roomIds) {
      await deleteContentTags("tvbox_channel", roomId).catch(() => undefined);
    }
    await deleteVodBySub(id).catch(() => 0);
    return { ok: true, removedRooms: roomIds.length, sourceFile: sub.syncSourceFile };
  }

  /**
   * 批量删除订阅：合并页订阅 tab 勾选多条后一次提交。
   * 不存在的 id 跳过；TVBox 频道房是直连源（无 ffmpeg 进程），直接级联删房+删映射+删订阅行。
   */
  async deleteSubsBatch(
    ids: string[],
  ): Promise<{ ok: true; removed: number; removedRooms: number; sourceFiles: string[] }> {
    const uniq = [...new Set((ids ?? []).map((s) => String(s ?? "").trim()).filter(Boolean))];
    if (uniq.length === 0) {
      throw new BizException(ErrorCode.INVALID_AMOUNT, "请选择要删除的订阅");
    }
    if (uniq.length > 100) {
      throw new BizException(ErrorCode.INVALID_AMOUNT, "单次最多删除 100 个订阅");
    }
    let removedRooms = 0;
    let removed = 0;
    const sourceFiles: string[] = [];
    const { deleteContentTags } = await import("../tags/tag-store");
    for (const id of uniq) {
      const sub = await getTvboxSub(id);
      if (!sub) continue; // 已删/不存在：跳过不阻断
      const roomIds = await listSubRoomIds(id);
      await deleteSubRooms(id);
      await deleteRoomsBatch(roomIds);
      await deleteTvboxSub(id);
      // 级联删频道标签映射
      for (const roomId of roomIds) {
        await deleteContentTags("tvbox_channel", roomId).catch(() => undefined);
      }
      await deleteVodBySub(id).catch(() => 0);
      if (sub.syncSourceFile) sourceFiles.push(sub.syncSourceFile);
      removed += 1;
      removedRooms += roomIds.length;
    }
    return { ok: true, removed, removedRooms, sourceFiles };
  }

  /** 把订阅生成的房间批量置为 live（源可达时手动/定时刷新用）；当前摄入默认 idle，观看时由播放器直连源 */
  async setSubRoomsStatus(subId: string, status: "idle" | "active"): Promise<number> {
    const roomIds = await listSubRoomIds(subId);
    let n = 0;
    for (const roomId of roomIds) {
      const room = await getRoom(roomId).catch(() => null);
      if (!room) continue;
      await setRoomStatus(roomId, status).catch(() => undefined);
      n += 1;
    }
    return n;
  }
}
