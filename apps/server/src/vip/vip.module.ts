import { Module } from "@nestjs/common";
import { SystemModule } from "../system/system.module";
import { PaidRoomController, VipController, WatchController } from "./vip.controller";
import { VipService } from "./vip.service";

@Module({
  imports: [SystemModule],
  controllers: [VipController, WatchController, PaidRoomController],
  providers: [VipService],
  exports: [VipService],
})
export class VipModule {}
