import { Injectable } from "@nestjs/common";
import { createHash, randomBytes } from "crypto";
import { ErrorCode, type Room } from "@starlive/shared";
import { genId } from "../common/audit";
import { cached, invalidateCache } from "../common/cache";
import { BizException } from "../common/errors";
import { issueRoomPlaySession, PLAY_SESSION_TTL_MS } from "../common/play-session";
import { roomPublishToken, withPublishToken } from "../common/publish-token";
import { assertRoomEntry, roomAuthority, roomEntryDenial } from "../common/room-authority";
import { busyView, findActiveCallOfRoom } from "../private-call/pv-store";
import {
  bindStreamKey,
  countNormalRoomsByOwner,
  countViewers,
  countViewersBatch,
  createRoom,
  deleteRoom,
  getRoom,
  getViewerIds,
  heartbeatViewer,
  listRooms,
  removeViewer,
  setRoomField,
  setRoomStatus,
  updateRoomStream,
  type RoomListRow,
} from "../common/room-store";
import {
  addFollow,
  countFollowing,
  followStatus as followStatusSql,
  isFollowing,
  listFollowingIds,
  removeFollow,
} from "../common/follow-store";
import { config } from "../config/config";
import { MixService } from "../mix/mix.service";
import { mixPlaybackUrl, mixStreamKey } from "../mix/mix.service";
import { listContentTagNamesBatch } from "../tags/tag-store";
import { normalizePlaybackUrl } from "../tvbox/channel-dedupe";
import { isRestreamRoom, restreamPath } from "./on-demand-pull.service";
import { PlazaPoolService } from "./plaza-pool.service";
import { StreamService } from "../stream/stream.service";
import { VipService } from "../vip/vip.service";
import { isWebrtcPlaybackEnabled } from "../common/feature-flags";

/** 生成 WHEP 播放地址（WebRTC 低延迟）；未配置前缀或运行时开关关闭则返回 undefined（自动回落 HLS） */
function buildWhepUrl(path: string | undefined, playbackEnabled = true): string | undefined {
  if (!path || !playbackEnabled) return undefined;
  const base = (config.webrtcBaseUrl ?? "").replace(/\/+$/, "");
  return base ? `${base}/${path}/whep` : undefined;
}

/** 主播推流用 WHIP 地址（与 WHEP 同一 MediaMTX 基址） */
function buildWhipUrl(path: string | undefined): string | undefined {
  if (!path) return undefined;
  const base = (config.webrtcBaseUrl ?? "").replace(/\/+$/, "");
  return base ? `${base}/${path}/whip` : undefined;
}

/** 游客播放会话的固定有效期 = 免费试看时长（到点必须登录 / 开会员才能继续看） */
function slugify(s: string): string {
  return s
    .toLowerCase()
    .trim()
    .replace(/[^a-z0-9\u4e00-\u9fa5]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 40);
}

function hashPassword(pwd: string): string {
  return createHash("sha256").update(pwd).digest("hex");
}

/**
 * 列表 / 广场输出按「归一化播放地址」防御性去重（用户反馈：历史导入数据里名字不同、
 * 同一路流的房间会在广场重复展示）。
 *
 * 这里只处理输出：同一个归一化地址（忽略 query 签名/大小写/末尾斜杠）只保留一个房间，
 * 优先人气高、其次有标签的（scoreOf 由调用方按 viewerCount + tags 计算），
 * 保持原数组顺序（列表按创建时间、广场按人气池顺序）。空地址不参与去重。
 */
export function dedupeByPlaybackAddress<T>(
  items: T[],
  addressOf: (item: T) => string | null | undefined,
  scoreOf: (item: T) => number = () => 0,
): T[] {
  const bestAt = new Map<string, number>();
  const dropped = new Set<number>();
  items.forEach((item, index) => {
    const key = normalizePlaybackUrl(addressOf(item) ?? "");
    if (!key) return;
    const prev = bestAt.get(key);
    if (prev === undefined) {
      bestAt.set(key, index);
      return;
    }
    if (scoreOf(item) > scoreOf(items[prev]!)) {
      dropped.add(prev);
      bestAt.set(key, index);
    } else {
      dropped.add(index);
    }
  });
  return dropped.size === 0 ? items : items.filter((_, i) => !dropped.has(i));
}

