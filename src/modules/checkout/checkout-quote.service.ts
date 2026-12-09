import { Injectable, Logger, Optional } from '@nestjs/common';
import { createHash, randomUUID } from 'node:crypto';
import { DatabaseService } from '../platform/database/database.service.js';
import { DomainException } from '../platform/errors/domain-exception.js';
import { DOMAIN_ERROR_CODES } from '../platform/errors/error-catalog.js';
import { CartService } from './cart.service.js';
import { DeliveryService } from '../fulfillment/delivery.service.js';
import { PricingService } from '../pricing/pricing.service.js';
import type { CallerCartContext } from './cart.types.js';
import type {
  QuoteInput,
  CheckoutAddress,
  QuoteView,
  QuoteItemView,
  QuoteDeliveryView,
  QuoteDiscountView,
  QuoteTotalsView,
  CheckoutAttemptRecord,
} from './checkout.types.js';
import type { PricingLineItem } from '../pricing/pricing.types.js';

function sortKeys(value: unknown): unknown {
  if (value === null || typeof value !== 'object') {
    return value;
  }
  if (Array.isArray(value)) {
    return value.map(sortKeys);
  }
  const sorted: Record<string, unknown> = {};
  for (const key of Object.keys(value as Record<string, unknown>).sort()) {
    sorted[key] = sortKeys((value as Record<string, unknown>)[key]);
  }
  return sorted;
}

export function canonicalizeQuoteInput(input: QuoteInput): string {
  const normAddress = (addr?: CheckoutAddress) => {
    if (!addr) return null;
    return {
      addressLine: addr.addressLine.trim(),
      area: addr.area.trim(),
      areaCode: addr.areaCode.trim(),
      countryCode: addr.countryCode,
      district: addr.district.trim(),
      districtCode: addr.districtCode.trim(),
      email: addr.email?.trim().toLowerCase() || null,
      phone: addr.phone.trim(),
      recipientName: addr.recipientName.trim(),
    };
  };

  const canonicalObj = {
    billingAddress: normAddress(input.billingAddress),
    cartRevision: input.cartRevision !== undefined && input.cartRevision !== null ? String(input.cartRevision) : null,
    directItem: input.directItem
      ? {
          variantId: input.directItem.variantId.toLowerCase(),
          quantity: input.directItem.quantity,
        }
      : null,
    couponCode: input.couponCode?.trim().toUpperCase() || null,
    deliveryMethodCode: input.deliveryMethodCode.trim().toLowerCase(),
    locale: input.locale?.trim().toLowerCase() || 'en',
    paymentMethod: input.paymentMethod,
    shippingAddress: normAddress(input.shippingAddress),
  };

  return JSON.stringify(sortKeys(canonicalObj));
}

export function computeRequestHash(canonicalJson: string): string {
  return createHash('sha256').update(canonicalJson).digest('hex');
}

export function computeQuoteFingerprint(
  totals: QuoteTotalsView,
  delivery: QuoteDeliveryView,
  items: QuoteItemView[],
  shippingAddress: CheckoutAddress,
  cartRevision: string,
): string {
  const payload = {
    cartRevision,
    delivery: {
      amountMinor: delivery.amountMinor,
      methodCode: delivery.methodCode,
      zoneCode: delivery.zoneCode,
    },
    items: items.map((i) => ({
      variantId: i.variantId,
      quantity: i.quantity,
      unitPriceMinor: i.unitPriceMinor,
    })),
    payableMinor: totals.payableMinor,
    shippingAddress: {
      districtCode: shippingAddress.districtCode,
      areaCode: shippingAddress.areaCode,
    },
    subtotalMinor: totals.subtotalMinor,
  };
  const str = JSON.stringify(sortKeys(payload));
  return `sha256:${createHash('sha256').update(str).digest('hex')}`;
}

@Injectable()
export class CheckoutQuoteService {
  private readonly logger = new Logger(CheckoutQuoteService.name);

