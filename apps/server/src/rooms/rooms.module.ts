import { Module } from "@nestjs/common";
import { MixModule } from "../mix/mix.module";
import { StreamModule } from "../stream/stream.module";
import { RoomsController } from "./rooms.controller";
import { RoomReconciler } from "./room-reconciler.service";
import { RoomsService } from "./rooms.service";
import { ThumbnailService } from "./thumbnail.service";
import { UserController } from "./user.controller";

@Module({
  imports: [StreamModule, MixModule],
  controllers: [RoomsController, UserController],
  providers: [RoomsService, ThumbnailService, RoomReconciler],
  exports: [RoomsService],
})
export class RoomsModule {}