@Injectable()
export class RoomsService {
  constructor(
    private readonly stream: StreamService,
    private readonly mix: MixService,
    private readonly vip: VipService,
    private readonly plazaPool: PlazaPoolService,
  ) {}

  async create(
    userId: string,
    input: {
      title: string;
      customRoomId?: string;
      announcement?: string;
      isPublic?: boolean;
      password?: string;
      category?: string;
      tags?: string[];
    },
  ) {
    const title = (input.title ?? "").trim();
    if (!title) throw new BizException(ErrorCode.INVALID_AMOUNT, "请输入房间标题");

    // 一账号一房间（normal 房口径）：已有普通直播间则拒绝（超管豁免）
    const superAdmin = await this.isSuperAdmin(userId);
    if (!superAdmin) {
      const owned = await countNormalRoomsByOwner(userId);
      if (owned >= 1) {
        throw new BizException(ErrorCode.FORBIDDEN, "每个账号仅能创建一个直播间", 403);
      }
    }

    let roomId = input.customRoomId ? slugify(input.customRoomId) : genId("room_");
    if (!roomId) roomId = genId("room_");
    if (await getRoom(roomId)) roomId = `${roomId}_${randomBytes(3).toString("hex")}`;

    const provider = await this.stream.getProvider();
    const streamInfo = await provider.createStream({ title, roomId });
    const now = Date.now();
    const room: Room = {
      id: roomId,
      title,
      announcement: input.announcement ?? "",
      ownerId: userId,
      isPublic: input.isPublic !== false,
      category: input.category ?? undefined,
      tags: input.tags ?? [],
      status: "idle",
      streamId: streamInfo.streamId,
      streamKey: streamInfo.streamKey,
      playbackId: streamInfo.playbackId,
      playbackUrl: streamInfo.playbackUrl ?? "",
      provider: provider.name,
      banned: false,
      createdAt: now,
    };
    if (input.password) room.passwordHash = hashPassword(input.password);

    await createRoom({
      id: room.id,
      title: room.title,
      announcement: room.announcement,
      ownerId: room.ownerId,
      isPublic: room.isPublic,
      passwordHash: room.passwordHash,
      category: room.category,
      tags: room.tags,
      status: "idle",
      streamId: room.streamId,
      streamKey: room.streamKey,
      playbackId: room.playbackId,
      playbackUrl: room.playbackUrl,
      provider: room.provider,
      createdAt: now,
    });
    await bindStreamKey(streamInfo.streamKey, roomId);
    invalidateCache("rooms:list:");

    const { passwordHash: _ph, ...rest } = room;
    void _ph;
    return rest;
  }

