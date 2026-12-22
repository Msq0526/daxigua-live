import { Module } from "@nestjs/common";
import { MomentsAdminController, MomentsController } from "./moments.controller";
import { MomentsService } from "./moments.service";

@Module({
  controllers: [MomentsController, MomentsAdminController],
  providers: [MomentsService],
  exports: [MomentsService],
})
export class MomentsModule {}
