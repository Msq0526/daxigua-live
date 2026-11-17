import { Injectable } from "@nestjs/common";
import { signJwt, verifyJwt } from "../common/jwt";
import { q, q1 } from "../common/mysql";
import { config } from "../config/config";
import { MixService } from "../mix/mix.service";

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
@Injectable()
export class TvboxService {
  constructor(private readonly mix: MixService) {}

  /**
   * 频道列表 = 在播（active）+ 公开 + 无密码 + 已有推流 key 的房间；
   * 私密房/密码房不出现在电视端（避免绕过进房密码）；混流中的房间切 mix_<roomId>。
   */
  async listChannels(): Promise<TvboxChannel[]> {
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
      out.push({ name: r.title, url: hlsUrl(config.appBaseUrl, key) });
    }
    return out;
  }

  /** 会员判定：memberships 存在未过期记录（与 VipService.isVipActive 同一口径） */
  async isMember(userId: string): Promise<boolean> {
    const row = await q1<{ n: string | number }>(
      "SELECT COUNT(*) AS n FROM memberships WHERE user_id = ? AND expires_at > ? LIMIT 1",
      [userId, Date.now()],
    );
    return Number(row?.n ?? 0) > 0;
  }

  /** 校验 ?token=：合法 JWT（任意服务端签发登录态）+ 会员有效才放行 */
  async authorize(token: string | undefined): Promise<{ ok: boolean; userId?: string }> {
    if (!token) return { ok: false };
    const payload = await verifyJwt(token);
    if (!payload?.sub) return { ok: false };
    if (!(await this.isMember(payload.sub))) return { ok: false };
    return { ok: true, userId: payload.sub };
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
}