  async get(roomId: string, viewer: { userId?: string; guestId?: string }, password?: string) {
    const room = await getRoom(roomId);
    if (!room) throw new BizException(ErrorCode.NOT_FOUND, "房间不存在", 404);

    const isOwner = viewer.userId === room.ownerId;

    // 管理员判定 / 在线人数 / 推流状态相互独立，并发执行（远程 Redis 下省 2 轮往返）
    const [isAdmin, counts, status] = await Promise.all([
      viewer.userId && !isOwner ? this.isAdmin(viewer.userId) : Promise.resolve(false),
      // 3s 内存缓存：多人同时进房只拉一次在线名单
      cached(`viewers:${roomId}`, 3000, () => countViewers(roomId)),
      (async () => {
        // 实时同步推流状态（按房间创建时的 Provider 轮询，带缓存降级）
        if (!room.streamId) return room.status;
        try {
          const s = (await this.stream.getStream(room.streamId, room.provider)).status;
          if (s !== room.status) await setRoomStatus(roomId, s);
          return s;
        } catch {
          return room.status;
        }
      })(),
    ]);

    // admin 可巡查任意房间：封禁房仅对 admin 放行（普通观众仍拒）
    if (room.banned && !isAdmin) {
      throw new BizException(ErrorCode.ROOM_BANNED, "房间已被封禁", 403);
    }

    if (room.passwordHash && !isOwner && !isAdmin) {
      if (!password) {
        throw new BizException(ErrorCode.ROOM_PASSWORD_REQUIRED, "需要密码");
      }
      if (hashPassword(password) !== room.passwordHash) {
        throw new BizException(ErrorCode.ROOM_PASSWORD_WRONG, "密码错误");
      }
    }
    // 被房主 / 房管踢出（时限内）、拉黑的不能进
    if (!isOwner) {
      await assertRoomEntry(roomId, { userId: viewer.userId, guestId: viewer.guestId });
    }
    // 能不能管这个房间（禁言 / 踢出 / 拉黑）：房主、房管、有内容治理权限的管理员、持有「房管」权限点的账号
    const canModerate =
      isOwner ||
      (viewer.userId
        ? (await roomAuthority(roomId, room.ownerId, viewer.userId, room.roomType)) !== null
        : false);

    // 播放会话：能走到这里说明已通过封禁 / 密码检查，签发看这个房间所有流（主画面、混流、麦位）的凭据。
    // - 房主：免票
    // - 登录观众：滑动续期（靠观看心跳），计费 / 试看由心跳裁决
    // - 游客：没有钱包也没有会员——付费房不给凭据；免费房按签名身份记试看（watch_trials），
    //   用完了不给凭据。此前游客是「每次进房送一段固定试看」，刷新 / 重进即可无限白看。
    let playSid: string | undefined;
    let deny: "trial_expired" | "insufficient_balance" | undefined;
    if (isOwner) {
      playSid = await issueRoomPlaySession({ subject: `u:${viewer.userId}`, roomId, ttlMs: PLAY_SESSION_TTL_MS });
    } else if (viewer.userId) {
      playSid = await issueRoomPlaySession({ subject: `u:${viewer.userId}`, roomId, ttlMs: PLAY_SESSION_TTL_MS });
    } else if (viewer.guestId) {
      const g = await this.vip.guestEntry(`g:${viewer.guestId}`, roomId);
      playSid = g.playSid;
      deny = g.reason;
    } else {
      // 没有游客身份（签发被限频 / 禁了 Cookie）：无法记试看，也就不能给凭据
      deny = "trial_expired";
    }

    // 主播是否正在私密通话中（公开状态，只有剩余时间，不含通话 ID 与发起人）：
    // 进房的人一开始就知道要等多久；之后的变化由 pv.busy 房间事件推送
    const hostBusy = busyView(roomId, await findActiveCallOfRoom(roomId).catch(() => undefined));

    // 是否下发 WebRTC(WHEP) 播放地址：后台「功能开关」可运行时切换（默认 .env 的 WEBRTC_PLAYBACK_ENABLED）。
    // 大流量房间（在线人数达到 WEBRTC_MAX_VIEWERS）只下发 HLS，让 CDN 承担观众流量；
    // 小房间保留 WHEP 低延迟补充。0 表示不限制。
    const webrtcGloballyEnabled = await isWebrtcPlaybackEnabled();
    const viewerNow = Number((counts as { viewerCount?: number }).viewerCount ?? 0);
    const webrtcEnabled =
      webrtcGloballyEnabled &&
      (config.webrtcMaxViewers <= 0 || viewerNow < config.webrtcMaxViewers);

    const result: Record<string, unknown> = {
      ...room,
      status,
      ...counts,
      playSid,
      // 游客被拒的原因：前端据此直接弹付费墙（登录 / 开通会员），而不是让播放器对着 403 黑屏
      ...(deny ? { watchDenied: deny } : {}),
      ...(hostBusy ? { hostBusy } : {}),
      ...(canModerate ? { canModerate: true } : {}),
      // redirect 房（外部拉流源）：ffmpeg 转码 RTMP 入流的 WHEP 会话不稳定且冷路径必 404，
      // 前端先试 WHEP 失败再回落 HLS 白等 1.5s+ → 直接不给 whepUrl，前端走纯 HLS 起播更快。
      ...(room.roomType === "redirect"
        ? {}
        : { whepUrl: buildWhepUrl(room.playbackId ?? room.streamKey, webrtcEnabled) }),
    };
    // 导入频道（源是第三方直链）：观众看服务器转推出来的流（restream = true 让控制器顺手确保转推在跑），
    // 源站地址不再下发给观众
    if (isRestreamRoom(room)) {
      result.playbackUrl = restreamPath(roomId);
      result.restream = true;
    }
    // 活跃混流：观众播放地址无缝切到 mix_<roomId>（MicTile 仍用原始 per-seat 流不受影响）
    if (status === "active" && this.mix.hasActiveMix(roomId)) {
      result.playbackUrl = mixPlaybackUrl(roomId);
      result.whepUrl = buildWhepUrl(mixStreamKey(roomId), webrtcEnabled);
      result.mixActive = true;
    }
    if (isOwner || isAdmin) {
      // 推流信息只给房主 / 管理员。推流地址带推流令牌：streamKey 对观众不是秘密（就在播放地址里），
      // 没有「知道路径就能推流」这回事——顶替主播的流需要令牌。
      const publishToken = roomPublishToken(roomId);
      const whip = buildWhipUrl(room.playbackId ?? room.streamKey);
      result.whipUrl = whip ? withPublishToken(whip, publishToken) : undefined;
      result.publishToken = publishToken;
      // OBS / FFmpeg 等 RTMP 推流：rtmp://<服务器>:1935/<这一串>
      result.rtmpStreamKey = room.streamKey ? `${room.streamKey}?tok=${publishToken}` : undefined;
    } else {
      delete result.streamKey;
      delete result.whipUrl;
      delete result.streamId;
    }
    delete result.passwordHash;
    return result;
  }

