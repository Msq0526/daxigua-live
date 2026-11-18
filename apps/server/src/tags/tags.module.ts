import { Module } from "@nestjs/common";
import { AdminTagsController, TagsController } from "./tags.controller";

@Module({
  controllers: [AdminTagsController, TagsController],
})
export class TagsModule {}
