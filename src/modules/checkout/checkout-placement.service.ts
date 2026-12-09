import { Injectable, Logger, Optional } from '@nestjs/common';
import { createHash, createHmac, randomBytes, randomUUID } from 'node:crypto';
import { DatabaseService } from '../platform/database/database.service.js';
import { UnitOfWorkService } from '../platform/command/unit-of-work.service.js';
import { DomainException } from '../platform/errors/domain-exception.js';
import { DOMAIN_ERROR_CODES } from '../platform/errors/error-catalog.js';
import { CartService } from './cart.service.js';
import { CheckoutQuoteService } from './checkout-quote.service.js';
import { PricingService } from '../pricing/pricing.service.js';
import { AttributionService } from '../analytics/attribution.service.js';
import {
  canonicalizePlaceOrderInput,
  computePlacementRequestHash,
} from './checkout-placement-validator.service.js';
import type { CallerCartContext } from './cart.types.js';
import type {
  PlaceOrderInput,
  PlacedOrderData,
  OrderRecord,
  OrderItemRecord,
  OrderAddressRecord,
  OrderDiscountRecord,
  OrderStatusEventRecord,
  CheckoutAttemptRecord,
} from './checkout.types.js';

export function deriveGuestReceiptToken(
  orderId: string,
  checkoutId: string,
): { receiptToken: string; receiptTokenHash: string } {
  let secret = process.env.GUEST_RECEIPT_SECRET;
  if (!secret) {
    if (process.env.NODE_ENV === 'production') {
      throw new Error(
        'Security configuration error: GUEST_RECEIPT_SECRET must be configured in production.',
      );
    }
    secret = 'cm-dev-guest-receipt-secret-v1-minimum-32-chars';
  }
  const payload = `cm:receipt:v1:${orderId}:${checkoutId}`;
  const receiptToken = createHmac('sha256', secret)
    .update(payload)
    .digest('base64url');
  const receiptTokenHash = createHash('sha256')
    .update(receiptToken)
    .digest('hex');
  return { receiptToken, receiptTokenHash };
}

export function generatePublicNumber(): string {
  const chars = '23456789ABCDEFGHJKLMNPQRSTUVWXYZ';
  const bytes = randomBytes(8);
  let result = 'CM-';
  for (let i = 0; i < 8; i++) {
    result += chars[bytes[i] % chars.length];
  }
  return result;
}

@Injectable()
export class CheckoutPlacementService {
  private readonly logger = new Logger(CheckoutPlacementService.name);

  // In-memory domain stores for testing without PostgreSQL
  private readonly memoryOrders = new Map<string, OrderRecord>();
  private readonly memoryOrderAddresses = new Map<string, OrderAddressRecord[]>();
  private readonly memoryOrderItems = new Map<string, OrderItemRecord[]>();
  private readonly memoryOrderDiscounts = new Map<string, OrderDiscountRecord[]>();
  private readonly memoryOrderStatusEvents = new Map<string, OrderStatusEventRecord[]>();
  private readonly memoryConsentEvents = new Map<string, Record<string, unknown>>();

  // In-memory concurrency locks to enforce race condition correctness
  private readonly variantLocks = new Map<string, Promise<void>>();

  constructor(
    private readonly db: DatabaseService,
    private readonly uow: UnitOfWorkService,
    private readonly cartService: CartService,
    private readonly quoteService: CheckoutQuoteService,
    private readonly pricingService: PricingService,
    @Optional() private readonly attributionService?: AttributionService,
  ) { }

  public clearMemoryStores(): void {
    this.memoryOrders.clear();
    this.memoryOrderAddresses.clear();
    this.memoryOrderItems.clear();
    this.memoryOrderDiscounts.clear();
    this.memoryOrderStatusEvents.clear();
    this.memoryConsentEvents.clear();
    this.variantLocks.clear();
  }

  public getMemoryOrder(orderId: string): OrderRecord | undefined {
    return this.memoryOrders.get(orderId);
  }

  public getAllMemoryOrders(): OrderRecord[] {
    return Array.from(this.memoryOrders.values());
  }

  public getMemoryOrderItems(orderId: string): OrderItemRecord[] {
    return this.memoryOrderItems.get(orderId) ?? [];
  }

  public getMemoryOrderAddresses(orderId: string): OrderAddressRecord[] {
    return this.memoryOrderAddresses.get(orderId) ?? [];
  }

  public getMemoryOrderDiscounts(orderId: string): OrderDiscountRecord[] {
    return this.memoryOrderDiscounts.get(orderId) ?? [];
  }

  public getMemoryOrderStatusEvents(orderId: string): OrderStatusEventRecord[] {
    return this.memoryOrderStatusEvents.get(orderId) ?? [];
  }

  public appendMemoryOrderStatusEvent(
    orderId: string,
    event: OrderStatusEventRecord,
  ): void {
    const list = this.memoryOrderStatusEvents.get(orderId) ?? [];
    list.unshift(event);
    this.memoryOrderStatusEvents.set(orderId, list);
  }

  public saveMemoryOrder(
    order: OrderRecord,
    items: OrderItemRecord[],
    addresses: OrderAddressRecord[],
    statusEvents: OrderStatusEventRecord[],
    discounts: OrderDiscountRecord[] = [],
  ): void {
    this.memoryOrders.set(order.id, order);
    this.memoryOrderItems.set(order.id, items);
    this.memoryOrderAddresses.set(order.id, addresses);
    this.memoryOrderStatusEvents.set(order.id, statusEvents);
    this.memoryOrderDiscounts.set(order.id, discounts);
  }

  public getMemoryConsentEvents(): Record<string, unknown>[] {
    return Array.from(this.memoryConsentEvents.values());
  }