  async list(opts: {
    userId?: string;
    mine?: boolean;
    publicOnly?: boolean;
    category?: string;
    q?: string;
  }) {
    // 分区容错：不在预定义列表中的 category 不参与过滤（防脏参数拖垮缓存命中）
    const { DEFAULT_CATEGORIES } = await import("../common/config-store");
    const category =
      opts.category && DEFAULT_CATEGORIES.includes(opts.category) ? opts.category : undefined;
    // 搜索请求跳过缓存：关键词组合多、命中率低，缓存只会浪费内存
    if (!opts.mine && !opts.q) {
      return cached(`rooms:list:${category ?? ""}`, 3000, () =>
        this.buildList({ ...opts, category }),
      );
    }
    return this.buildList({ ...opts, category });
  }

  private async buildList(opts: {
    userId?: string;
    mine?: boolean;
    publicOnly?: boolean;
    category?: string;
    q?: string;
  }) {
    // mine 必须有登录身份；未登录返回空，不回退到公开列表
    if (opts.mine && !opts.userId) return [];

    const keyword = (opts.q ?? "").trim();
    const rows = await listRooms({
      ownerId: opts.mine ? opts.userId : undefined,
      category: opts.category || undefined,
      q: keyword || undefined,
      publicOnly: !opts.mine,
    });

    return this.enrich(rows, opts.mine ? "mine" : "list");
  }

