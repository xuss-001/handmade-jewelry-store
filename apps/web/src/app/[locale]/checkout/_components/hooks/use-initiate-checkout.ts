'use client'

import { useCallback, useEffect, useRef, useState } from 'react'
import { createOrder, type CreatedOrder } from '@/lib/api/orders'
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
  /** Server-validated order data — always use this for display + payment amounts. */
  order: CreatedOrder | null
}

/**
 * Creates an Order and a Stripe PaymentIntent when the payment step mounts.
 * Supports retry on failure. Uses a request version counter to prevent
 * stale responses from overwriting newer results when retries overlap.
 */
export function useInitiateCheckout(
  addressValues: CheckoutAddressFormValues,
  shippingCost: number,
  loyaltyPointsToRedeem = 0,
): InitiateCheckoutResult {
  const checkoutItems = useCheckoutItems()
  const accessToken = useAuthStore((state) => state.accessToken)
  const userId = decodeAuthUser(accessToken)?.userId

  const [order, setOrder] = useState<CreatedOrder | null>(null)
  const [clientSecret, setClientSecret] = useState<string | null>(null)
  const [isLoading, setIsLoading] = useState(true)
  const [error, setError] = useState<Error | null>(null)
  const [retryCount, setRetryCount] = useState(0)

  const requestVersionRef = useRef(0)

  const initiate = useCallback(async () => {
    const myVersion = ++requestVersionRef.current

    setIsLoading(true)
    setError(null)
    setOrder(null)
    setClientSecret(null)

    try {
      const orderPayload = buildOrderPayload(checkoutItems, addressValues, shippingCost, {
        userId,
        loyaltyPointsToRedeem,
      })
      const createdOrder = await createOrder(orderPayload)

      if (requestVersionRef.current !== myVersion) return

      const paymentIntent = await createPaymentIntent({ orderId: createdOrder.id })

      if (requestVersionRef.current !== myVersion) return

      setOrder(createdOrder)
      setClientSecret(paymentIntent.clientSecret)
    } catch (caughtError) {
      if (requestVersionRef.current !== myVersion) return
      setError(caughtError instanceof Error ? caughtError : new Error('Checkout init failed'))
    } finally {
      if (requestVersionRef.current === myVersion) {
        setIsLoading(false)
      }
    }
  }, [checkoutItems, addressValues, shippingCost, userId, loyaltyPointsToRedeem])

  useEffect(() => {
    initiate()
  }, [initiate, retryCount])

  useEffect(() => {
    return () => {
      ++requestVersionRef.current
    }
  }, [])

  const retry = useCallback(() => {
    setRetryCount((prev) => prev + 1)
  }, [])

  return {
    orderId: order?.id ?? null,
    clientSecret,
    isLoading,
    error,
    retry,
    order,
  }
}