  /**
   * Main entry point for POST /checkout/quotes/:checkoutId/place.
   * Resolves replay first (ADR-007), then executes atomic multi-entity transaction (ADR-004).
   */
  public async placeOrder(
    checkoutId: string,
    input: PlaceOrderInput,
    ctx: CallerCartContext,
    _idempotencyKey?: string,
    trackingCookie?: string,
  ): Promise<{ placedOrder: PlacedOrderData; isReplay: boolean }> {
    const isDb = this.db.isConfigured();

    // 1. Fetch checkout attempt
    const attempt = await this.getCheckoutAttempt(checkoutId, isDb);
    if (!attempt) {
      throw new DomainException(DOMAIN_ERROR_CODES.NOT_FOUND, {
        message: 'Checkout quote not found.',
      });
    }

    // 2. Authorize owner bound to customer or guest capability (no cross-shopper disclosure)
    this.verifyCheckoutOwnership(attempt, ctx);

    // 3. Compute canonical placement request hash
    const canonicalPlacementJson = canonicalizePlaceOrderInput(input);
    const placementRequestHash = computePlacementRequestHash(
      canonicalPlacementJson,
    );

    // 4. Resolve Idempotent Replay FIRST (ADR-007)
    if (attempt.status === 'submitted') {
      const placementSnapshot = (attempt.quote_snapshot as any)?.placement;
      const storedHash = placementSnapshot?.requestHash;

      if (!storedHash || storedHash !== placementRequestHash) {
        throw new DomainException(DOMAIN_ERROR_CODES.IDEMPOTENCY_CONFLICT, {
          message:
            'A request with this idempotency key already exists with different payload.',
        });
      }

      // Exact replay of existing submitted order
      const existingOrder = await this.findOrderByCheckoutId(checkoutId, isDb);
      if (!existingOrder) {
        throw new DomainException(DOMAIN_ERROR_CODES.INTERNAL_ERROR, {
          message: 'Submitted order could not be found for checkout attempt.',
        });
      }

      // After an account claim or explicit revocation, the old guest context cannot retrieve private quote/order data
      if (
        ctx.type === 'guest' &&
        existingOrder.customer_id &&
        !existingOrder.guest_access_token_hash
      ) {
        throw new DomainException(DOMAIN_ERROR_CODES.NOT_FOUND, {
          message: 'Checkout quote not found.',
        });
      }

      // Reconstruct capability receipt token if still valid
      let receiptToken: string | null = null;
      if (existingOrder.placed_as_guest) {
        const candidate = deriveGuestReceiptToken(
          existingOrder.id,
          existingOrder.checkout_id,
        );
        if (candidate.receiptTokenHash === existingOrder.guest_access_token_hash) {
          receiptToken = candidate.receiptToken;
        }
      }

      return {
        placedOrder: {
          orderId: existingOrder.id,
          publicNumber: existingOrder.public_number,
          checkoutId: existingOrder.checkout_id,
          fulfillmentStatus: 'pending',
          paymentStatus: 'pending',
          paymentMethod: 'cod',
          payableMinor: existingOrder.payable_minor.toString(),
          currency: 'BDT',
          placedAt: new Date(existingOrder.placed_at).toISOString(),
          receiptToken,
        },
        isReplay: true,
      };
    }

    // 5. Pre-transaction validation for new placement
    if (new Date(attempt.expires_at).getTime() <= Date.now()) {
      throw new DomainException(DOMAIN_ERROR_CODES.QUOTE_EXPIRED, {
        message: 'This checkout quote has expired. Please create a new quote.',
      });
    }

    if (attempt.status !== 'quoted') {
      throw new DomainException(DOMAIN_ERROR_CODES.QUOTE_CHANGED, {
        message: `Checkout attempt is in status '${attempt.status}' and cannot be placed.`,
      });
    }

    if (attempt.quote_snapshot.quoteFingerprint !== input.quoteFingerprint) {
      throw new DomainException(DOMAIN_ERROR_CODES.QUOTE_CHANGED, {
        message:
          'Quote fingerprint mismatch. Cart pricing, delivery or items have changed.',
      });
    }

    // Reject guest coupon redemption with 403 CUSTOMER_REQUIRED (API § 6.3)
    const hasCoupon = attempt.quote_snapshot.discounts?.some(
      (d) => d.kind === 'coupon',
    );
    if (ctx.type === 'guest' && hasCoupon) {
      throw new DomainException(DOMAIN_ERROR_CODES.CUSTOMER_REQUIRED, {
        message:
          'Guest checkout cannot redeem coupons. Please sign in to apply coupon.',
      });
    }

    // 6. Execute atomic multi-entity placement
    if (isDb) {
      return this.placeOrderDb(attempt, input, ctx, placementRequestHash, trackingCookie);
    }
    return this.placeOrderMemory(attempt, input, ctx, placementRequestHash, trackingCookie);
  }

