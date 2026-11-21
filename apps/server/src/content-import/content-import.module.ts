import { Module } from "@nestjs/common";
import { MixModule } from "../mix/mix.module";
import { TvboxService } from "../tvbox/tvbox.service";
import { ContentImportController } from "./content-import.controller";
import { ContentImportService } from "./content-import.service";

/** 统一内容导入模块：复用 TvboxService（订阅管道）+ 独立导入服务 */
@Module({
  imports: [MixModule],
  controllers: [ContentImportController],
  providers: [ContentImportService, TvboxService],
})
export class ContentImportModule {}
