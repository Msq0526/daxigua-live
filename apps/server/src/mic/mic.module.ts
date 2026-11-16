import { Module } from "@nestjs/common";
import { SystemModule } from "../system/system.module";
import { MicController } from "./mic.controller";
import { MicService } from "./mic.service";

@Module({
  imports: [SystemModule],
  controllers: [MicController],
  providers: [MicService],
  exports: [MicService],
})
export class MicModule {}
