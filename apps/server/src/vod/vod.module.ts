import { Module } from "@nestjs/common";
import { SystemModule } from "../system/system.module";
import { VipModule } from "../vip/vip.module";
import { VodUploadModule } from "../vod-upload/vod-upload.module";
import { AdminVodController, VodController } from "./vod.controller";

@Module({
  imports: [VipModule, SystemModule, VodUploadModule],
  controllers: [AdminVodController, VodController],
})
export class VodModule {}