  /**
   * 房间行 → 列表卡片：推流状态并发刷新（各带 5s 内存缓存）+ 在线人数一次 pipeline 批量取，
   * 活跃混流播放地址切换。mode="mine" 时不做「公开或 active」可见性过滤（本人视角全量）。
   */
  private async enrich(
    rows: RoomListRow[],
    mode: "list" | "mine" = "list",
  ) {
    const rooms = rows
      .filter((rm) => !rm.banned && (mode === "mine" || rm.isPublic || rm.status === "active"))
      // 死链健康检查：redirect 房连续 2 次探测不可达（checkFailed）对外不返回——不能看的不展示
      // （mine=房主自己的管理列表不过滤）
      .filter((rm) => mode === "mine" || !(rm.roomType === "redirect" && rm.checkFailed))
      .map((rm) => ({ ...rm, _roomId: rm.id as string }));

    // 推流状态并发刷新（各自带 5s 内存缓存）+ 在线人数一次 pipeline 批量取 + 导入频道的标签名（卡片上显示）
    const importedIds = rooms.filter((rm) => isRestreamRoom(rm)).map((rm) => rm._roomId);
    const [countsMap, tagNames] = await Promise.all([
      countViewersBatch(rooms.map((rm) => rm._roomId)),
      listContentTagNamesBatch("tvbox_channel", importedIds).catch(() => new Map<string, string[]>()),
      Promise.all(
        rooms
          .filter((rm) => rm.streamId && rm.status === "active")
          .map(async (rm) => {
            try {
              rm.status = (await this.stream.getStream(rm.streamId!, rm.provider!)).status;
              if (rm.status !== "active") {
                await setRoomStatus(rm._roomId, rm.status as "idle" | "active");
              }
            } catch {
              /* keep */
            }
          }),
      ),
    ]);

    // 防御性去重：历史上按不同名字导入的同一路流（源地址归一化后相同）只展示一个房间。
    // 注意用的是 rm.playbackUrl（导入频道的源地址）而不是对外的 restreamPath——
    // restreamPath 按房间 id 生成、天然唯一，用它看不到重复。「我的」列表是房主自管口径，不去重。
    const visibleRooms =
      mode === "mine"
        ? rooms
        : dedupeByPlaybackAddress(
            rooms,
            (rm) => rm.playbackUrl,
            (rm) => {
              const viewers = countsMap.get(rm._roomId)?.viewerCount ?? 0;
              const tagged = tagNames.get(rm._roomId)?.length ? 1 : 0;
              return viewers * 10 + tagged * 5 + (rm.status === "active" ? 1 : 0);
            },
          );

    // 是否下发 WebRTC(WHEP) 播放地址：后台「功能开关」可运行时切换（默认 .env 的 WEBRTC_PLAYBACK_ENABLED）。
    const webrtcEnabled = await isWebrtcPlaybackEnabled();

    return visibleRooms.map((rm) => {
      const { _roomId, ...rest } = rm;
      // 活跃混流：列表播放地址也切到 mix_<roomId>（观众点击即看合成流）
      const mixOn = rm.status === "active" && this.mix.hasActiveMix(_roomId);
      // 安全白名单（审计 C1 修复）：列表/广场接口绝不外泄推流凭证 ——
      // streamKey/streamId/playbackId/whipUrl 一旦泄漏，任何人可对任意房间伪装推流。
      // 观众播放只需 whepUrl/playbackUrl/viewerCount 等展示字段。
      return {
        id: rest.id,
        title: rest.title,
        ownerId: rest.ownerId,
        isPublic: rest.isPublic,
        category: rest.category,
        status: rest.status,
        announcement: rest.announcement,
        // 导入频道给服务器转推出来的播放地址，不暴露源站地址
        playbackUrl: isRestreamRoom(rest) ? restreamPath(_roomId) : rest.playbackUrl,
        // banned / checkFailed 不下发：到这一步的被封房、死链房都已经过滤掉了，这两个字段恒为否
        roomType: rest.roomType,
        createdAt: rest.createdAt,
        isPaid: rest.isPaid,
        pricePerMinCoins: rest.pricePerMinCoins,
        // 导入频道的标签名（没打标签的不带这个字段）
        ...(tagNames.get(_roomId)?.length ? { tags: tagNames.get(_roomId) } : {}),
        whepUrl: (() => {
          const viewers = Number(countsMap.get(_roomId)?.viewerCount ?? 0);
          const allowed =
            webrtcEnabled &&
            (config.webrtcMaxViewers <= 0 || viewers < config.webrtcMaxViewers);
          return mixOn
            ? buildWhepUrl(mixStreamKey(_roomId), allowed)
            : buildWhepUrl(rm.playbackId as string, allowed);
        })(),
        ...(mixOn ? { playbackUrl: mixPlaybackUrl(_roomId), mixActive: true } : {}),
        ...(countsMap.get(_roomId) ?? { viewerCount: 0, registeredCount: 0, guestCount: 0 }),
      };
    });
  }

