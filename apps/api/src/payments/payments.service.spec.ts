import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  NotFoundException,
} from '@nestjs/common'
import { Test, TestingModule } from '@nestjs/testing'
import { Role } from '@prisma/client'
import { Decimal } from '@prisma/client/runtime/library'
import type Stripe from 'stripe'
import { PrismaService } from '../prisma/prisma.service'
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
const GUEST_TOKEN = '123e4567-e89b-12d3-a456-426614174000'

const mockUser = {
  id: 'user-1',
  email: 'user@example.com',
  role: Role.USER,
} as const

const mockAdmin = {
  id: 'admin-1',
  email: 'admin@example.com',
  role: Role.ADMIN,
} as const

const buildMockOrder = (overrides: Record<string, unknown> = {}) => ({
  id: ORDER_ID,
  status: 'PENDING',
  total: new Decimal('49.98'),
  payment: null,
  userId: mockUser.id,
  guestToken: null,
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
  }
  let mockStripeService: {
    client: {
      paymentIntents: {
        create: jest.Mock
        retrieve: jest.Mock
      }
    }
  }

  beforeEach(async () => {
    mockPrismaService = {
      order: { findUnique: jest.fn() },
      payment: { create: jest.fn() },
    }

    mockStripeService = {
      client: {
        paymentIntents: {
          create: jest.fn(),
          retrieve: jest.fn(),
        },
      },
    }

    const module: TestingModule = await Test.createTestingModule({
      providers: [
        PaymentsService,
        { provide: PrismaService, useValue: mockPrismaService },
        { provide: StripeService, useValue: mockStripeService },
      ],
    }).compile()

    paymentsService = module.get<PaymentsService>(PaymentsService)
  })

  describe('createPaymentIntent', () => {
    it('creates a Stripe PaymentIntent and saves a Payment record for a PENDING order owned by the user', async () => {
      mockPrismaService.order.findUnique.mockResolvedValueOnce(buildMockOrder())
      mockStripeService.client.paymentIntents.create.mockResolvedValueOnce(buildMockPaymentIntent())
      mockPrismaService.payment.create.mockResolvedValueOnce({})

      const result = await paymentsService.createPaymentIntent(ORDER_ID, mockUser)

      expect(result).toEqual({ clientSecret: CLIENT_SECRET })
      // Amount in cents: $49.98 → 4998
      // Klarna + Afterpay enabled alongside card; Stripe filters by
      // region/amount/currency, so adding them is safe even when not eligible.
      expect(mockStripeService.client.paymentIntents.create).toHaveBeenCalledWith(
        expect.objectContaining({
          amount: 4998,
          currency: 'usd',
          payment_method_types: ['card', 'klarna', 'afterpay_clearpay'],
          metadata: { orderId: ORDER_ID },
        }),
        { idempotencyKey: `create-intent-${ORDER_ID}` },
      )
      expect(mockPrismaService.payment.create).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({ orderId: ORDER_ID, stripeId: STRIPE_INTENT_ID }),
        }),
      )
    })

    it('allows admin to create PaymentIntent for any order', async () => {
      const otherUserOrder = buildMockOrder({ userId: 'other-user-id' })
      mockPrismaService.order.findUnique.mockResolvedValueOnce(otherUserOrder)
      mockStripeService.client.paymentIntents.create.mockResolvedValueOnce(buildMockPaymentIntent())
      mockPrismaService.payment.create.mockResolvedValueOnce({})

      const result = await paymentsService.createPaymentIntent(ORDER_ID, mockAdmin)

      expect(result).toEqual({ clientSecret: CLIENT_SECRET })
    })

    it('throws ForbiddenException when user tries to create PaymentIntent for another user order', async () => {
      const otherUserOrder = buildMockOrder({ userId: 'other-user-id' })
      mockPrismaService.order.findUnique.mockResolvedValueOnce(otherUserOrder)

      await expect(paymentsService.createPaymentIntent(ORDER_ID, mockUser)).rejects.toThrow(
        ForbiddenException,
      )
    })

    it('allows guest with correct guestToken to create PaymentIntent for their order', async () => {
      const guestOrder = buildMockOrder({ userId: null, guestToken: GUEST_TOKEN })
      mockPrismaService.order.findUnique.mockResolvedValueOnce(guestOrder)
      mockStripeService.client.paymentIntents.create.mockResolvedValueOnce(buildMockPaymentIntent())
      mockPrismaService.payment.create.mockResolvedValueOnce({})

      const result = await paymentsService.createPaymentIntent(ORDER_ID, null, GUEST_TOKEN)

      expect(result).toEqual({ clientSecret: CLIENT_SECRET })
    })

    it('throws ForbiddenException when guest provides wrong token', async () => {
      const paidGuestOrder = buildMockOrder({
        userId: null,
        guestToken: GUEST_TOKEN,
        status: 'PAID',
      })
      mockPrismaService.order.findUnique.mockResolvedValueOnce(paidGuestOrder)
      const wrongToken = '00000000-0000-0000-0000-000000000000'

      await expect(paymentsService.createPaymentIntent(ORDER_ID, null, wrongToken)).rejects.toThrow(
        ForbiddenException,
      )
    })

    it('throws ForbiddenException when no authenticated user and no guestToken provided', async () => {
      mockPrismaService.order.findUnique.mockResolvedValueOnce(buildMockOrder())

      await expect(paymentsService.createPaymentIntent(ORDER_ID, null)).rejects.toThrow(
        ForbiddenException,
      )
    })

    it('temporarily allows PENDING guest orders without guestToken (fallback for frontend migration)', async () => {
      const guestOrder = buildMockOrder({ userId: null, guestToken: GUEST_TOKEN })
      mockPrismaService.order.findUnique.mockResolvedValueOnce(guestOrder)
      mockStripeService.client.paymentIntents.create.mockResolvedValueOnce(buildMockPaymentIntent())
      mockPrismaService.payment.create.mockResolvedValueOnce({})

      const result = await paymentsService.createPaymentIntent(ORDER_ID, null)

      expect(result).toEqual({ clientSecret: CLIENT_SECRET })
    })

    it('rejects non-PENDING guest orders without guestToken (no fallback for paid/shipped orders)', async () => {
      const paidGuestOrder = buildMockOrder({
        userId: null,
        guestToken: GUEST_TOKEN,
        status: 'PAID',
      })
      mockPrismaService.order.findUnique.mockResolvedValueOnce(paidGuestOrder)

      await expect(paymentsService.createPaymentIntent(ORDER_ID, null)).rejects.toThrow(
        ForbiddenException,
      )
    })

    it('returns existing clientSecret when a Payment record already exists', async () => {
      const orderWithPayment = buildMockOrder({ payment: { stripeId: STRIPE_INTENT_ID } })
      mockPrismaService.order.findUnique.mockResolvedValueOnce(orderWithPayment)
      mockStripeService.client.paymentIntents.retrieve.mockResolvedValueOnce(
        buildMockPaymentIntent(),
      )

      const result = await paymentsService.createPaymentIntent(ORDER_ID, mockUser)

      expect(result).toEqual({ clientSecret: CLIENT_SECRET })
      expect(mockStripeService.client.paymentIntents.create).not.toHaveBeenCalled()
      expect(mockPrismaService.payment.create).not.toHaveBeenCalled()
    })

    it('throws NotFoundException when the order does not exist', async () => {
      mockPrismaService.order.findUnique.mockResolvedValueOnce(null)

      await expect(paymentsService.createPaymentIntent(ORDER_ID, mockUser)).rejects.toThrow(
        NotFoundException,
      )
    })

    it('throws BadRequestException when the order status is not PENDING', async () => {
      mockPrismaService.order.findUnique.mockResolvedValueOnce(buildMockOrder({ status: 'PAID' }))

      await expect(paymentsService.createPaymentIntent(ORDER_ID, mockUser)).rejects.toThrow(
        BadRequestException,
      )
    })

    it('throws ConflictException when Stripe returns no client_secret', async () => {
      mockPrismaService.order.findUnique.mockResolvedValueOnce(buildMockOrder())
      mockStripeService.client.paymentIntents.create.mockResolvedValueOnce(
        buildMockPaymentIntent({ client_secret: null }),
      )

      await expect(paymentsService.createPaymentIntent(ORDER_ID, mockUser)).rejects.toThrow(
        ConflictException,
      )
    })
  })
})
