import { Module } from "@nestjs/common";
import { AdminVodUploadController, VodCoverController, VodMediaController } from "./vod-upload.controller";
import { VodUploadProcessor } from "./vod-upload-process";
import { VodUploadService } from "./vod-upload.service";

/**
 * 后台上传视频。VodModule 依赖这里的 VodUploadService 给上传的影片签发播放地址。
 * 标签与影视库的读写直接用 tag-store / vod-store 的函数，不需要导入它们的模块。
 */
@Module({
  providers: [VodUploadProcessor, VodUploadService],
  controllers: [AdminVodUploadController, VodMediaController, VodCoverController],
  exports: [VodUploadService],
})
export class VodUploadModule {}
