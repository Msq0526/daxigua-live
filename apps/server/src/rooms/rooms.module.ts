import { Module } from "@nestjs/common";
import { MixModule } from "../mix/mix.module";
import { StreamModule } from "../stream/stream.module";
import { RoomsController } from "./rooms.controller";
import { RoomHealthController } from "./room-health.controller";
import { RoomHealthService } from "./room-health.service";
import { RoomReconciler } from "./room-reconciler.service";
import { RoomsService } from "./rooms.service";
import { VipModule } from "../vip/vip.module";
import { OnDemandPullService } from "./on-demand-pull.service";
import { ThumbnailService } from "./thumbnail.service";
import { UserController } from "./user.controller";

@Module({
  imports: [StreamModule, MixModule, VipModule],
  controllers: [RoomsController, UserController, RoomHealthController],
  providers: [RoomsService, ThumbnailService, OnDemandPullService, RoomReconciler, RoomHealthService],
  exports: [RoomsService, RoomHealthService],
})
export class RoomsModule {}
