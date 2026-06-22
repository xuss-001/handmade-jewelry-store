import { BadRequestException, ConflictException, NotFoundException } from '@nestjs/common'
import { Test, TestingModule } from '@nestjs/testing'
import { ProductStatus, StockType } from '@prisma/client'
import { Decimal } from '@prisma/client/runtime/library'
import type Stripe from 'stripe'
import { PrismaService } from '../prisma/prisma.service'
import { SiteSettingsService } from '../site-settings/site-settings.service'
import { StripeService } from '../stripe/stripe.service'
import { PaymentsService } from './payments.service'
import {
  suite as $allureSuite,
  subSuite as $allureSubSuite,
  severity as $allureSeverity,
} from 'allure-js-commons'

const ORDER_ID = 'order_test_123'
const STRIPE_INTENT_ID = 'pi_test_abc'
const CLIENT_SECRET = 'pi_test_abc_secret_xyz'

const buildMockOrder = (overrides: Record<string, unknown> = {}) => ({
  id: ORDER_ID,
  status: 'PENDING',
  total: new Decimal('55.98'),
  subtotal: new Decimal('49.99'),
  shippingCost: new Decimal('5.99'),
  loyaltyPointsUsed: 0,
  payment: null,
  items: [
    {
      id: 'item-1',
      productId: 'prod-1',
      quantity: 1,
      price: new Decimal('49.99'),
    },
  ],
  ...overrides,
})

const buildMockPaymentIntent = (overrides: Partial<Stripe.PaymentIntent> = {}) =>
  ({
    id: STRIPE_INTENT_ID,
    client_secret: CLIENT_SECRET,
    ...overrides,
  }) as Stripe.PaymentIntent

beforeEach(async () => {
  if (!process.env.CI) return
  await $allureSuite('api/payments')
  await $allureSubSuite('payments.service')
  await $allureSeverity('normal')
})

