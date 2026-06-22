import { Test, TestingModule } from '@nestjs/testing'
import { Role, type User } from '@prisma/client'
import { PaymentsController } from './payments.controller'
import { PaymentsService } from './payments.service'
import {
  suite as $allureSuite,
  subSuite as $allureSubSuite,
  severity as $allureSeverity,
} from 'allure-js-commons'

const CLIENT_SECRET = 'pi_test_secret_xyz'

const mockUser = {
  id: 'user-1',
  email: 'user@example.com',
  role: Role.USER,
} as User

beforeEach(async () => {
  if (!process.env.CI) return
  await $allureSuite('api/payments')
  await $allureSubSuite('payments.controller')
  await $allureSeverity('normal')
})

describe('PaymentsController', () => {
  let paymentsController: PaymentsController
  let mockPaymentsService: jest.Mocked<Pick<PaymentsService, 'createPaymentIntent'>>

  beforeEach(async () => {
    mockPaymentsService = {
      createPaymentIntent: jest.fn(),
    }

    const module: TestingModule = await Test.createTestingModule({
      controllers: [PaymentsController],
      providers: [{ provide: PaymentsService, useValue: mockPaymentsService }],
    }).compile()

    paymentsController = module.get<PaymentsController>(PaymentsController)
  })

  describe('createPaymentIntent', () => {
    it('delegates to PaymentsService with orderId and current user, returns clientSecret', async () => {
      mockPaymentsService.createPaymentIntent.mockResolvedValueOnce({
        clientSecret: CLIENT_SECRET,
      })

      const result = await paymentsController.createPaymentIntent(
        { orderId: 'order_123' },
        mockUser,
      )

      expect(result).toEqual({ clientSecret: CLIENT_SECRET })
      expect(mockPaymentsService.createPaymentIntent).toHaveBeenCalledWith(
        'order_123',
        mockUser,
        undefined,
      )
    })

    it('delegates to PaymentsService with guestToken for guest checkout (no user)', async () => {
      mockPaymentsService.createPaymentIntent.mockResolvedValueOnce({
        clientSecret: CLIENT_SECRET,
      })
      const guestToken = '123e4567-e89b-12d3-a456-426614174000'

      const result = await paymentsController.createPaymentIntent(
        { orderId: 'order_123', guestToken },
        null,
      )

      expect(result).toEqual({ clientSecret: CLIENT_SECRET })
      expect(mockPaymentsService.createPaymentIntent).toHaveBeenCalledWith(
        'order_123',
        null,
        guestToken,
      )
    })
  })
})
