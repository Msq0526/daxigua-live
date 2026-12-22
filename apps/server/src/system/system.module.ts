import { Module } from "@nestjs/common";
import { InternalController } from "./internal.controller";
import { SystemController } from "./system.controller";
import { SystemService } from "./system.service";

@Module({
  controllers: [SystemController, InternalController],
  providers: [SystemService],
  exports: [SystemService],
})
export class SystemModule {}
