import { Body, Controller, Post, UseGuards } from '@nestjs/common'
import type { User } from '@prisma/client'
import { OptionalJwtAuthGuard } from '../auth/guards/optional-jwt-auth.guard'
import { CurrentUser } from '../common/decorators/current-user.decorator'
import { PaymentsService } from './payments.service'
import { CreatePaymentIntentDto } from './dto/create-payment-intent.dto'

@Controller('payments')
export class PaymentsController {
  constructor(private readonly paymentsService: PaymentsService) {}

  @Post('intent')
  @UseGuards(OptionalJwtAuthGuard)
  createPaymentIntent(
    @Body() createPaymentIntentDto: CreatePaymentIntentDto,
    @CurrentUser() user: User | null,
  ): Promise<{ clientSecret: string }> {
    return this.paymentsService.createPaymentIntent(
      createPaymentIntentDto.orderId,
      user,
      createPaymentIntentDto.guestToken,
    )
  }
}
