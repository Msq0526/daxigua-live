import { Module } from "@nestjs/common";
import { ExternalController } from "./external.controller";
import { ExternalService } from "./external.service";
import { ExternalTxtImportService } from "./external-txt-import.service";

@Module({
  controllers: [ExternalController],
  providers: [ExternalService, ExternalTxtImportService],
  exports: [ExternalService],
})
export class ExternalModule {}
