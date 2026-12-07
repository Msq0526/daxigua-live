import { Module } from "@nestjs/common";
import { PaymentModule } from "../payment/payment.module";
import { SystemModule } from "../system/system.module";
import { OrderExpireService } from "./order-expire.service";
import { WalletController } from "./wallet.controller";
import { WalletService } from "./wallet.service";

@Module({
  imports: [PaymentModule, SystemModule],
  controllers: [WalletController],
  providers: [WalletService, OrderExpireService],
  exports: [WalletService],
})
export class WalletModule {}
