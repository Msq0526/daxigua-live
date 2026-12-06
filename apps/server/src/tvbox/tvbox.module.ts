import { Module } from "@nestjs/common";
import { MixModule } from "../mix/mix.module";
import { TvboxController } from "./tvbox.controller";
import { TvboxService } from "./tvbox.service";
import { JsonImportService } from "./json-import.service";
import { TxtImportService } from "./txt-import.service";
import { SourceSyncService } from "./source-sync.service";

@Module({
  imports: [MixModule],
  controllers: [TvboxController],
  providers: [TvboxService, JsonImportService, TxtImportService, SourceSyncService],
  exports: [TvboxService],
})
export class TvboxModule {}