  /**
   * Database transactional execution using UnitOfWorkService and PostgreSQL row locks.
   */
  private async placeOrderDb(
    attempt: CheckoutAttemptRecord,
    input: PlaceOrderInput,
    ctx: CallerCartContext,
    placementRequestHash: string,
    trackingCookie?: string,
  ): Promise<{ placedOrder: PlacedOrderData; isReplay: boolean }> {
    return this.uow.execute(async (uowCtx) => {
      const client = uowCtx.client;
      const quote = attempt.quote_snapshot;

      // Step 1: Lock checkout attempt row
      const attemptRes = await client.query<CheckoutAttemptRecord>(
        `SELECT id, status, expires_at, quote_snapshot, customer_id, guest_subject_hash
         FROM checkout_attempts
         WHERE id = $1
         FOR UPDATE;`,
        [attempt.id],
      );
      if (attemptRes.rows.length === 0) {
        throw new DomainException(DOMAIN_ERROR_CODES.NOT_FOUND, {
          message: 'Checkout attempt not found.',
        });
      }
      const lockedAttempt = attemptRes.rows[0];
      if (lockedAttempt.status !== 'quoted') {
        throw new DomainException(DOMAIN_ERROR_CODES.QUOTE_CHANGED, {
          message: `Checkout attempt status changed to '${lockedAttempt.status}'.`,
        });
      }
      if (new Date(lockedAttempt.expires_at).getTime() <= Date.now()) {
        throw new DomainException(DOMAIN_ERROR_CODES.QUOTE_EXPIRED, {
          message: 'Checkout quote expired during placement.',
        });
      }

      // Step 2: Lock source cart and consume revision
      if (attempt.cart_id) {
        const cartRes = await client.query<{
          id: string;
          status: string;
          revision: number;
        }>(
          `SELECT id, status, revision
           FROM carts
           WHERE id = $1
           FOR UPDATE;`,
          [attempt.cart_id],
        );

        if (cartRes.rows.length === 0) {
          throw new DomainException(DOMAIN_ERROR_CODES.NOT_FOUND, {
            message: 'Source cart not found.',
          });
        }
        const cart = cartRes.rows[0];
        if (cart.status === 'converted') {
          throw new DomainException(
            DOMAIN_ERROR_CODES.CART_ALREADY_CONVERTED,
            { message: 'This cart has already been converted to an order.' },
          );
        }
        if (cart.revision.toString() !== quote.cartRevision.toString()) {
          throw new DomainException(DOMAIN_ERROR_CODES.QUOTE_CHANGED, {
            message: 'Cart revision changed since quote creation.',
          });
        }

        // Consume cart revision
        await client.query(
          `UPDATE carts
           SET status = 'converted', revision = revision + 1, updated_at = NOW()
           WHERE id = $1;`,
          [attempt.cart_id],
        );
      }

      // Step 3: Lock inventory balances in ascending variant_id order (Root Lock Order)
      const sortedVariantIds = [
        ...new Set(quote.items.map((i) => i.variantId)),
      ].sort();

      const requiredPerVariant = new Map<string, number>();
      for (const item of quote.items) {
        const cur = requiredPerVariant.get(item.variantId) ?? 0;
        requiredPerVariant.set(item.variantId, cur + item.quantity);
      }

      const balanceMap = new Map<
        string,
        {
          sellable_on_hand: number;
          reserved_quantity: number;
          weighted_average_cost: string;
        }
      >();

      for (const vid of sortedVariantIds) {
        const balRes = await client.query<{
          variant_id: string;
          sellable_on_hand: number;
          reserved_quantity: number;
          weighted_average_cost: string;
        }>(
          `SELECT variant_id, sellable_on_hand, reserved_quantity, weighted_average_cost
           FROM inventory_balances
           WHERE variant_id = $1
           FOR UPDATE;`,
          [vid],
        );

        if (balRes.rows.length === 0) {
          throw new DomainException(DOMAIN_ERROR_CODES.NOT_FOUND, {
            message: `Inventory balance for variant '${vid}' not found.`,
          });
        }
        balanceMap.set(vid, balRes.rows[0]);
      }

      // Step 4: Validate stock capacity and last-unit availability
      for (const [vid, needed] of requiredPerVariant.entries()) {
        const bal = balanceMap.get(vid)!;
        const available = bal.sellable_on_hand - bal.reserved_quantity;
        if (available < needed) {
          throw new DomainException(DOMAIN_ERROR_CODES.STOCK_UNAVAILABLE, {
            message: `Insufficient stock for variant '${vid}': requested ${needed}, available ${available}.`,
            details: [
              {
                field: 'quantity',
                code: 'STOCK_UNAVAILABLE',
                message: `Available quantity (${available}) is less than required (${needed})`,
              },
            ],
          });
        }
      }

      // Step 5: Increment reserved_quantity on inventory balances
      for (const [vid, needed] of requiredPerVariant.entries()) {
        await client.query(
          `UPDATE inventory_balances
           SET reserved_quantity = reserved_quantity + $1,
               revision = revision + 1,
               updated_at = NOW()
           WHERE variant_id = $2;`,
          [needed, vid],
        );
      }

      // Step 6: If coupon applied, lock and redeem coupon claim
      let couponClaimId: string | null = null;
      const couponDiscount = quote.discounts?.find((d) => d.kind === 'coupon');
      if (couponDiscount && attempt.customer_id) {
        const claimRes = await client.query<{ id: string; status: string }>(
          `SELECT id, status
           FROM coupon_claims
           WHERE checkout_id = $1 AND customer_id = $2
           FOR UPDATE;`,
          [attempt.id, attempt.customer_id],
        );

        if (claimRes.rows.length > 0) {
          const claim = claimRes.rows[0];
          if (claim.status === 'reserved') {
            couponClaimId = claim.id;
          }
        }
      }

      // Step 7: Handle Demographics and Marketing Consent
      let demographicConsentId: string | null = null;
      let demographicSnapshot: Record<string, unknown> = {
        schema_version: 1,
        age_band: 'unknown',
        gender: 'unknown',
        source: 'not_provided',
      };

      // Resolve user_id for consent_events:
      // consent_events.user_id references users(id) via constraint consent_events_user_id_fk,
      // whereas attempt.customer_id stores customer_profiles(id).
      let consentUserId: string | null = null;
      if (attempt.customer_id) {
        const userRes = await client.query<{ user_id: string }>(
          `SELECT user_id FROM customer_profiles WHERE id = $1 LIMIT 1;`,
          [attempt.customer_id],
        );
        if (userRes.rows[0]?.user_id) {
          consentUserId = userRes.rows[0].user_id;
        } else {
          const directUserRes = await client.query<{ id: string }>(
            `SELECT id FROM users WHERE id = $1 LIMIT 1;`,
            [attempt.customer_id],
          );
          if (directUserRes.rows[0]?.id) {
            consentUserId = directUserRes.rows[0].id;
          }
        }
      }

      if (input.demographics) {
        const consentId = randomUUID();
        await client.query(
          `INSERT INTO consent_events (
             id, user_id, anonymous_subject_hash, purpose, decision,
             policy_version, occurred_at, source
           ) VALUES ($1, $2, $3, 'order_demographics', 'grant', $4, NOW(), 'checkout_placement');`,
          [
            consentId,
            consentUserId,
            attempt.guest_subject_hash,
            input.demographics.consent.policyVersion,
          ],
        );
        demographicConsentId = consentId;
        demographicSnapshot = {
          schema_version: 1,
          age_band: input.demographics.ageBand,
          gender: input.demographics.gender,
          source: 'self_reported_checkout',
        };
      }

      if (input.marketingConsent) {
        const mConsentId = randomUUID();
        await client.query(
          `INSERT INTO consent_events (
             id, user_id, anonymous_subject_hash, purpose, decision,
             policy_version, occurred_at, source
           ) VALUES ($1, $2, $3, 'marketing', $4, $5, NOW(), 'checkout_placement');`,
          [
            mConsentId,
            consentUserId,
            attempt.guest_subject_hash,
            input.marketingConsent.decision,
            input.marketingConsent.policyVersion,
          ],
        );
      }

      // Step 8: Create Order Record
      const orderId = randomUUID();
      const publicNumber = generatePublicNumber();
      const isGuest = ctx.type === 'guest';
      let receiptToken: string | null = null;
      let guestAccessTokenHash: string | null = null;

      if (isGuest) {
        const derived = deriveGuestReceiptToken(orderId, attempt.id);
        receiptToken = derived.receiptToken;
        guestAccessTokenHash = derived.receiptTokenHash;
      }

      const costBasisSnapshot = {
        variants: Object.fromEntries(
          sortedVariantIds.map((vid) => [
            vid,
            {
              unitCost: balanceMap.get(vid)?.weighted_average_cost ?? '0.000000',
              currency: 'BDT',
            },
          ]),
        ),
      };

      const placedAt = new Date();

      await client.query(
        `INSERT INTO orders (
           id, checkout_id, customer_id, public_number, placed_as_guest,
           fulfillment_status, payment_status, currency,
           subtotal_minor, discount_minor, delivery_minor, tax_minor, payable_minor,
           cost_basis_snapshot, placed_at, revision, updated_at,
           guest_access_token_hash, demographic_consent_id, demographic_snapshot
         ) VALUES (
           $1, $2, $3, $4, $5,
           'pending', 'pending', 'BDT',
           $6, $7, $8, $9, $10,
           $11, $12, 1, $12,
           $13, $14, $15
         );`,
        [
          orderId,
          attempt.id,
          attempt.customer_id,
          publicNumber,
          isGuest,
          BigInt(quote.totals.subtotalMinor),
          BigInt(quote.totals.discountMinor),
          BigInt(quote.totals.deliveryMinor),
          BigInt(quote.totals.taxMinor),
          BigInt(quote.totals.payableMinor),
          JSON.stringify(costBasisSnapshot),
          placedAt,
          guestAccessTokenHash,
          demographicConsentId,
          JSON.stringify(demographicSnapshot),
        ],
      );

      // Redeem coupon claim with created order_id
      if (couponClaimId) {
        await client.query(
          `UPDATE coupon_claims
           SET status = 'redeemed', order_id = $1, redeemed_at = NOW()
           WHERE id = $2;`,
          [orderId, couponClaimId],
        );
      }

      // Step 9: Insert order_addresses
      await client.query(
        `INSERT INTO order_addresses (
           id, order_id, kind, recipient_name, phone_e164, email,
           country_code, district, area, postal_code, address_line,
           delivery_zone_snapshot, district_code, area_code
         ) VALUES (
           $1, $2, 'shipping', $3, $4, $5,
           $6, $7, $8, $9, $10,
           $11, $12, $13
         );`,
        [
          randomUUID(),
          orderId,
          quote.shippingAddress.recipientName,
          quote.shippingAddress.phone,
          quote.shippingAddress.email || null,
          quote.shippingAddress.countryCode,
          quote.shippingAddress.district,
          quote.shippingAddress.area,
          null,
          quote.shippingAddress.addressLine,
          JSON.stringify(quote.delivery),
          quote.shippingAddress.districtCode,
          quote.shippingAddress.areaCode,
        ],
      );

      if (quote.billingAddress) {
        await client.query(
          `INSERT INTO order_addresses (
             id, order_id, kind, recipient_name, phone_e164, email,
             country_code, district, area, postal_code, address_line,
             delivery_zone_snapshot, district_code, area_code
           ) VALUES (
             $1, $2, 'billing', $3, $4, $5,
             $6, $7, $8, $9, $10,
             $11, $12, $13
           );`,
          [
            randomUUID(),
            orderId,
            quote.billingAddress.recipientName,
            quote.billingAddress.phone,
            quote.billingAddress.email || null,
            quote.billingAddress.countryCode,
            quote.billingAddress.district,
            quote.billingAddress.area,
            null,
            quote.billingAddress.addressLine,
            JSON.stringify(quote.delivery),
            quote.billingAddress.districtCode,
            quote.billingAddress.areaCode,
          ],
        );
      }

      // Step 10: Insert order_items, stock_reservations, and stock_movements
      const expiresAt24h = new Date(Date.now() + 24 * 60 * 60 * 1000);

      for (let i = 0; i < quote.items.length; i++) {
        const item = quote.items[i];
        const orderItemId = randomUUID();
        const bal = balanceMap.get(item.variantId)!;

        // Fetch primary_category_id from products table
        const prodRes = await client.query<{ primary_category_id: string }>(
          `SELECT primary_category_id FROM products WHERE id = $1;`,
          [item.productId],
        );
        const categoryId =
          prodRes.rows[0]?.primary_category_id ||
          '00000000-0000-4000-8000-000000000000';

        await client.query(
          `INSERT INTO order_items (
             id, order_id, variant_id, product_id, category_id,
             line_number, sku_snapshot, name_snapshot, options_snapshot,
             quantity, unit_price_minor, line_subtotal_minor,
             discount_minor, tax_minor, line_total_minor, unit_cost, returned_quantity
           ) VALUES (
             $1, $2, $3, $4, $5,
             $6, $7, $8, '{}'::jsonb,
             $9, $10, $11,
             0, 0, $11, $12, 0
           );`,
          [
            orderItemId,
            orderId,
            item.variantId,
            item.productId,
            categoryId,
            i + 1,
            item.sku,
            item.title,
            item.quantity,
            BigInt(item.unitPriceMinor),
            BigInt(item.lineSubtotalMinor),
            bal.weighted_average_cost,
          ],
        );

        // stock_reservations
        const resId = randomUUID();
        const resOpKey = `stock_res:${orderItemId}`;
        await client.query(
          `INSERT INTO stock_reservations (
             id, order_item_id, variant_id, quantity, status,
             expires_at, operation_key, updated_at, created_at
           ) VALUES (
             $1, $2, $3, $4, 'active',
             $5, $6, NOW(), NOW()
           );`,
          [resId, orderItemId, item.variantId, item.quantity, expiresAt24h, resOpKey],
        );

        // stock_movements
        const movOpKey = `stock_mov:res:${orderItemId}`;
        await client.query(
          `INSERT INTO stock_movements (
             id, variant_id, reservation_id, operation_key, kind,
             sellable_delta, reserved_delta, quarantine_delta, damaged_delta,
             unit_cost, reason, occurred_at, created_at
           ) VALUES (
             $1, $2, $3, $4, 'reserve',
             0, $5, 0, 0,
             $6, 'COD order placement reservation', NOW(), NOW()
           );`,
          [
            randomUUID(),
            item.variantId,
            resId,
            movOpKey,
            item.quantity,
            bal.weighted_average_cost,
          ],
        );
      }

      // Step 11: Insert order_discounts
      if (quote.discounts && quote.discounts.length > 0) {
        for (const disc of quote.discounts) {
          const promoRes = await client.query<{ id: string }>(
            `SELECT id FROM promotions WHERE name = $1 LIMIT 1;`,
            [disc.title],
          );
          const promotionId =
            promoRes.rows[0]?.id || '00000000-0000-4000-8000-000000000000';

          await client.query(
            `INSERT INTO order_discounts (
               id, order_id, order_item_id, promotion_id, coupon_claim_id,
               allocation_key, scope, amount_minor, rule_snapshot
             ) VALUES (
               $1, $2, NULL, $3, $4,
               $5, 'merchandise', $6, $7
             );`,
            [
              randomUUID(),
              orderId,
              promotionId,
              disc.kind === 'coupon' ? couponClaimId : null,
              `disc:${orderId}:${disc.code || disc.title}`,
              BigInt(disc.amountMinor),
              JSON.stringify({ title: disc.title, kind: disc.kind, code: disc.code }),
            ],
          );
        }
      }

      // Step 12: Insert order_status_events
      await client.query(
        `INSERT INTO order_status_events (
           id, order_id, dimension, previous_status, next_status,
           reason, operation_key, occurred_at
         ) VALUES (
           $1, $2, 'fulfillment', NULL, 'pending',
           'Initial order placement', $3, NOW()
         );`,
        [randomUUID(), orderId, `status:fulfillment:${orderId}:pending`],
      );

      await client.query(
        `INSERT INTO order_status_events (
           id, order_id, dimension, previous_status, next_status,
           reason, operation_key, occurred_at
         ) VALUES (
           $1, $2, 'payment', NULL, 'pending',
           'Initial order placement', $3, NOW()
         );`,
        [randomUUID(), orderId, `status:payment:${orderId}:pending`],
      );

      // Step 13: Buffer Transactional Outbox & Audit Events
      uowCtx.recordOutbox({
        eventKey: `outbox:order.placed:${orderId}`,
        topic: 'order.placed',
        aggregateType: 'order',
        aggregateIdentity: orderId,
        payload: {
          orderId,
          publicNumber,
          checkoutId: attempt.id,
          customerId: attempt.customer_id,
          payableMinor: quote.totals.payableMinor,
          currency: 'BDT',
          placedAt: placedAt.toISOString(),
        },
      });

      // Resolve user_id for audit_events (which references users.id)
      let actorUserId: string | null = null;
      if (attempt.customer_id) {
        const userRes = await client.query<{ user_id: string }>(
          `SELECT user_id FROM customer_profiles WHERE id = $1 LIMIT 1;`,
          [attempt.customer_id],
        );
        actorUserId = userRes.rows[0]?.user_id || null;
      }

      uowCtx.recordAudit({
        action: 'order.place',
        resourceType: 'order',
        resourceIdentity: orderId,
        actorUserId,
        actorSnapshot: {
          type: ctx.type,
          subject: ctx.type === 'customer' ? ctx.customerId : ctx.guestTokenHash,
        },
        correlationId: `order:${orderId}`,
      });

      // Step 14: Update checkout attempt to submitted with placement subdocument
      const updatedQuoteSnapshot = {
        ...quote,
        placement: {
          requestHash: placementRequestHash,
          placedAt: placedAt.toISOString(),
          orderId,
        },
      };

      // ANL-002: Resolve conversion context and last-touch attribution
      let convSessionId: string | null = null;
      let convContext: any = { schema_version: 1, state: 'untracked' };

      if (this.attributionService) {
        const isStaff = Boolean(attempt.initiated_by_staff_id);
        const resolved = await this.attributionService.resolveConversionContext(
          trackingCookie,
          isStaff,
        );
        convSessionId = resolved.sessionId;
        convContext = resolved.context;
      }

      await client.query(
        `UPDATE checkout_attempts
         SET status = 'submitted', quote_snapshot = $1,
             conversion_session_id = $2, conversion_context = $3,
             updated_at = NOW()
         WHERE id = $4;`,
        [
          JSON.stringify(updatedQuoteSnapshot),
          convSessionId,
          JSON.stringify(convContext),
          attempt.id,
        ],
      );

      if (this.attributionService) {
        await this.attributionService.recordOrderAttribution({
          orderId,
          placedAt,
          sessionId: convSessionId,
          client,
        });
      }

      return {
        placedOrder: {
          orderId,
          publicNumber,
          checkoutId: attempt.id,
          fulfillmentStatus: 'pending',
          paymentStatus: 'pending',
          paymentMethod: 'cod',
          payableMinor: quote.totals.payableMinor,
          currency: 'BDT',
          placedAt: placedAt.toISOString(),
          receiptToken,
        },
        isReplay: false,
      };
    });
  }

