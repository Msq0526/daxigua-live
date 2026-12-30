import { Module } from "@nestjs/common";
import { SystemModule } from "../system/system.module";
import { PrivateCallController } from "./private-call.controller";
import { PvAdminController } from "./pv-admin.controller";
import { PvRecordingService } from "./pv-recording.service";
import { PrivateCallService } from "./private-call.service";

@Module({
  imports: [SystemModule],
  controllers: [PrivateCallController, PvAdminController],
  providers: [PrivateCallService, PvRecordingService],
  exports: [PrivateCallService],
})
export class PrivateCallModule {}