  /**
   * 直播广场（用户拍板：没有「全部」，只有一行细分标签）。
   * 返回 = 申请了直播权限、自己开播的房间（在播，按人气）在前 + 当前标签下「广场池」里的导入直播间。
   * 广场池由 PlazaPoolService 维护：在播且没被判死链的导入直播间按人气取前 50 个，哪一个不能播了
   * 下一轮就换别的上来。返回里的 tags 是标签行（只列广场池里有房间的标签，房间多的在前），
   * tag 是这次实际选中的标签 id。
   *
   * 不传 tag 时由服务端选第一个标签；传了就按传的来（这个标签当前没有房间时导入的为空，不回退到别的标签）。
   *
   * 兼容旧版客户端还会传的 tab（新版不再传）：
   *   entertainment 只看自己开播的；hot 自己开播的按人气取前 50；wonderful 只看导入的；all / 缺省同新口径。
   * page / pageSize 不再起作用：一次返回全部，导入的最多 50 个。
   */
  async plaza(opts: { tab?: string; tag?: string; page?: number; pageSize?: number } = {}) {
    await this.plazaPool.refreshIfNeeded();
    const pool = this.plazaPool.snapshot();
    const tab = opts.tab ?? "";
    const tagParam = (opts.tag ?? "").trim();
    const selected = tagParam ? tagParam : (pool.tags[0]?.id ?? "");
    const importedIds = selected ? (pool.byTag.get(selected) ?? []) : [];
    const wantNormal = tab === "" || tab === "all" || tab === "entertainment" || tab === "hot";
    const wantImported = tab === "" || tab === "all" || tab === "wonderful";

    const [normalRows, importedRows] = await Promise.all([
      wantNormal
        ? listRooms({ publicOnly: true, roomType: "normal", status: "active", limit: 500 })
        : Promise.resolve<RoomListRow[]>([]),
      wantImported && importedIds.length > 0
        ? listRooms({
            publicOnly: true,
            roomType: "redirect",
            status: "active",
            excludeCheckFailed: true,
            ids: importedIds,
            limit: 500,
          })
        : Promise.resolve<RoomListRow[]>([]),
    ]);
    const [normal, imported] = await Promise.all([
      this.enrich(normalRows, "list"),
      this.enrich(importedRows, "list"),
    ]);
    // 自己开播的：按人气
    const userLive = normal
      .filter((r) => r.roomType !== "redirect" && r.status === "active")
      .sort((a, b) => Number(b.viewerCount ?? 0) - Number(a.viewerCount ?? 0));
    // 导入的：按广场池里排好的顺序（人气 → 最近恢复 → 创建时间）；查询结果是按创建时间倒序的，这里重排
    const order = new Map(importedIds.map((id, i) => [id, i] as const));
    const importedLive = imported
      .filter((r) => r.status === "active" && order.has(r.id))
      .sort((a, b) => (order.get(a.id) ?? 0) - (order.get(b.id) ?? 0));

    const rooms = tab === "hot" ? userLive.slice(0, 50) : [...userLive, ...importedLive];
    return { rooms, hasMore: false, tags: pool.tags, tag: selected };
  }

  async update(
    roomId: string,
    userId: string,
    input: { title?: string; isPublic?: boolean },
  ) {
    const room = await this.requireOwnership(roomId, userId);
    if (input.title !== undefined) {
      await setRoomField(roomId, "title", input.title);
    }
    if (input.isPublic !== undefined) {
      const pub = input.isPublic;
      await setRoomField(roomId, "isPublic", pub ? "true" : "false");
    }
    invalidateCache("rooms:list:");
    return { ok: true, ...room };
  }