describe('PaymentsService', () => {
  let paymentsService: PaymentsService
  let mockPrismaService: {
    order: { findUnique: jest.Mock }
    payment: { create: jest.Mock }
    product: { findMany: jest.Mock }
  }
  let mockStripeService: {
    client: {
      paymentIntents: {
        create: jest.Mock
        retrieve: jest.Mock
      }
    }
  }
  let mockSiteSettingsService: { getSettings: jest.Mock }

  beforeEach(async () => {
    mockPrismaService = {
      order: { findUnique: jest.fn() },
      payment: { create: jest.fn() },
      product: { findMany: jest.fn() },
    }

    mockStripeService = {
      client: {
        paymentIntents: {
          create: jest.fn(),
          retrieve: jest.fn(),
        },
      },
    }

    mockSiteSettingsService = {
      getSettings: jest
        .fn()
        .mockResolvedValue({ currency: 'usd', freeShippingThresholdCents: 5000 }),
    }

    mockPrismaService.product.findMany.mockResolvedValue([
      {
        id: 'prod-1',
        price: new Decimal('49.99'),
        status: ProductStatus.ACTIVE,
        stockType: StockType.IN_STOCK,
      },
    ])

    const module: TestingModule = await Test.createTestingModule({
      providers: [
        PaymentsService,
        { provide: PrismaService, useValue: mockPrismaService },
        { provide: StripeService, useValue: mockStripeService },
        { provide: SiteSettingsService, useValue: mockSiteSettingsService },
      ],
    }).compile()

    paymentsService = module.get<PaymentsService>(PaymentsService)
  })

  describe('createPaymentIntent', () => {
    it('creates a Stripe PaymentIntent and saves a Payment record for a PENDING order', async () => {
      mockPrismaService.order.findUnique.mockResolvedValueOnce(buildMockOrder())
      mockStripeService.client.paymentIntents.create.mockResolvedValueOnce(buildMockPaymentIntent())
      mockPrismaService.payment.create.mockResolvedValueOnce({})

      const result = await paymentsService.createPaymentIntent(ORDER_ID)

      expect(result).toEqual({ clientSecret: CLIENT_SECRET })
      expect(mockStripeService.client.paymentIntents.create).toHaveBeenCalledWith(
        expect.objectContaining({
          amount: 5598,
          currency: 'usd',
          payment_method_types: ['card', 'klarna', 'afterpay_clearpay'],
          metadata: { orderId: ORDER_ID },
        }),
        { idempotencyKey: `create-intent-${ORDER_ID}` },
      )
      expect(mockPrismaService.payment.create).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({
            orderId: ORDER_ID,
            stripeId: STRIPE_INTENT_ID,
            amount: 55.98,
          }),
        }),
      )
    })

    it('returns existing clientSecret when a Payment record already exists', async () => {
      const orderWithPayment = buildMockOrder({ payment: { stripeId: STRIPE_INTENT_ID } })
      mockPrismaService.order.findUnique.mockResolvedValueOnce(orderWithPayment)
      mockStripeService.client.paymentIntents.retrieve.mockResolvedValueOnce(
        buildMockPaymentIntent(),
      )

      const result = await paymentsService.createPaymentIntent(ORDER_ID)

      expect(result).toEqual({ clientSecret: CLIENT_SECRET })
      expect(mockStripeService.client.paymentIntents.create).not.toHaveBeenCalled()
      expect(mockPrismaService.payment.create).not.toHaveBeenCalled()
    })

    it('throws NotFoundException when the order does not exist', async () => {
      mockPrismaService.order.findUnique.mockResolvedValueOnce(null)

      await expect(paymentsService.createPaymentIntent(ORDER_ID)).rejects.toThrow(NotFoundException)
    })

    it('throws BadRequestException when the order status is not PENDING', async () => {
      mockPrismaService.order.findUnique.mockResolvedValueOnce(buildMockOrder({ status: 'PAID' }))

      await expect(paymentsService.createPaymentIntent(ORDER_ID)).rejects.toThrow(
        BadRequestException,
      )
    })

    it('throws ConflictException when Stripe returns no client_secret', async () => {
      mockPrismaService.order.findUnique.mockResolvedValueOnce(buildMockOrder())
      mockStripeService.client.paymentIntents.create.mockResolvedValueOnce(
        buildMockPaymentIntent({ client_secret: null }),
      )

      await expect(paymentsService.createPaymentIntent(ORDER_ID)).rejects.toThrow(ConflictException)
    })

    it('rejects payment when product prices have changed since order creation', async () => {
      mockPrismaService.product.findMany.mockResolvedValueOnce([
        {
          id: 'prod-1',
          price: new Decimal('59.99'),
          status: ProductStatus.ACTIVE,
          stockType: StockType.IN_STOCK,
        },
      ])
      mockPrismaService.order.findUnique.mockResolvedValueOnce(buildMockOrder())

      await expect(paymentsService.createPaymentIntent(ORDER_ID)).rejects.toThrow(
        /pricing information has changed/i,
      )
    })

    it('rejects payment when products are no longer active', async () => {
      mockPrismaService.product.findMany.mockResolvedValueOnce([])
      mockPrismaService.order.findUnique.mockResolvedValueOnce(buildMockOrder())

      await expect(paymentsService.createPaymentIntent(ORDER_ID)).rejects.toThrow(
        /no longer available/i,
      )
    })

    it('rejects payment when order total does not match verified calculation', async () => {
      const tamperedOrder = buildMockOrder({
        total: new Decimal('1.00'),
      })
      mockPrismaService.order.findUnique.mockResolvedValueOnce(tamperedOrder)

      await expect(paymentsService.createPaymentIntent(ORDER_ID)).rejects.toThrow(
        /order total mismatch/i,
      )
    })

    it('verifies amount correctly with loyalty points redemption', async () => {
      const orderWithLoyalty = buildMockOrder({
        subtotal: new Decimal('49.99'),
        shippingCost: new Decimal('5.99'),
        total: new Decimal('45.98'),
        loyaltyPointsUsed: 1000,
      })
      mockPrismaService.order.findUnique.mockResolvedValueOnce(orderWithLoyalty)
      mockStripeService.client.paymentIntents.create.mockResolvedValueOnce(buildMockPaymentIntent())
      mockPrismaService.payment.create.mockResolvedValueOnce({})

      const result = await paymentsService.createPaymentIntent(ORDER_ID)

      expect(result).toEqual({ clientSecret: CLIENT_SECRET })
      expect(mockStripeService.client.paymentIntents.create).toHaveBeenCalledWith(
        expect.objectContaining({
          amount: 4598,
        }),
      )
    })

    it('uses the currency from site settings instead of hardcoded usd', async () => {
      mockSiteSettingsService.getSettings.mockResolvedValueOnce({ currency: 'eur' })
      mockPrismaService.order.findUnique.mockResolvedValueOnce(buildMockOrder())
      mockStripeService.client.paymentIntents.create.mockResolvedValueOnce(buildMockPaymentIntent())
      mockPrismaService.payment.create.mockResolvedValueOnce({})

      await paymentsService.createPaymentIntent(ORDER_ID)

      expect(mockStripeService.client.paymentIntents.create).toHaveBeenCalledWith(
        expect.objectContaining({
          currency: 'eur',
        }),
      )
    })
  })
})
