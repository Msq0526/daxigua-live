import { Module } from "@nestjs/common";
import { SystemModule } from "../system/system.module";
import { MixController } from "./mix.controller";
import { MixService } from "./mix.service";

@Module({
  imports: [SystemModule],
  controllers: [MixController],
  providers: [MixService],
  exports: [MixService],
})
export class MixModule {}
