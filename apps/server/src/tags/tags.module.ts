import { Module } from "@nestjs/common";
import { TagCleanupService } from "./tag-cleanup.service";
import { AdminTagsController, TagsController } from "./tags.controller";

@Module({
  controllers: [AdminTagsController, TagsController],
  providers: [TagCleanupService],
})
export class TagsModule {}
