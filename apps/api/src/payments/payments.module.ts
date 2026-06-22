import { Module } from '@nestjs/common'
import { PaymentsController } from './payments.controller'
import { PaymentsService } from './payments.service'
import { PrismaModule } from '../prisma/prisma.module'
import { SiteSettingsModule } from '../site-settings/site-settings.module'
import { StripeModule } from '../stripe/stripe.module'

@Module({
  imports: [StripeModule, PrismaModule, SiteSettingsModule],
  controllers: [PaymentsController],
  providers: [PaymentsService],
})
export class PaymentsModule {}
