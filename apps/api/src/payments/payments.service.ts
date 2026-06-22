import {
  BadRequestException,
  ConflictException,
  Injectable,
  Logger,
  NotFoundException,
} from '@nestjs/common'
import { PrismaService } from '../prisma/prisma.service'
import { SiteSettingsService } from '../site-settings/site-settings.service'
import { StripeService } from '../stripe/stripe.service'

@Injectable()
export class PaymentsService {
  private readonly logger = new Logger(PaymentsService.name)

  constructor(
    private readonly prismaService: PrismaService,
    private readonly stripeService: StripeService,
    private readonly siteSettingsService: SiteSettingsService,
  ) {}

  async createPaymentIntent(orderId: string): Promise<{ clientSecret: string }> {
    const order = await this.prismaService.order.findUnique({
      where: { id: orderId },
      include: { payment: true, items: true },
    })

    if (!order) {
      throw new NotFoundException(`Order ${orderId} not found`)
    }

    if (order.status !== 'PENDING') {
      throw new BadRequestException(
        `Cannot create PaymentIntent for order with status ${order.status}`,
      )
    }

    if (order.payment) {
      // Reuse the existing clientSecret — handles mid-checkout browser reload.
      const existingIntent = await this.stripeService.client.paymentIntents.retrieve(
        order.payment.stripeId,
      )

      if (!existingIntent.client_secret) {
        throw new ConflictException('Existing PaymentIntent has no client secret')
      }

      return { clientSecret: existingIntent.client_secret }
    }

    const productIds = order.items
      .map((item) => item.productId)
      .filter((id): id is string => id !== null)
    const products = await this.prismaService.product.findMany({
      where: { id: { in: productIds }, status: 'ACTIVE' },
      select: { id: true, price: true },
    })

    if (products.length !== productIds.length) {
      this.logger.error(
        `Payment intent creation failed — one or more products for order ${orderId} are no longer active`,
      )
      throw new BadRequestException(
        'One or more items in your order are no longer available. Please start over.',
      )
    }

    const productMap = new Map(products.map((p) => [p.id, p]))
    let verifiedSubtotal = 0
    let hasSignificantPriceMismatch = false
    for (const item of order.items) {
      if (!item.productId) continue
      const product = productMap.get(item.productId)
      if (!product) continue
      const correctPrice = Number(product.price)
      const storedPrice = Number(item.price)
      const priceDiff = Math.abs(storedPrice - correctPrice)
      if (priceDiff > 0.01) {
        if (priceDiff > 1.0 || priceDiff / correctPrice > 0.1) {
          this.logger.error(
            `Significant price mismatch at payment — product ${item.productId}: stored $${storedPrice.toFixed(2)}, current $${correctPrice.toFixed(2)}`,
          )
          hasSignificantPriceMismatch = true
        } else {
          this.logger.debug(
            `Minor price adjustment at payment — product ${item.productId}: $${storedPrice.toFixed(2)} → $${correctPrice.toFixed(2)}`,
          )
        }
      }
      verifiedSubtotal += correctPrice * item.quantity
    }

    if (hasSignificantPriceMismatch) {
      throw new BadRequestException(
        'Pricing information has changed significantly. Please refresh and try again.',
      )
    }

    verifiedSubtotal = Number(verifiedSubtotal.toFixed(2))
    const siteSettings = await this.siteSettingsService.getSettings()
    const freeShippingThreshold = siteSettings.freeShippingThresholdCents / 100
    const storedSubtotal = Number(order.subtotal)
    const subtotalDiff = Math.abs(verifiedSubtotal - storedSubtotal)
    if (subtotalDiff > 0.01) {
      this.logger.debug(
        `Subtotal adjustment at payment — stored $${storedSubtotal.toFixed(2)} → verified $${verifiedSubtotal.toFixed(2)}`,
      )
    }

    let verifiedShippingCost = Number(order.shippingCost)
    const storedShippingCost = Number(order.shippingCost)
    if (storedShippingCost === 0 && verifiedSubtotal < freeShippingThreshold) {
      this.logger.warn(
        `Payment shipping verification — free shipping claimed but subtotal $${verifiedSubtotal.toFixed(2)} below threshold $${freeShippingThreshold.toFixed(2)}, applying $5.99`,
      )
      verifiedShippingCost = 5.99
    }

    const verifiedTotalPreLoyalty = Number((verifiedSubtotal + verifiedShippingCost).toFixed(2))
    const loyaltyDiscount = order.loyaltyPointsUsed / 100
    const verifiedTotal = Number(Math.max(0, verifiedTotalPreLoyalty - loyaltyDiscount).toFixed(2))
    const storedTotal = Number(order.total)
    const totalDiff = Math.abs(verifiedTotal - storedTotal)

    if (totalDiff > 1.0 && totalDiff / verifiedTotal > 0.05) {
      this.logger.error(
        `Significant total mismatch at payment — stored $${storedTotal.toFixed(2)}, verified $${verifiedTotal.toFixed(2)} (subtotal $${verifiedSubtotal.toFixed(2)} + shipping $${verifiedShippingCost.toFixed(2)}, loyalty ${order.loyaltyPointsUsed} points)`,
      )
      throw new BadRequestException(
        'Order total mismatch detected. Please refresh your cart and try again.',
      )
    } else if (totalDiff > 0.01) {
      this.logger.debug(
        `Minor total adjustment at payment — stored $${storedTotal.toFixed(2)} → verified $${verifiedTotal.toFixed(2)}`,
      )
    }

    const amountInCents = Math.round(verifiedTotal * 100)

    // Enable BNPL alongside cards. Stripe filters server-side by region /
    // currency / amount eligibility; both must also be enabled in the
    // Stripe Dashboard — see docs/runbooks/stripe-bnpl-setup.md.
    // 'afterpay_clearpay' covers both Afterpay (US/AU/NZ/CA) and Clearpay (UK).
    const paymentMethodTypes = ['card', 'klarna', 'afterpay_clearpay']

    const stripePaymentIntent = await this.stripeService.client.paymentIntents.create(
      {
        amount: amountInCents,
        currency: 'usd',
        payment_method_types: paymentMethodTypes,
        metadata: { orderId },
      },
      { idempotencyKey: `create-intent-${orderId}` },
    )

    if (!stripePaymentIntent.client_secret) {
      throw new ConflictException('Stripe did not return a client secret')
    }

    await this.prismaService.payment.create({
      data: {
        orderId,
        stripeId: stripePaymentIntent.id,
        amount: verifiedTotal,
        status: 'PENDING',
      },
    })

    return { clientSecret: stripePaymentIntent.client_secret }
  }
}
