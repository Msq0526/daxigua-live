import { Module } from "@nestjs/common";
import { QrController } from "./qr.controller";
import { QrService } from "./qr.service";
import { QrWatchService } from "./qr-watch.service";

@Module({
  controllers: [QrController],
  providers: [QrService, QrWatchService],
  exports: [QrService],
})
export class UploadModule {}
