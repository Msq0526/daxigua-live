import { Module } from "@nestjs/common";
import { PrivateCallController } from "./private-call.controller";
import { PvAdminController } from "./pv-admin.controller";
import { PrivateCallService } from "./private-call.service";

@Module({
  controllers: [PrivateCallController, PvAdminController],
  providers: [PrivateCallService],
  exports: [PrivateCallService],
})
export class PrivateCallModule {}