  async updateTags(roomId: string, userId: string, input: { category?: string; tags?: string[] }) {
    const room = await this.requireOwnership(roomId, userId);
    if (input.category !== undefined) {
      await setRoomField(roomId, "category", input.category);
    }
    if (input.tags !== undefined) {
      await setRoomField(roomId, "tags", JSON.stringify(input.tags));
    }
    invalidateCache("rooms:list:");
    return { ok: true };
  }

  async updateAnnouncement(roomId: string, userId: string, announcement: string) {
    await this.requireOwnership(roomId, userId);
    await setRoomField(roomId, "announcement", announcement ?? "");
    return { ok: true };
  }

  /**
   * 重置推流：把房间迁移到当前全局配置的直播流服务。
   * 重新生成推流密钥与播放地址（OBS 需更新配置），直播中不可操作。
   */
  async resetStream(roomId: string, userId: string) {
    const room = await this.requireOwnership(roomId, userId);
    if (room.status === "active") {
      throw new BizException(ErrorCode.INVALID_AMOUNT, "直播进行中，请先停止推流再重置");
    }

    const provider = await this.stream.getProvider();
    const info = await provider.createStream({ title: room.title, roomId });

    // 新流建好后再清旧流与旧密钥映射（失败不阻断迁移）
    if (room.streamKey) {
      try {
        await this.stream.deleteStream(room.streamId ?? room.streamKey, room.provider);
      } catch {
        /* ignore */
      }
    }

    await updateRoomStream(roomId, {
      streamId: info.streamId,
      streamKey: info.streamKey,
      playbackId: info.playbackId,
      playbackUrl: info.playbackUrl ?? "",
      provider: provider.name,
      status: "idle",
    });
    await bindStreamKey(info.streamKey, roomId);

    return {
      ok: true,
      provider: provider.name,
      streamKey: info.streamKey,
      playbackUrl: info.playbackUrl ?? "",
    };
  }

  async remove(roomId: string, userId: string) {
    const room = await this.requireOwnership(roomId, userId);
    if (room.streamKey) await this.stream.deleteStream(room.streamId ?? room.streamKey, room.provider);
    await deleteRoom(roomId);
    invalidateCache("rooms:list:");
    return { ok: true };
  }

  async heartbeat(
    roomId: string,
    identity: { userId?: string; guestId?: string },
  ) {
    // 被踢出 / 拉黑的人：心跳不认，顺手从在线名单里摘掉（刚被踢时已经摘过一次，这里防他自己又加回来）
    if (await roomEntryDenial(roomId, identity).catch(() => false)) {
      await removeViewer(roomId, identity).catch(() => undefined);
      throw new BizException(ErrorCode.FORBIDDEN, "你已被请出这个直播间", 403);
    }
    return heartbeatViewer(roomId, identity);
  }

  /** 手动设置房间状态：仅房主/管理员可调用（否则任何人可把别人房间置为开播/下播） */
  async setStatus(roomId: string, status: "idle" | "connected" | "active", userId: string) {
    await this.requireOwnership(roomId, userId);
    await setRoomStatus(roomId, status);
    return { ok: true };
  }

  private async requireOwnership(roomId: string, userId: string): Promise<Room> {
    const room = await getRoom(roomId);
    if (!room) throw new BizException(ErrorCode.NOT_FOUND, "房间不存在");
    const isAdmin = await this.isAdmin(userId);
    if (room.ownerId !== userId && !isAdmin) {
      throw new BizException(ErrorCode.FORBIDDEN, "无权限", 403);
    }
    return room;
  }

  private async isAdmin(userId: string): Promise<boolean> {
    const { resolveAdmin } = await import("../common/admin");
    const a = await resolveAdmin(userId);
    return a.isSuperAdmin || a.permissions.includes("rooms.*") || a.permissions.includes("*");
  }

  /** 超管判定（走 resolveAdmin，不硬编码用户名） */
  private async isSuperAdmin(userId: string): Promise<boolean> {
    const { resolveAdmin } = await import("../common/admin");
    const a = await resolveAdmin(userId).catch(() => null);
    return Boolean(a?.isSuperAdmin);
  }

  private sanitize(room: Record<string, string>) {
    const { passwordHash: _p, ...rest } = room;
    void _p;
    return rest;
  }

