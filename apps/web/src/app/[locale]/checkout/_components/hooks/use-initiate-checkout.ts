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
 *
 * Two-stage retry semantics (prevents orphan orders):
 *   1. If `createOrder` fails → retry starts clean from stage 1.
 *   2. If `createPaymentIntent` fails (order was already persisted) → retry
 *      skips straight to stage 2 and reuses the existing `order`, avoiding
 *      a duplicate (orphan) order row in the database.
 *
 * A request-version counter still guards against concurrent / stale responses
 * from overwriting newer state when the user spams retry.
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

  /** Survives re-renders — never reset the staged order on state change. */
  const stagedOrderRef = useRef<CreatedOrder | null>(null)
  const requestVersionRef = useRef(0)

  const initiate = useCallback(async () => {
    const myVersion = ++requestVersionRef.current

    setIsLoading(true)
    setError(null)

    try {
      // ---- Stage 1: create the order (only if not already staged) ---------
      let currentOrder: CreatedOrder | null = stagedOrderRef.current

      if (!currentOrder) {
        const orderPayload = buildOrderPayload(checkoutItems, addressValues, shippingCost, {
          userId,
          loyaltyPointsToRedeem,
        })
        currentOrder = await createOrder(orderPayload)

        if (requestVersionRef.current !== myVersion) return

        // Stage the order immediately so a payment-intent failure can reuse it.
        // If createOrder throws we never reach here, so stagedOrderRef stays
        // null and the next retry goes through stage 1 again.
        stagedOrderRef.current = currentOrder
        setOrder(currentOrder)
      }

      // ---- Stage 2: create the PaymentIntent ------------------------------
      const paymentIntent = await createPaymentIntent({ orderId: currentOrder.id })

      if (requestVersionRef.current !== myVersion) return

      setClientSecret(paymentIntent.clientSecret)
    } catch (caughtError) {
      if (requestVersionRef.current !== myVersion) return

      const finalError =
        caughtError instanceof Error ? caughtError : new Error('Checkout init failed')
      setError(finalError)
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
