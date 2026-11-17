import { Module } from "@nestjs/common";
import { SystemModule } from "../system/system.module";
import { VipModule } from "../vip/vip.module";
import { AdminVodController, VodController } from "./vod.controller";

@Module({
  imports: [VipModule, SystemModule],
  controllers: [AdminVodController, VodController],
})
export class VodModule {}