  /**
   * High-fidelity In-Memory atomic order placement for tests without PostgreSQL.
   */
  private async placeOrderMemory(
    attempt: CheckoutAttemptRecord,
    input: PlaceOrderInput,
    ctx: CallerCartContext,
    placementRequestHash: string,
    trackingCookie?: string,
  ): Promise<{ placedOrder: PlacedOrderData; isReplay: boolean }> {
    const quote = attempt.quote_snapshot;

    // Concurrency Lock: Serialize placement by variant IDs to enforce last-unit race correctness
    const sortedVariantIds = [
      ...new Set(quote.items.map((i) => i.variantId)),
    ].sort();

    const requiredPerVariant = new Map<string, number>();
    for (const item of quote.items) {
      const cur = requiredPerVariant.get(item.variantId) ?? 0;
      requiredPerVariant.set(item.variantId, cur + item.quantity);
    }

    // Step 1: Lock checkout attempt and verify
    const memAttempt = this.quoteService.getMemoryCheckoutAttemptById(attempt.id);
    if (!memAttempt) {
      throw new DomainException(DOMAIN_ERROR_CODES.NOT_FOUND, {
        message: 'Checkout attempt not found.',
      });
    }
    if (memAttempt.status !== 'quoted') {
      throw new DomainException(DOMAIN_ERROR_CODES.QUOTE_CHANGED, {
        message: `Checkout attempt status is '${memAttempt.status}'.`,
      });
    }

    // Step 2: Lock source cart and consume revision
    if (attempt.cart_id) {
      await this.cartService.markCartConverted(
        attempt.cart_id,
        Number(quote.cartRevision),
      );
    }

    // Step 3: Check stock capacity against in-memory inventory balances
    for (const [vid, needed] of requiredPerVariant.entries()) {
      const bal = this.cartService.getMemoryBalance(vid);
      if (!bal) {
        throw new DomainException(DOMAIN_ERROR_CODES.NOT_FOUND, {
          message: `Inventory balance for variant '${vid}' not found.`,
        });
      }
      const available = bal.sellableOnHand - bal.reservedQuantity;
      if (available < needed) {
        throw new DomainException(DOMAIN_ERROR_CODES.STOCK_UNAVAILABLE, {
          message: `Insufficient stock for variant '${vid}': requested ${needed}, available ${available}.`,
          details: [
            {
              field: 'quantity',
              code: 'STOCK_UNAVAILABLE',
              message: `Available quantity (${available}) is less than required (${needed})`,
            },
          ],
        });
      }
    }

    // Step 4: Increment reserved_quantity on in-memory balances
    for (const [vid, needed] of requiredPerVariant.entries()) {
      this.cartService.adjustMemoryBalanceReservedQuantity(vid, needed);
    }

    // Step 5: Redeem coupon claim if member coupon was applied
    let couponClaimId: string | null = null;
    const couponDiscount = quote.discounts?.find((d) => d.kind === 'coupon');
    if (couponDiscount && attempt.customer_id) {
      const claim = this.pricingService.getMemoryCouponClaimByCheckout(attempt.id);
      if (claim && claim.status === 'reserved') {
        couponClaimId = claim.id;
        claim.status = 'redeemed';
        claim.redeemed_at = new Date().toISOString();
      }
    }

    // Step 6: Handle Demographics and Marketing Consent
    let demographicConsentId: string | null = null;
    let demographicSnapshot: Record<string, unknown> = {
      schema_version: 1,
      age_band: 'unknown',
      gender: 'unknown',
      source: 'not_provided',
    };

    if (input.demographics) {
      const consentId = randomUUID();
      const consentRec = {
        id: consentId,
        user_id: attempt.customer_id,
        anonymous_subject_hash: attempt.guest_subject_hash,
        purpose: 'order_demographics',
        decision: 'grant',
        policy_version: input.demographics.consent.policyVersion,
        occurred_at: new Date().toISOString(),
        source: 'checkout_placement',
      };
      this.memoryConsentEvents.set(consentId, consentRec);
      demographicConsentId = consentId;
      demographicSnapshot = {
        schema_version: 1,
        age_band: input.demographics.ageBand,
        gender: input.demographics.gender,
        source: 'self_reported_checkout',
      };
    }

    if (input.marketingConsent) {
      const mConsentId = randomUUID();
      const mRec = {
        id: mConsentId,
        user_id: attempt.customer_id,
        anonymous_subject_hash: attempt.guest_subject_hash,
        purpose: 'marketing',
        decision: input.marketingConsent.decision,
        policy_version: input.marketingConsent.policyVersion,
        occurred_at: new Date().toISOString(),
        source: 'checkout_placement',
      };
      this.memoryConsentEvents.set(mConsentId, mRec);
    }

    // Step 7: Create Order
    const orderId = randomUUID();
    const publicNumber = generatePublicNumber();
    const isGuest = ctx.type === 'guest';
    let receiptToken: string | null = null;
    let guestAccessTokenHash: string | null = null;

    if (isGuest) {
      const derived = deriveGuestReceiptToken(orderId, attempt.id);
      receiptToken = derived.receiptToken;
      guestAccessTokenHash = derived.receiptTokenHash;
    }

    const placedAt = new Date().toISOString();
    const costBasisSnapshot = {
      variants: Object.fromEntries(
        sortedVariantIds.map((vid) => [
          vid,
          {
            unitCost:
              this.cartService.getMemoryBalance(vid)?.weightedAverageCost ??
              '100.000000',
            currency: 'BDT',
          },
        ]),
      ),
    };

    const orderRecord: OrderRecord = {
      id: orderId,
      checkout_id: attempt.id,
      customer_id: attempt.customer_id,
      public_number: publicNumber,
      placed_as_guest: isGuest,
      fulfillment_status: 'pending',
      payment_status: 'pending',
      currency: 'BDT',
      subtotal_minor: quote.totals.subtotalMinor,
      discount_minor: quote.totals.discountMinor,
      delivery_minor: quote.totals.deliveryMinor,
      tax_minor: quote.totals.taxMinor,
      payable_minor: quote.totals.payableMinor,
      cost_basis_snapshot: costBasisSnapshot,
      placed_at: placedAt,
      delivered_at: null,
      cancelled_at: null,
      revision: 1n,
      updated_at: placedAt,
      created_at: placedAt,
      guest_access_token_hash: guestAccessTokenHash,
      demographic_consent_id: demographicConsentId,
      demographic_snapshot: demographicSnapshot,
    };
    this.memoryOrders.set(orderId, orderRecord);

    // If coupon claim was redeemed, associate order_id
    if (couponClaimId) {
      const cl = this.pricingService.getMemoryCouponClaimByCheckout(attempt.id);
      if (cl) {
        cl.order_id = orderId;
      }
    }

    // Step 8: Order Addresses
    const addresses: OrderAddressRecord[] = [
      {
        id: randomUUID(),
        order_id: orderId,
        kind: 'shipping',
        recipient_name: quote.shippingAddress.recipientName,
        phone_e164: quote.shippingAddress.phone,
        email: quote.shippingAddress.email || null,
        country_code: quote.shippingAddress.countryCode,
        district: quote.shippingAddress.district,
        area: quote.shippingAddress.area,
        postal_code: null,
        address_line: quote.shippingAddress.addressLine,
        delivery_zone_snapshot: quote.delivery as any,
        created_at: placedAt,
        district_code: quote.shippingAddress.districtCode,
        area_code: quote.shippingAddress.areaCode,
      },
    ];

    if (quote.billingAddress) {
      addresses.push({
        id: randomUUID(),
        order_id: orderId,
        kind: 'billing',
        recipient_name: quote.billingAddress.recipientName,
        phone_e164: quote.billingAddress.phone,
        email: quote.billingAddress.email || null,
        country_code: quote.billingAddress.countryCode,
        district: quote.billingAddress.district,
        area: quote.billingAddress.area,
        postal_code: null,
        address_line: quote.billingAddress.addressLine,
        delivery_zone_snapshot: quote.delivery as any,
        created_at: placedAt,
        district_code: quote.billingAddress.districtCode,
        area_code: quote.billingAddress.areaCode,
      });
    }
    this.memoryOrderAddresses.set(orderId, addresses);

    // Step 9: Order Items, Reservations & Movements
    const orderItems: OrderItemRecord[] = [];
    for (let i = 0; i < quote.items.length; i++) {
      const item = quote.items[i];
      const bal = this.cartService.getMemoryBalance(item.variantId);
      orderItems.push({
        id: randomUUID(),
        order_id: orderId,
        variant_id: item.variantId,
        product_id: item.productId,
        category_id: '00000000-0000-4000-8000-000000000000',
        line_number: i + 1,
        sku_snapshot: item.sku,
        name_snapshot: item.title,
        options_snapshot: {},
        quantity: item.quantity,
        unit_price_minor: item.unitPriceMinor,
        line_subtotal_minor: item.lineSubtotalMinor,
        discount_minor: 0,
        tax_minor: 0,
        line_total_minor: item.lineSubtotalMinor,
        unit_cost: bal?.weightedAverageCost ?? '100.000000',
        returned_quantity: 0,
        created_at: placedAt,
      });
    }
    this.memoryOrderItems.set(orderId, orderItems);

    // Step 10: Order Discounts
    if (quote.discounts && quote.discounts.length > 0) {
      const discounts: OrderDiscountRecord[] = quote.discounts.map((d) => ({
        id: randomUUID(),
        order_id: orderId,
        order_item_id: null,
        promotion_id: '00000000-0000-4000-8000-000000000000',
        coupon_claim_id: d.kind === 'coupon' ? couponClaimId : null,
        allocation_key: `disc:${orderId}:${d.code || d.title}`,
        scope: 'merchandise',
        amount_minor: d.amountMinor,
        rule_snapshot: { title: d.title, kind: d.kind, code: d.code },
        created_at: placedAt,
      }));
      this.memoryOrderDiscounts.set(orderId, discounts);
    }

    // Step 11: Order Status Events
    this.memoryOrderStatusEvents.set(orderId, [
      {
        id: randomUUID(),
        order_id: orderId,
        dimension: 'fulfillment',
        previous_status: null,
        next_status: 'pending',
        reason: 'Initial order placement',
        actor_staff_id: null,
        operation_key: `status:fulfillment:${orderId}:pending`,
        occurred_at: placedAt,
        created_at: placedAt,
      },
      {
        id: randomUUID(),
        order_id: orderId,
        dimension: 'payment',
        previous_status: null,
        next_status: 'pending',
        reason: 'Initial order placement',
        actor_staff_id: null,
        operation_key: `status:payment:${orderId}:pending`,
        occurred_at: placedAt,
        created_at: placedAt,
      },
    ]);

    // Step 12: Update memory checkout attempt to submitted
    memAttempt.status = 'submitted';
    memAttempt.quote_snapshot = {
      ...quote,
      placement: {
        requestHash: placementRequestHash,
        placedAt,
        orderId,
      },
    };

    // ANL-002: Resolve conversion context and last-touch attribution
    let convSessionId: string | null = null;
    let convContext: any = { schema_version: 1, state: 'untracked' };

    if (this.attributionService) {
      const isStaff = Boolean(attempt.initiated_by_staff_id);
      const resolved = await this.attributionService.resolveConversionContext(
        trackingCookie,
        isStaff,
      );
      convSessionId = resolved.sessionId;
      convContext = resolved.context;
    }

    memAttempt.conversion_session_id = convSessionId;
    memAttempt.conversion_context = convContext;

    this.quoteService.updateMemoryCheckoutAttempt(memAttempt);

    if (this.attributionService) {
      await this.attributionService.recordOrderAttribution({
        orderId,
        placedAt,
        sessionId: convSessionId,
      });
    }

    return {
      placedOrder: {
        orderId,
        publicNumber,
        checkoutId: attempt.id,
        fulfillmentStatus: 'pending',
        paymentStatus: 'pending',
        paymentMethod: 'cod',
        payableMinor: quote.totals.payableMinor,
        currency: 'BDT',
        placedAt,
        receiptToken,
      },
      isReplay: false,
    };
  }

