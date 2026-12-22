import { Module } from "@nestjs/common";
import { BroadcastModule } from "./broadcast/broadcast.module";
import { AdminModule } from "./admin/admin.module";
import { AuthModule } from "./auth/auth.module";
import { ContentImportModule } from "./content-import/content-import.module";
import { SeedService } from "./common/seed.service";
import { DanmakuModule } from "./danmaku/danmaku.module";
import { ExternalModule } from "./external/external.module";
import { GiftModule } from "./gift/gift.module";
import { HealthModule } from "./health/health.module";
import { LevelModule } from "./level/level.module";
import { LotteryModule } from "./lottery/lottery.module";
import { PrivateCallModule } from "./private-call/private-call.module";
import { MicModule } from "./mic/mic.module";
import { MixModule } from "./mix/mix.module";
import { MomentsModule } from "./moments/moments.module";
import { ModerationModule } from "./moderation/moderation.module";
import { PaymentModule } from "./payment/payment.module";
import { RankModule } from "./rank/rank.module";
import { RealtimeModule } from "./realtime/realtime.module";
import { RecordingModule } from "./recording/recording.module";
import { UploadModule } from "./upload/upload.module";
import { VodModule } from "./vod/vod.module";
import { RedpacketModule } from "./redpacket/redpacket.module";
import { RoomsModule } from "./rooms/rooms.module";
import { StreamModule } from "./stream/stream.module";
import { SystemModule } from "./system/system.module";
import { TagsModule } from "./tags/tags.module";
import { TvboxModule } from "./tvbox/tvbox.module";
import { VipModule } from "./vip/vip.module";
import { VodUploadModule } from "./vod-upload/vod-upload.module";
import { WalletModule } from "./wallet/wallet.module";

@Module({
  imports: [
    HealthModule,
    AuthModule,
    StreamModule,
    PaymentModule,
    SystemModule,
    RoomsModule,
    DanmakuModule,
    GiftModule,
    WalletModule,
    LevelModule,
    RedpacketModule,
    LotteryModule,
    RecordingModule,
    UploadModule,
    VodModule,
    VodUploadModule,
    ModerationModule,
    MicModule,
    MixModule,
    MomentsModule,
    PrivateCallModule,
    VipModule,
    RankModule,
    ExternalModule,
    BroadcastModule,
    AdminModule,
    RealtimeModule,
    TagsModule,
    TvboxModule,
    ContentImportModule,
  ],
  providers: [SeedService],
})
export class AppModule {}
