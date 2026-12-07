import { Injectable, OnApplicationBootstrap } from "@nestjs/common";
import { Keys } from "@starlive/shared";
import { redis } from "../common/redis";

/**
 * 默认礼物定义（代码持有）：启动播种 Redis。
 * name/price 每次启动覆盖写入（价格调整随代码生效）；
 * icon 用 hsetnx 仅缺省时写「🎁」（后台上传图标后不被重启抹掉）。
 * emoji 展示映射在 Web lib/gift-emoji.ts 与 mobile/src/lib/gift-emoji.ts。
 */
const DEFAULT_GIFTS = [
  { id: "g_heart", name: "小心心", price: 1 },
  { id: "g_bomb", name: "炸弹", price: 1 },
  { id: "g_kiss", name: "飞吻", price: 3 },
  { id: "g_beer", name: "啤酒", price: 3 },
  { id: "g_rose", name: "玫瑰花", price: 5 },
  { id: "g_car", name: "跑车", price: 88 },
  { id: "g_fireworks", name: "烟花", price: 88 },
  { id: "g_loveyou", name: "喜欢你", price: 88 },
  { id: "g_plane", name: "飞机", price: 188 },
  { id: "g_carteam", name: "跑车队", price: 388 },
  { id: "g_carnival", name: "嘉年华", price: 888 },
  { id: "g_arrow", name: "穿云箭", price: 888 },
];

/** 旧礼物 id（并表前遗留）：从货架下线 */
const LEGACY_IDS = ["heart", "rose", "car", "rocket", "crown"];

@Injectable()
export class SeedService implements OnApplicationBootstrap {
  async onApplicationBootstrap(): Promise<void> {
    try {
      await this.seed();
    } catch (err) {
      // Redis 暂不可用时不阻断启动
      // eslint-disable-next-line no-console
      console.warn("[seed] skipped:", (err as Error)?.message);
    }
  }

  private async seed(): Promise<void> {
    const r = redis();

    // 播种默认礼物：name/price 覆盖式（代码调整生效）；
    // icon 不播种——前端按 giftId 映射专属 emoji（礼物图标与名字对应），
    // 清理历史误写的 🎁 兜底 icon（会遮蔽映射表导致所有礼物都显示 🎁）
    for (const g of DEFAULT_GIFTS) {
      await r.hset(Keys.giftDef(g.id), { id: g.id, name: g.name, price: String(g.price) });
      const icon = await r.hget(Keys.giftDef(g.id), "icon");
      if (icon === "🎁") await r.hdel(Keys.giftDef(g.id), "icon");
      await r.zadd(Keys.giftsActive, g.price, g.id);
    }
    // 旧 id 下架（定义保留在 Redis 不删，避免历史打赏记录渲染缺名）
    for (const id of LEGACY_IDS) {
      await r.zrem(Keys.giftsActive, id);
    }

    // 播种系统开关默认值（不覆盖已有值）
    const features = await r.hgetall(Keys.systemFeatures);
    const defaults: Record<string, string> = {
      maintenanceEnabled: "false",
      inviteCodeEnabled: "true",
      recordingEnabled: "false",
      transcodingEnabled: "false",
      lotteryEnabled: "true",
      publicListEnabled: "true",
      vodEnabled: "false",
    };
    for (const [k, v] of Object.entries(defaults)) {
      if (!(k in features)) await r.hset(Keys.systemFeatures, k, v);
    }
  }
}
