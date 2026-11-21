/**
 * 自动归类标签（导入链路用）：按「域名指纹 > 清单自带分组 > 名称关键词」给频道/点播打标签。
 *
 * 背景：用户上传的源文件里混着 IPTV 电视频道、点播影片、福利视频等，
 * 全堆在直播广场无法筛选。标签系统（tags/content_tags + 前端筛选 UI）已有，
 * 这里补的是「自动判定该归哪个标签」：
 * - 福利视频域名指纹优先（聚合站成人源的 CDN 域名特征，命名再像电视也是福利）
 * - 清单自带分组（TVBox txt「分类,#genre#」/ m3u group-title）最可信，映射到标准中文标签，
 *   未映射到的分组原文直接作标签（站方分类即所见即所得）
 * - 都没有再看名称关键词（CCTV/卫视/体育/电影…）
 * - 全未命中 → 「其他」
 */

/** 已知成人/聚合源 CDN 域名指纹 → 福利视频（优先级最高） */
const ADULT_DOMAIN_RE =
  /redtraffic|adultiptv|suancaihu|jinkangyl|zztcaigou|korey0sh1|htadim|xn--[a-z0-9-]+\.com|vip\.xn--|ph\d+\.vod/i;

/** 清单自带分组 → 标准中文标签（不区分大小写，命中即用） */
const GENRE_MAP: [RegExp, string][] = [
  [/cctv|央视|中央/i, "电视频道"],
  [/news|新闻/i, "新闻"],
  [/sport|体育|espn|nba|cba|足球|篮球|赛事/i, "体育"],
  [/movie|film|电影|影院/i, "电影"],
  [/music|音乐|mtv/i, "音乐"],
  [/kids|少儿|卡通|儿童|动画|anime/i, "少儿动漫"],
  [/documentary|纪录/i, "纪录片"],
  [/entertainment|娱乐|综艺/i, "综艺"],
  [/series|drama|电视剧|剧场/i, "电视剧"],
  [/卫视|tv$/i, "电视频道"],
];

/** 名称关键词兜底（清单无分组时用） */
const NAME_RULES: [RegExp, string][] = [
  [/cctv|cetv|cgtn|btv|tv\b|卫视|电视台|新闻|电视/i, "电视频道"],
  [/体育|sport|espn|nba|cba|足球|篮球|赛事/i, "体育"],
  [/电影|movie|film|影院/i, "电影"],
  [/少儿|卡通|动漫|kids|动画/i, "少儿动漫"],
  [/音乐|music/i, "音乐"],
  [/福利|成人|性感|热舞/i, "福利视频"],
];

/** 判定一条内容应归属的标签名（调用方负责 ensure 标签并绑定） */
export function classifyChannel(name: string, url: string, genre: string): string {
  const n = name || "";
  const u = url || "";

  // 1) 域名指纹：福利源优先（名单域名 + 域名含 punycode 前缀的混合特征）
  if (ADULT_DOMAIN_RE.test(u)) return "福利视频";

  // 2) 清单自带分组 → 标准标签；未映射的分组原文直接用（站方分类即所见即所得）
  const g = (genre || "").trim();
  if (g) {
    for (const [re, tag] of GENRE_MAP) {
      if (re.test(g)) return tag;
    }
    return g.slice(0, 30);
  }

  // 3) 名称关键词
  for (const [re, tag] of NAME_RULES) {
    if (re.test(n)) return tag;
  }

  return "其他";
}
