'use client'

import { useCallback, useEffect, useState } from 'react'
import { createOrder } from '@/lib/api/orders'
import { createPaymentIntent } from '@/lib/api/payments'
import { useCheckoutItems } from '@/store/cart.store'
import { useAuthStore } from '@/store/auth.store'
import { decodeAuthUser } from '@/lib/analytics/posthog'
import { buildOrderPayload } from '../../_lib/build-order-payload'
import type { CheckoutAddressFormValues } from '../checkout-address-schema'

interface InitiateCheckoutResult {
  orderId: string | null
  clientSecret: string | null
  isLoading: boolean
  error: Error | null
  retry: () => void
}

/**
 * Creates an Order and a Stripe PaymentIntent when the payment step mounts.
 * Supports retry on failure.
 */
export function useInitiateCheckout(
  addressValues: CheckoutAddressFormValues,
  shippingCost: number,
  loyaltyPointsToRedeem = 0,
): InitiateCheckoutResult {
  const checkoutItems = useCheckoutItems()
  const accessToken = useAuthStore((state) => state.accessToken)
  const userId = decodeAuthUser(accessToken)?.userId

  const [orderId, setOrderId] = useState<string | null>(null)
  const [clientSecret, setClientSecret] = useState<string | null>(null)
  const [isLoading, setIsLoading] = useState(true)
  const [error, setError] = useState<Error | null>(null)
  const [retryCount, setRetryCount] = useState(0)

  const initiate = useCallback(async () => {
    let isCancelled = false
    setIsLoading(true)
    setError(null)

    try {
      const orderPayload = buildOrderPayload(checkoutItems, addressValues, shippingCost, {
        userId,
        loyaltyPointsToRedeem,
      })
      const createdOrder = await createOrder(orderPayload)

      if (isCancelled) return

      const paymentIntent = await createPaymentIntent({ orderId: createdOrder.id })

      if (isCancelled) return

      setOrderId(createdOrder.id)
      setClientSecret(paymentIntent.clientSecret)
    } catch (caughtError) {
      if (!isCancelled) {
        setError(caughtError instanceof Error ? caughtError : new Error('Checkout init failed'))
      }
    } finally {
      if (!isCancelled) setIsLoading(false)
    }

    return () => {
      isCancelled = true
    }
  }, [checkoutItems, addressValues, shippingCost, userId, loyaltyPointsToRedeem])

  useEffect(() => {
    const cleanup = initiate()
    return () => {
      if (typeof cleanup === 'function') cleanup()
    }
  }, [initiate, retryCount])

  const retry = useCallback(() => {
    setRetryCount((prev) => prev + 1)
  }, [])

  return { orderId, clientSecret, isLoading, error, retry }
}
