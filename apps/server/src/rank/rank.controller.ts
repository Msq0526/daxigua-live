import { Controller, Get, Query, UseGuards } from "@nestjs/common";
import { OptionalAuthGuard } from "../common/guards";
import { RankService } from "./rank.service";

@Controller("rank")
@UseGuards(OptionalAuthGuard)
export class RankController {
  constructor(private readonly rank: RankService) {}

  /** 房间榜：在线人数（实时）或礼物消费（按天/周/全量） */
  @Get("rooms")
  rooms(
    @Query("metric") metric?: string,
    @Query("period") period?: string,
  ) {
    return this.rank.roomRank(metric, period);
  }

  /** 用户榜：消费榜 / 收礼榜 */
  @Get("users")
  users(
    @Query("metric") metric?: string,
    @Query("period") period?: string,
  ) {
    return this.rank.userRank(metric, period);
  }

  /** VIP 榜：活跃会员按到期时间倒序 */
  @Get("vip")
  vip() {
    return this.rank.vipRank();
  }
}
