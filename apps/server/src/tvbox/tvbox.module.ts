import { Module } from "@nestjs/common";
import { MixModule } from "../mix/mix.module";
import { TvboxController } from "./tvbox.controller";
import { TvboxService } from "./tvbox.service";
import { JsonImportService } from "./json-import.service";

@Module({
  imports: [MixModule],
  controllers: [TvboxController],
  providers: [TvboxService, JsonImportService],
  exports: [TvboxService],
})
export class TvboxModule {}
