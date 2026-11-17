import { Module } from "@nestjs/common";
import { MixModule } from "../mix/mix.module";
import { TvboxController } from "./tvbox.controller";
import { TvboxService } from "./tvbox.service";

@Module({
  imports: [MixModule],
  controllers: [TvboxController],
  providers: [TvboxService],
  exports: [TvboxService],
})
export class TvboxModule {}