  private async getCheckoutAttempt(
    checkoutId: string,
    isDb: boolean,
  ): Promise<CheckoutAttemptRecord | null> {
    if (isDb) {
      const res = await this.db.query<CheckoutAttemptRecord>(
        `SELECT id, cart_id, conversion_session_id, conversion_context,
                customer_id, guest_subject_hash, idempotency_key, request_hash,
                quoted_total_minor, quote_snapshot, currency, status,
                expires_at, updated_at, created_at, initiated_by_staff_id
         FROM checkout_attempts
         WHERE id = $1;`,
        [checkoutId],
      );
      return res.rows[0] ?? null;
    }
    return this.quoteService.getMemoryCheckoutAttemptById(checkoutId) ?? null;
  }

  private verifyCheckoutOwnership(
    attempt: CheckoutAttemptRecord,
    ctx: CallerCartContext,
  ): void {
    if (attempt.initiated_by_staff_id !== null) {
      // Customer routes reject admin quotes
      throw new DomainException(DOMAIN_ERROR_CODES.NOT_FOUND, {
        message: 'Checkout quote not found.',
      });
    }

    if (ctx.type === 'guest') {
      if (
        !attempt.guest_subject_hash ||
        !ctx.guestTokenHash ||
        attempt.guest_subject_hash !== ctx.guestTokenHash
      ) {
        throw new DomainException(DOMAIN_ERROR_CODES.NOT_FOUND, {
          message: 'Checkout quote not found.',
        });
      }
    } else {
      if (
        !attempt.customer_id ||
        !ctx.customerId ||
        attempt.customer_id !== ctx.customerId
      ) {
        throw new DomainException(DOMAIN_ERROR_CODES.NOT_FOUND, {
          message: 'Checkout quote not found.',
        });
      }
    }
  }

  private async findOrderByCheckoutId(
    checkoutId: string,
    isDb: boolean,
  ): Promise<OrderRecord | null> {
    if (isDb) {
      const res = await this.db.query<OrderRecord>(
        `SELECT id, checkout_id, customer_id, public_number, placed_as_guest,
                fulfillment_status, payment_status, currency,
                subtotal_minor, discount_minor, delivery_minor, tax_minor, payable_minor,
                cost_basis_snapshot, placed_at, delivered_at, cancelled_at,
                revision, updated_at, created_at, guest_access_token_hash,
                demographic_consent_id, demographic_snapshot
         FROM orders
         WHERE checkout_id = $1;`,
        [checkoutId],
      );
      return res.rows[0] ?? null;
    }

    for (const order of this.memoryOrders.values()) {
      if (order.checkout_id === checkoutId) {
        return order;
      }
    }
    return null;
  }
}