  // In-memory fallback for isolated testing
  private readonly memoryCheckoutAttempts = new Map<
    string,
    CheckoutAttemptRecord
  >();

  constructor(
    private readonly db: DatabaseService,
    private readonly cartService: CartService,
    @Optional() private readonly deliveryService?: DeliveryService,
    @Optional() private readonly pricingService?: PricingService,
  ) {}

  /**
   * Resets in-memory stores for isolated tests.
   */
  public resetMemoryStore(): void {
    this.memoryCheckoutAttempts.clear();
  }

  /**
   * Seeds an attempt into in-memory store for unit/integration testing.
   */
  public seedMemoryAttempt(attempt: CheckoutAttemptRecord): void {
    this.memoryCheckoutAttempts.set(attempt.idempotency_key, attempt);
  }

  /**
   * POST /checkout/quotes
   * Creates an immutable authoritative quote or replays an existing identical quote.
   * Zero reservation rule: No stock decrement, no coupon usage consumption.
   */
  public async createQuote(
    ctx: CallerCartContext,
    idempotencyKey: string,
    input: QuoteInput,
  ): Promise<{ quote: QuoteView; isReplay: boolean }> {
    const isDb = this.db.isConfigured();
    const canonicalJson = canonicalizeQuoteInput(input);
    const requestHash = computeRequestHash(canonicalJson);

    // 1. Check existing attempt by idempotency_key (ADR-007)
    const existing = await this.findAttemptByIdempotencyKey(
      idempotencyKey,
      isDb,
    );
    if (existing) {
      // Check ownership
      const isOwner =
        (ctx.type === 'customer' &&
          ctx.customerId &&
          existing.customer_id === ctx.customerId) ||
        (ctx.type === 'guest' &&
          ctx.guestTokenHash &&
          existing.guest_subject_hash === ctx.guestTokenHash);

      if (!isOwner) {
        // ADR-007: another owner -> 404 rather than existence leakage
        throw new DomainException(DOMAIN_ERROR_CODES.NOT_FOUND, {
          message: 'Quote not found.',
        });
      }

      // Check request digest match
      if (existing.request_hash !== requestHash) {
        throw new DomainException(DOMAIN_ERROR_CODES.IDEMPOTENCY_CONFLICT, {
          message:
            'A request with this idempotency key already exists with different payload.',
        });
      }

      // Replay existing quote
      const snapshot =
        typeof existing.quote_snapshot === 'string'
          ? JSON.parse(existing.quote_snapshot)
          : existing.quote_snapshot;
      return { quote: snapshot, isReplay: true };
    }

    // 2. Resolve caller active cart (guards against converted or merged carts)
    const cart = await this.cartService.resolveCartForQuote(ctx);

    // 3. Validate cart state & quoted revision (ADR-007, API §6.2)
    await this.cartService.assertCartEligibleForCheckout(
      cart.id,
      Number(input.cartRevision),
    );

    // 4. Get current authoritative cart projection
    const cartView = await this.cartService.getCartView(
      cart.id,
      ctx.customerId,
    );
    if (cartView.items.length === 0) {
      throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
        message: 'Cart is empty. Cannot checkout an empty cart.',
        details: [
          {
            field: 'cart',
            code: 'CART_EMPTY',
            message: 'Cart contains no items.',
          },
        ],
      });
    }

    // 5. Authoritative Delivery Calculation
    let deliveryOption: QuoteDeliveryView = {
      methodCode: input.deliveryMethodCode,
      zoneCode: 'standard-zone',
      amountMinor: '6000', // Default standard 60 BDT if fulfillment service is unconfigured
    };

    if (this.deliveryService) {
      const deliveryItems = cartView.items.map((i) => ({
        variantId: i.variantId,
        quantity: i.quantity,
      }));

      const options = await this.deliveryService.discoverDeliveryOptions({
        shippingAddress: input.shippingAddress,
        items: deliveryItems,
      });

      const matched = options.find(
        (o) =>
          o.methodCode.toLowerCase() === input.deliveryMethodCode.toLowerCase(),
      );

      if (!matched) {
        throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
          message: `Delivery method "${input.deliveryMethodCode}" is not available for the destination address.`,
          details: [
            {
              field: 'deliveryMethodCode',
              code: 'DELIVERY_UNAVAILABLE',
              message:
                'No active delivery rate for this method and destination.',
            },
          ],
        });
      }

      deliveryOption = {
        methodCode: matched.methodCode,
        zoneCode: matched.zoneCode,
        amountMinor: String(matched.estimatedAmountMinor),
      };
    }

    // 6. Pricing & Discounts Calculation (Zero Reservation)
    let subtotalBigInt = 0n;
    const pricingLines: PricingLineItem[] = [];

    const quoteItems: QuoteItemView[] = cartView.items.map((item, idx) => {
      const lineSubtotal = BigInt(item.unitPriceMinor) * BigInt(item.quantity);
      subtotalBigInt += lineSubtotal;

      pricingLines.push({
        id: item.variantId,
        lineNumber: idx + 1,
        variantId: item.variantId,
        productId: item.productId,
        categoryId: item.categoryId ?? 'root',
        unitPriceMinor: item.unitPriceMinor,
        quantity: item.quantity,
      });

      return {
        variantId: item.variantId,
        productId: item.productId,
        title: item.title,
        sku: item.sku,
        quantity: item.quantity,
        unitPriceMinor: item.unitPriceMinor,
        lineSubtotalMinor: lineSubtotal.toString(),
      };
    });

    const discounts: QuoteDiscountView[] = [];
    let autoDiscountBigInt = 0n;

    if (this.pricingService && pricingLines.length > 0) {
      try {
        const autoResult =
          await this.pricingService.calculateAutomaticDiscounts(pricingLines, {
            customerId: ctx.customerId ?? null,
          });
        for (const promo of autoResult.appliedPromotions) {
          const amt = BigInt(promo.discountMinor);
          autoDiscountBigInt += amt;
          discounts.push({
            code: undefined,
            title: promo.name,
            amountMinor: amt.toString(),
            kind: 'automatic',
          });
        }
      } catch (err) {
        this.logger.warn(
          `Could not compute automatic discounts: ${(err as Error).message}`,
        );
      }
    }

    let couponDiscountBigInt = 0n;
    if (input.couponCode) {
      if (ctx.type !== 'customer' || !ctx.customerId) {
        throw new DomainException(DOMAIN_ERROR_CODES.CUSTOMER_REQUIRED, {
          message:
            'A registered customer account is required to apply coupon discounts.',
        });
      }

      if (this.pricingService) {
        const merchandiseAfterAuto = subtotalBigInt - autoDiscountBigInt;
        const couponResult = await this.pricingService.evaluateMemberCoupon(
          input.couponCode,
          ctx.customerId,
          merchandiseAfterAuto > 0n ? merchandiseAfterAuto : 0n,
          pricingLines,
        );

        if (couponResult && couponResult.discountMinor) {
          couponDiscountBigInt = BigInt(couponResult.discountMinor);
          discounts.push({
            code: input.couponCode.toUpperCase(),
            title: couponResult.promotion?.name ?? 'Member Coupon',
            amountMinor: couponDiscountBigInt.toString(),
            kind: 'coupon',
          });
        }
      }
    }

    // 7. Authoritative Totals
    let totalDiscountBigInt = autoDiscountBigInt + couponDiscountBigInt;
    if (totalDiscountBigInt > subtotalBigInt) {
      totalDiscountBigInt = subtotalBigInt;
    }

    const deliveryAmountBigInt = BigInt(deliveryOption.amountMinor);
    const taxBigInt = 0n; // Launch software default tax 0 (ADR-008)
    const payableBigInt =
      subtotalBigInt - totalDiscountBigInt + deliveryAmountBigInt + taxBigInt;

    const totals: QuoteTotalsView = {
      subtotalMinor: subtotalBigInt.toString(),
      discountMinor: totalDiscountBigInt.toString(),
      deliveryMinor: deliveryOption.amountMinor,
      taxMinor: '0',
      payableMinor: payableBigInt > 0n ? payableBigInt.toString() : '0',
    };

    // 8. Build QuoteView & Fingerprint
    const checkoutId = randomUUID();
    const expiresAt = new Date(Date.now() + 10 * 60 * 1000).toISOString(); // 10 minutes TTL
    const quoteFingerprint = computeQuoteFingerprint(
      totals,
      deliveryOption,
      quoteItems,
      input.shippingAddress,
      String(cart.revision),
    );

    const quote: QuoteView = {
      checkoutId,
      quoteFingerprint,
      expiresAt,
      cartRevision: String(cart.revision),
      currency: 'BDT',
      items: quoteItems,
      shippingAddress: input.shippingAddress,
      billingAddress: input.billingAddress,
      delivery: deliveryOption,
      discounts,
      totals,
      warnings: cartView.warnings,
      paymentMethod: 'cod',
      status: 'quoted',
    };

    // 9. Persist into checkout_attempts
    const record: CheckoutAttemptRecord = {
      id: checkoutId,
      cart_id: cart.id,
      conversion_session_id: null,
      conversion_context: { schema_version: 1, state: 'untracked' },
      customer_id: ctx.type === 'customer' ? (ctx.customerId ?? null) : null,
      guest_subject_hash:
        ctx.type === 'guest' ? (ctx.guestTokenHash ?? null) : null,
      idempotency_key: idempotencyKey,
      request_hash: requestHash,
      quoted_total_minor: totals.payableMinor,
      quote_snapshot: quote,
      currency: 'BDT',
      status: 'quoted',
      expires_at: expiresAt,
      updated_at: new Date().toISOString(),
      created_at: new Date().toISOString(),
      initiated_by_staff_id: null,
    };

    if (isDb) {
      await this.db.query(
        `INSERT INTO checkout_attempts (
           id, cart_id, conversion_session_id, conversion_context,
           customer_id, guest_subject_hash, idempotency_key, request_hash,
           quoted_total_minor, quote_snapshot, currency, status,
           expires_at, updated_at, created_at, initiated_by_staff_id
         ) VALUES (
           $1, $2, $3, $4,
           $5, $6, $7, $8,
           $9, $10, $11, $12,
           $13, $14, $15, $16
         );`,
        [
          record.id,
          record.cart_id,
          record.conversion_session_id,
          JSON.stringify(record.conversion_context),
          record.customer_id,
          record.guest_subject_hash,
          record.idempotency_key,
          record.request_hash,
          record.quoted_total_minor,
          JSON.stringify(record.quote_snapshot),
          record.currency,
          record.status,
          record.expires_at,
          record.updated_at,
          record.created_at,
          record.initiated_by_staff_id,
        ],
      );
    } else {
      this.memoryCheckoutAttempts.set(idempotencyKey, record);
    }

    return { quote, isReplay: false };
  }

  /**
   * GET /checkout/quotes/:checkoutId
   * Private read bound to owning customer or guest capability.
   * Cross-shopper access returns 404 NOT_FOUND. Expired quotes return 410 QUOTE_EXPIRED.
   */
  public async getQuoteById(
    checkoutId: string,
    ctx: CallerCartContext,
  ): Promise<QuoteView> {
    const isDb = this.db.isConfigured();
    let record: CheckoutAttemptRecord | undefined;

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
      record = res.rows[0];
    } else {
      for (const attempt of this.memoryCheckoutAttempts.values()) {
        if (attempt.id === checkoutId) {
          record = attempt;
          break;
        }
      }
    }

    if (!record) {
      throw new DomainException(DOMAIN_ERROR_CODES.NOT_FOUND, {
        message: 'Quote not found.',
      });
    }

    // Ownership verification
    const isOwner =
      (ctx.type === 'customer' &&
        ctx.customerId &&
        record.customer_id === ctx.customerId) ||
      (ctx.type === 'guest' &&
        ctx.guestTokenHash &&
        record.guest_subject_hash === ctx.guestTokenHash);

    if (!isOwner || record.initiated_by_staff_id !== null) {
      // Prevent existence leak and reject staff quotes on customer route
      throw new DomainException(DOMAIN_ERROR_CODES.NOT_FOUND, {
        message: 'Quote not found.',
      });
    }

    // After an account claim or explicit revocation, the old guest context cannot retrieve private quote/order data
    if (record.status === 'submitted' && ctx.type === 'guest') {
      const isClaimed = await this.checkIfOrderClaimed(record.id, isDb);
      if (isClaimed) {
        throw new DomainException(DOMAIN_ERROR_CODES.NOT_FOUND, {
          message: 'Quote not found.',
        });
      }
    }

    // Expiry check
    if (new Date(record.expires_at) < new Date()) {
      throw new DomainException(DOMAIN_ERROR_CODES.QUOTE_EXPIRED, {
        message: 'The checkout quote has expired. Please recalculate totals.',
      });
    }

    const snapshot =
      typeof record.quote_snapshot === 'string'
        ? JSON.parse(record.quote_snapshot)
        : record.quote_snapshot;
    return snapshot;
  }

  public getMemoryCheckoutAttemptById(
    id: string,
  ): CheckoutAttemptRecord | undefined {
    for (const attempt of this.memoryCheckoutAttempts.values()) {
      if (attempt.id === id) {
        return attempt;
      }
    }
    return undefined;
  }

  public getMemoryCheckoutAttempt(
    id: string,
  ): CheckoutAttemptRecord | undefined {
    return this.getMemoryCheckoutAttemptById(id);
  }

  public updateMemoryCheckoutAttempt(attempt: CheckoutAttemptRecord): void {
    this.memoryCheckoutAttempts.set(attempt.idempotency_key, attempt);
  }

  private orderClaimedCheckFn?: (checkoutId: string) => boolean;

  public setOrderClaimedCheckFn(fn: (checkoutId: string) => boolean): void {
    this.orderClaimedCheckFn = fn;
  }

  private async checkIfOrderClaimed(
    checkoutId: string,
    isDb: boolean,
  ): Promise<boolean> {
    if (isDb) {
      const res = await this.db.query<{
        customer_id: string | null;
        guest_access_token_hash: string | null;
      }>(
        `SELECT customer_id, guest_access_token_hash FROM orders WHERE checkout_id = $1;`,
        [checkoutId],
      );
      if (res.rows.length > 0) {
        const order = res.rows[0];
        return (
          order.customer_id !== null && order.guest_access_token_hash === null
        );
      }
      return false;
    }
    return this.orderClaimedCheckFn?.(checkoutId) ?? false;
  }

  private async findAttemptByIdempotencyKey(
    key: string,
    isDb: boolean,
  ): Promise<CheckoutAttemptRecord | null> {
    if (isDb) {
      const res = await this.db.query<CheckoutAttemptRecord>(
        `SELECT id, cart_id, conversion_session_id, conversion_context,
                customer_id, guest_subject_hash, idempotency_key, request_hash,
                quoted_total_minor, quote_snapshot, currency, status,
                expires_at, updated_at, created_at, initiated_by_staff_id
         FROM checkout_attempts
         WHERE idempotency_key = $1;`,
        [key],
      );
      return res.rows[0] ?? null;
    }
    return this.memoryCheckoutAttempts.get(key) ?? null;
  }
}