  /** 在线观众名单（注册用户，最多 30 人）+ 游客数 */
  async onlineViewers(roomId: string) {
    const { getUsersByIds } = await import("../common/user-store");
    const { userIds: ids, guestCount } = await getViewerIds(roomId);
    // 一次批量取用户，保持 zset 顺序
    const map = await getUsersByIds(ids);
    const users = ids.flatMap((id) => {
      const u = map.get(id);
      return u ? [{ id: u.id, name: u.name ?? u.username, avatarUrl: u.avatarUrl }] : [];
    });
    return { users, guestCount };
  }

  /** 关注主播 */
  async follow(userId: string, targetUserId: string) {
    if (userId === targetUserId) {
      throw new BizException(ErrorCode.INVALID_AMOUNT, "不能关注自己");
    }
    const { getUserById } = await import("../common/user-store");
    const target = await getUserById(targetUserId);
    if (!target) throw new BizException(ErrorCode.NOT_FOUND, "用户不存在", 404);
    await addFollow(userId, targetUserId);
    return this.followStatus(userId, targetUserId);
  }

  /** 取消关注 */
  async unfollow(userId: string, targetUserId: string) {
    await removeFollow(userId, targetUserId);
    return this.followStatus(userId, targetUserId);
  }

  /** 关注状态：粉丝数 + 我是否已关注 */
  async followStatus(userId: string | undefined, targetUserId: string) {
    return followStatusSql(userId, targetUserId);
  }

  /** 公开用户主页：基本资料 + 关注数据 + 公开直播间列表 */
  async publicProfile(viewerId: string | undefined, targetUserId: string) {
    const { getUserById } = await import("../common/user-store");
    const u = await getUserById(targetUserId);
    if (!u || u.banned === "true") {
      throw new BizException(ErrorCode.NOT_FOUND, "用户不存在", 404);
    }
    const [{ followers, following }, followingCount, mine] = await Promise.all([
      this.followStatus(viewerId, targetUserId),
      countFollowing(targetUserId),
      listRooms({ ownerId: targetUserId, includeBanned: false }),
    ]);

    const visible = mine.filter((rm) => rm.isPublic);
    const countsMap = await countViewersBatch(visible.map((rm) => rm.id));
    const rooms: Array<Record<string, unknown>> = visible.map((room) => ({
      id: room.id,
      title: room.title,
      announcement: room.announcement,
      category: room.category,
      tags: [],
      status: room.status,
      playbackUrl: room.playbackUrl,
      createdAt: room.createdAt,
      ...(countsMap.get(room.id) ?? { viewerCount: 0, registeredCount: 0, guestCount: 0 }),
    }));
    // 开播的排前面
    rooms.sort((a, b) => Number(b.status === "active") - Number(a.status === "active"));

    return {
      user: {
        id: u.id,
        name: u.name ?? u.username,
        username: u.username,
        avatarUrl: u.avatarUrl,
        createdAt: Number(u.createdAt ?? 0),
      },
      followers,
      following,
      followingCount,
      rooms,
    };
  }

  /** 我关注的主播列表（含直播间与开播状态） */
  async followingList(userId: string) {
    const ids = await listFollowingIds(userId);
    if (ids.length === 0) return [];
    const { getUsersByIds } = await import("../common/user-store");

    const users = await getUsersByIds(ids);
    // 每个主播取最近创建的一个房间，判断是否在播
    const firstRooms = await Promise.all(
      ids.map(async (id) => {
        const list = await listRooms({ ownerId: id, limit: 1 });
        return list[0];
      }),
    );

    const result = ids.flatMap((id, i) => {
      const u = users.get(id);
      if (!u) return [];
      const room = firstRooms[i];
      return [
        {
          userId: id,
          name: u.name ?? u.username,
          avatarUrl: u.avatarUrl,
          roomId: room?.id,
          live: room?.status === "active",
        },
      ];
    });
    // 开播的排前面
    return result.sort((a, b) => Number(b.live) - Number(a.live));
  }
}
