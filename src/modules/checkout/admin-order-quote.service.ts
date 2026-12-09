import { Injectable, Logger, Optional } from '@nestjs/common';
import { randomUUID, createHash } from 'node:crypto';
import { DatabaseService } from '../platform/database/database.service.js';
import { UnitOfWorkService } from '../platform/command/unit-of-work.service.js';
import { DomainException } from '../platform/errors/domain-exception.js';
import { DOMAIN_ERROR_CODES } from '../platform/errors/error-catalog.js';
import { CartService } from './cart.service.js';
import {
  CheckoutQuoteService,
  computeQuoteFingerprint,
} from './checkout-quote.service.js';
import {
  CheckoutPlacementService,
  generatePublicNumber,
  deriveGuestReceiptToken,
} from './checkout-placement.service.js';
import { DeliveryService } from '../fulfillment/delivery.service.js';
import { PricingService } from '../pricing/pricing.service.js';
import type { EffectiveStaffAuthority } from '../identity/identity.types.js';
import type {
  AdminQuoteInput,
  AdminPlaceOrderInput,
  QuoteView,
  QuoteTotalsView,
  QuoteDeliveryView,
  QuoteDiscountView,
  QuoteItemView,
  CheckoutAddress,
  CheckoutAttemptRecord,
  PlacedOrderData,
  OrderRecord,
  OrderItemRecord,
  OrderAddressRecord,
  OrderStatusEventRecord,
} from './checkout.types.js';
import type { PricingLineItem } from '../pricing/pricing.types.js';
import { ReturnsService } from '../returns/returns.service.js';
import { AttributionService } from '../analytics/attribution.service.js';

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

export function canonicalizeAdminQuoteInput(
  input: AdminQuoteInput,
  staffId: string,
  subject: string,
): string {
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
    deliveryMethodCode: input.deliveryMethodCode.trim().toLowerCase(),
    items: input.items
      .map((i) => ({ variantId: i.variantId, quantity: i.quantity }))
      .sort((a, b) => a.variantId.localeCompare(b.variantId)),
    locale: input.locale?.trim().toLowerCase() || 'en',
    paymentMethod: input.paymentMethod,
    replacementForReturnId: input.replacementForReturnId || null,
    shippingAddress: normAddress(input.shippingAddress),
    staffId,
    subject,
  };

  return JSON.stringify(sortKeys(canonicalObj));
}

export function computeAdminQuoteRequestHash(canonicalJson: string): string {
  return createHash('sha256').update(canonicalJson).digest('hex');
}

export function canonicalizeAdminPlaceOrderInput(
  input: AdminPlaceOrderInput,
): string {
  const canonicalObj = {
    acceptedTermsVersion: input.acceptedTermsVersion.trim(),
    quoteFingerprint: input.quoteFingerprint.trim(),
  };
  return JSON.stringify(sortKeys(canonicalObj));
}

export function computeAdminPlacementRequestHash(
  canonicalJson: string,
): string {
  return createHash('sha256').update(canonicalJson).digest('hex');
}

@Injectable()
export class AdminOrderQuoteService {
  private readonly logger = new Logger(AdminOrderQuoteService.name);

  // In-memory locks to enforce last-unit race condition correctness
  private readonly variantLocks = new Map<string, Promise<void>>();

  // In-memory returns replacement link store
  private readonly replacementLinks = new Map<string, string>();

  constructor(
    private readonly db: DatabaseService,
    private readonly uow: UnitOfWorkService,
    private readonly cartService: CartService,
    private readonly quoteService: CheckoutQuoteService,
    private readonly placementService: CheckoutPlacementService,
    @Optional() private readonly deliveryService?: DeliveryService,
    @Optional() private readonly pricingService?: PricingService,
    @Optional() private readonly returnsService?: ReturnsService,
    @Optional() private readonly attributionService?: AttributionService,
  ) {}

  public getReplacementOrderLink(returnId: string): string | undefined {
    return this.replacementLinks.get(returnId);
  }

  public resetMemoryStore(): void {
    this.replacementLinks.clear();
    this.variantLocks.clear();
  }

  /**
   * POST /admin/orders/quotes
   * Creates staff-owned manual/exchange quote without shopper impersonation.
   * Access: S:orders.create, K.
   * Conforms to API SPECIFICATION.md § 11.1.
   */
  public async createAdminQuote(
    staffAuthority: EffectiveStaffAuthority,
    idempotencyKey: string,
    input: AdminQuoteInput,
  ): Promise<{ quote: QuoteView; isReplay: boolean }> {
    const isDb = this.db.isConfigured();

    // 1. Permissions verification
    if (!staffAuthority.hasPermission('orders.create')) {
      throw new DomainException(DOMAIN_ERROR_CODES.PERMISSION_DENIED, {
        message: 'Staff caller lacks orders.create permission.',
      });
    }

    if (input.customerId && !staffAuthority.hasPermission('customers.view')) {
      throw new DomainException(DOMAIN_ERROR_CODES.PERMISSION_DENIED, {
        message:
          'Staff caller requires customers.view permission to link a registered customer.',
      });
    }

    // 2. Subject resolution (customer_id XOR scoped guest_subject_hash)
    let customerId: string | null = null;
    let guestSubjectHash: string | null = null;
    let subjectKey: string;

    if (input.customerId) {
      customerId = input.customerId;
      subjectKey = customerId;
    } else {
      guestSubjectHash = createHash('sha256')
        .update(
          `admin_guest:${staffAuthority.staffId}:${input.shippingAddress.phone}`,
        )
        .digest('hex');
      subjectKey = guestSubjectHash;
    }

    // 3. Compute canonical request hash
    const canonicalJson = canonicalizeAdminQuoteInput(
      input,
      staffAuthority.staffId,
      subjectKey,
    );
    const requestHash = computeAdminQuoteRequestHash(canonicalJson);

    // 4. Check existing attempt by idempotency_key (ADR-007)
    const existing = await this.findAttemptByIdempotencyKey(
      idempotencyKey,
      isDb,
    );
    if (existing) {
      // Must be same initiating staff member
      if (existing.initiated_by_staff_id !== staffAuthority.staffId) {
        throw new DomainException(DOMAIN_ERROR_CODES.NOT_FOUND, {
          message: 'Quote not found.',
        });
      }

      if (existing.request_hash !== requestHash) {
        throw new DomainException(DOMAIN_ERROR_CODES.IDEMPOTENCY_CONFLICT, {
          message:
            'A request with this idempotency key already exists with different payload.',
        });
      }

      const snapshot =
        typeof existing.quote_snapshot === 'string'
          ? JSON.parse(existing.quote_snapshot)
          : existing.quote_snapshot;
      return { quote: snapshot, isReplay: true };
    }

    // 4b. Validate exchange return linkage if replacementForReturnId is specified
    if (input.replacementForReturnId && this.returnsService) {
      await this.returnsService.validateReplacementQuoteLinkage(
        input.replacementForReturnId,
        customerId,
        guestSubjectHash,
        staffAuthority,
      );
    }

    // 5. Authoritative Items Resolution & Validation
    const quoteItems = await this.resolveAndValidateItems(input.items, isDb);

    // 6. Authoritative Delivery Calculation
    let deliveryOption: QuoteDeliveryView = {
      methodCode: input.deliveryMethodCode,
      zoneCode: 'standard-zone',
      amountMinor: '6000', // Standard 60 BDT default
    };

    if (this.deliveryService) {
      const deliveryItems = quoteItems.map((i) => ({
        variantId: i.variantId,
        quantity: i.quantity,
      }));

      const options = await this.deliveryService.discoverDeliveryOptions({
        shippingAddress: input.shippingAddress,
        items: deliveryItems,
      });

      const matched = options.find(
        (o) => o.methodCode === input.deliveryMethodCode,
      );
      if (!matched) {
        throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
          message: `Delivery method "${input.deliveryMethodCode}" is unavailable for this destination.`,
          details: [
            {
              field: 'deliveryMethodCode',
              code: 'DELIVERY_UNAVAILABLE',
              message: `Delivery method "${input.deliveryMethodCode}" is unavailable for this destination.`,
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

    // 7. Authoritative Pricing Calculation (Zero Reservation)
    let subtotalBigInt = 0n;
    const pricingLines: PricingLineItem[] = [];

    for (let idx = 0; idx < quoteItems.length; idx++) {
      const item = quoteItems[idx];
      subtotalBigInt += BigInt(item.lineSubtotalMinor);

      pricingLines.push({
        id: item.variantId,
        lineNumber: idx + 1,
        variantId: item.variantId,
        productId: item.productId,
        categoryId: 'root',
        unitPriceMinor: item.unitPriceMinor,
        quantity: item.quantity,
      });
    }

    let calculatedDiscountMinor = 0n;
    let appliedDiscounts: QuoteDiscountView[] = [];
    if (this.pricingService) {
      // Manual/exchange orders do not apply member coupons
      const pricingResult =
        await this.pricingService.calculateAutomaticDiscounts(pricingLines, {
          customerId: customerId ?? undefined,
        });
      calculatedDiscountMinor = BigInt(pricingResult.discountMinor);
      appliedDiscounts = (pricingResult.appliedPromotions ?? []).map((p) => ({
        title: p.name,
        amountMinor: p.discountMinor,
        kind: 'automatic' as const,
      }));
    }

    const subtotalMinor = subtotalBigInt.toString();
    const discountMinor = calculatedDiscountMinor.toString();
    const deliveryMinor = deliveryOption.amountMinor;
    const taxMinor = '0';
    const payableMinor = (
      subtotalBigInt -
      calculatedDiscountMinor +
      BigInt(deliveryMinor) +
      BigInt(taxMinor)
    ).toString();

    const totalsView: QuoteTotalsView = {
      subtotalMinor,
      discountMinor,
      deliveryMinor,
      taxMinor,
      payableMinor,
    };

    // 8. Quote Fingerprint Calculation
    const quoteFingerprint = computeQuoteFingerprint(
      totalsView,
      deliveryOption,
      quoteItems,
      input.shippingAddress,
      '0', // Zero revision placeholder for cartless quote
    );

    const expiresAt = new Date(Date.now() + 10 * 60 * 1000).toISOString();
    const checkoutId = randomUUID();

    const quoteView: QuoteView & { replacementForReturnId?: string } = {
      checkoutId,
      quoteFingerprint,
      expiresAt,
      cartRevision: '0',
      currency: 'BDT',
      items: quoteItems,
      shippingAddress: input.shippingAddress,
      billingAddress: input.billingAddress,
      delivery: deliveryOption,
      discounts: appliedDiscounts,
      totals: totalsView,
      warnings: [],
      paymentMethod: 'cod',
      status: 'quoted',
      ...(input.replacementForReturnId
        ? { replacementForReturnId: input.replacementForReturnId }
        : {}),
    };

    // 9. Persist checkout attempt
    const record: CheckoutAttemptRecord = {
      id: checkoutId,
      cart_id: null,
      conversion_session_id: null,
      conversion_context: { schema_version: 1, state: 'untracked' },
      customer_id: customerId,
      guest_subject_hash: guestSubjectHash,
      idempotency_key: idempotencyKey,
      request_hash: requestHash,
      quoted_total_minor: payableMinor,
      quote_snapshot: quoteView,
      currency: 'BDT',
      status: 'quoted',
      expires_at: expiresAt,
      updated_at: new Date().toISOString(),
      created_at: new Date().toISOString(),
      initiated_by_staff_id: staffAuthority.staffId,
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
      this.quoteService.seedMemoryAttempt(record);
    }

    return { quote: quoteView, isReplay: false };
  }

  /**
   * GET /admin/orders/quotes/:checkoutId
   * Retrieves pending quote for the initiating staff member.
   * Access: S:orders.create.
   */
  public async getAdminQuote(
    staffAuthority: EffectiveStaffAuthority,
    checkoutId: string,
  ): Promise<QuoteView> {
    const isDb = this.db.isConfigured();

    if (!staffAuthority.hasPermission('orders.create')) {
      throw new DomainException(DOMAIN_ERROR_CODES.PERMISSION_DENIED, {
        message: 'Staff caller lacks orders.create permission.',
      });
    }

    const attempt = await this.getCheckoutAttempt(checkoutId, isDb);
    if (!attempt || attempt.initiated_by_staff_id === null) {
      throw new DomainException(DOMAIN_ERROR_CODES.NOT_FOUND, {
        message: 'Quote not found.',
      });
    }

    // Only the initiating staff member can view
    if (attempt.initiated_by_staff_id !== staffAuthority.staffId) {
      throw new DomainException(DOMAIN_ERROR_CODES.NOT_FOUND, {
        message: 'Quote not found.',
      });
    }

    // If quote is linked to a customer, staff requires customers.view
    if (
      attempt.customer_id &&
      !staffAuthority.hasPermission('customers.view')
    ) {
      throw new DomainException(DOMAIN_ERROR_CODES.PERMISSION_DENIED, {
        message:
          'Staff caller requires customers.view permission to read customer quote.',
      });
    }

    // Expired check (if unsubmitted)
    if (
      attempt.status !== 'submitted' &&
      new Date(attempt.expires_at).getTime() < Date.now()
    ) {
      throw new DomainException(DOMAIN_ERROR_CODES.QUOTE_EXPIRED, {
        message: 'The checkout quote has expired. Please recalculate totals.',
      });
    }

    const snapshot =
      typeof attempt.quote_snapshot === 'string'
        ? JSON.parse(attempt.quote_snapshot)
        : attempt.quote_snapshot;
    return snapshot;
  }

  /**
   * POST /admin/orders/quotes/:checkoutId/place
   * Places an admin quote atomically.
   * Access: S:orders.create, K.
   */
  public async placeAdminOrder(
    staffAuthority: EffectiveStaffAuthority,
    checkoutId: string,
    idempotencyKey: string,
    input: AdminPlaceOrderInput,
  ): Promise<{ placedOrder: PlacedOrderData; isReplay: boolean }> {
    const isDb = this.db.isConfigured();

    // 1. Live permissions check
    if (!staffAuthority.hasPermission('orders.create')) {
      throw new DomainException(DOMAIN_ERROR_CODES.PERMISSION_DENIED, {
        message: 'Staff caller lacks orders.create permission.',
      });
    }

    // 2. Fetch checkout attempt
    const attempt = await this.getCheckoutAttempt(checkoutId, isDb);
    if (!attempt || attempt.initiated_by_staff_id === null) {
      throw new DomainException(DOMAIN_ERROR_CODES.NOT_FOUND, {
        message: 'Checkout quote not found.',
      });
    }

    // 3. Same initiating staff requirement
    if (attempt.initiated_by_staff_id !== staffAuthority.staffId) {
      throw new DomainException(DOMAIN_ERROR_CODES.NOT_FOUND, {
        message: 'Checkout quote not found.',
      });
    }

    // 4. Live customers.view check if linked to a registered customer
    if (
      attempt.customer_id &&
      !staffAuthority.hasPermission('customers.view')
    ) {
      throw new DomainException(DOMAIN_ERROR_CODES.PERMISSION_DENIED, {
        message:
          'Staff caller requires customers.view permission to place customer order.',
      });
    }

    // 5. Canonical placement request hash
    const canonicalPlacementJson = canonicalizeAdminPlaceOrderInput(input);
    const placementRequestHash = computeAdminPlacementRequestHash(
      canonicalPlacementJson,
    );

    // 6. Resolve Idempotent Replay FIRST (ADR-007)
    if (attempt.status === 'submitted') {
      const placementSnapshot = (attempt.quote_snapshot as any)?.placement;
      const storedHash = placementSnapshot?.requestHash;

      if (!storedHash || storedHash !== placementRequestHash) {
        throw new DomainException(DOMAIN_ERROR_CODES.IDEMPOTENCY_CONFLICT, {
          message:
            'A request with this idempotency key already exists with different payload.',
        });
      }

      // Replay existing placed order
      const existingOrder = await this.findOrderByCheckoutId(checkoutId, isDb);
      if (!existingOrder) {
        throw new DomainException(DOMAIN_ERROR_CODES.INTERNAL_ERROR, {
          message: 'Submitted order could not be found for checkout attempt.',
        });
      }

      let receiptToken: string | null = null;
      if (
        existingOrder.placed_as_guest &&
        existingOrder.guest_access_token_hash
      ) {
        const candidate = deriveGuestReceiptToken(
          existingOrder.id,
          existingOrder.checkout_id,
        );
        if (
          candidate.receiptTokenHash === existingOrder.guest_access_token_hash
        ) {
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

    // 7. Expiry & Quote Fingerprint check
    if (new Date(attempt.expires_at).getTime() <= Date.now()) {
      throw new DomainException(DOMAIN_ERROR_CODES.QUOTE_EXPIRED, {
        message: 'Checkout quote has expired. Please recalculate totals.',
      });
    }

    const quote = (
      typeof attempt.quote_snapshot === 'string'
        ? JSON.parse(attempt.quote_snapshot)
        : attempt.quote_snapshot
    ) as QuoteView;

    if (quote.quoteFingerprint !== input.quoteFingerprint) {
      throw new DomainException(DOMAIN_ERROR_CODES.QUOTE_CHANGED, {
        message:
          'Prices or conditions have changed since quote was created. Please obtain a fresh quote.',
      });
    }

    // 8. Atomic placement execution
    if (isDb) {
      return this.placeAdminOrderDb(
        attempt,
        quote,
        staffAuthority,
        placementRequestHash,
      );
    }
    return this.placeAdminOrderMemory(
      attempt,
      quote,
      staffAuthority,
      placementRequestHash,
    );
  }

  /**
   * PostgreSQL atomic transaction placement
   */
  private async placeAdminOrderDb(
    attempt: CheckoutAttemptRecord,
    quote: QuoteView,
    staffAuthority: EffectiveStaffAuthority,
    placementRequestHash: string,
  ): Promise<{ placedOrder: PlacedOrderData; isReplay: boolean }> {
    return this.uow.execute(async (ctx) => {
      const client = ctx.client;

      // Lock checkout attempt
      const attemptRes = await client.query<CheckoutAttemptRecord>(
        `SELECT id, status, quote_snapshot FROM checkout_attempts WHERE id = $1 FOR UPDATE;`,
        [attempt.id],
      );
      if (attemptRes.rows[0].status === 'submitted') {
        throw new DomainException(DOMAIN_ERROR_CODES.IDEMPOTENCY_CONFLICT, {
          message: 'This checkout attempt has already been submitted.',
        });
      }

      // Collect required quantities
      const requiredQtyMap = new Map<string, number>();
      for (const item of quote.items) {
        const cur = requiredQtyMap.get(item.variantId) ?? 0;
        requiredQtyMap.set(item.variantId, cur + item.quantity);
      }
      const sortedVariantIds = Array.from(requiredQtyMap.keys()).sort();

      // Lock inventory balances in ascending UUID order
      const balanceRes = await client.query<{
        id: string;
        variant_id: string;
        sellable_on_hand: number;
        reserved_quantity: number;
        weighted_average_cost: string;
      }>(
        `SELECT id, variant_id, sellable_on_hand, reserved_quantity, weighted_average_cost
         FROM inventory_balances
         WHERE variant_id = ANY($1)
         ORDER BY id ASC
         FOR UPDATE;`,
        [sortedVariantIds],
      );

      const balanceMap = new Map<string, (typeof balanceRes.rows)[0]>();
      for (const b of balanceRes.rows) {
        balanceMap.set(b.variant_id, b);
      }

      // Check available stock
      for (const [vid, reqQty] of requiredQtyMap.entries()) {
        const bal = balanceMap.get(vid);
        if (!bal) {
          throw new DomainException(DOMAIN_ERROR_CODES.STOCK_UNAVAILABLE, {
            message: `Inventory balance record not found for variant ${vid}.`,
          });
        }
        const available =
          Number(bal.sellable_on_hand) - Number(bal.reserved_quantity);
        if (available < reqQty) {
          throw new DomainException(DOMAIN_ERROR_CODES.STOCK_UNAVAILABLE, {
            message: `Insufficient sellable stock for variant ${vid}.`,
          });
        }
      }

      // Decrement stock by incrementing reserved_quantity
      const reservationExpiresAt = new Date(Date.now() + 24 * 60 * 60 * 1000);
      for (const [vid, reqQty] of requiredQtyMap.entries()) {
        const bal = balanceMap.get(vid)!;
        await client.query(
          `UPDATE inventory_balances
           SET reserved_quantity = reserved_quantity + $1,
               updated_at = NOW()
           WHERE id = $2;`,
          [reqQty, bal.id],
        );

        await client.query(
          `INSERT INTO stock_reservations (
             id, balance_id, variant_id, checkout_id, quantity, status, expires_at, created_at
           ) VALUES ($1, $2, $3, $4, $5, 'active', $6, NOW());`,
          [randomUUID(), bal.id, vid, attempt.id, reqQty, reservationExpiresAt],
        );

        await client.query(
          `INSERT INTO stock_movements (
             id, balance_id, variant_id, delta, kind, reason, correlation_id, created_at
           ) VALUES ($1, $2, $3, $4, 'reserve', 'Staff COD order reservation', $5, NOW());`,
          [randomUUID(), bal.id, vid, reqQty, attempt.id],
        );
      }

      // Generate order
      const orderId = randomUUID();
      const publicNumber = generatePublicNumber();
      const isGuest = attempt.customer_id === null;

      let guestAccessTokenHash: string | null = null;
      let rawReceiptToken: string | null = null;
      if (isGuest) {
        const derived = deriveGuestReceiptToken(orderId, attempt.id);
        rawReceiptToken = derived.receiptToken;
        guestAccessTokenHash = derived.receiptTokenHash;
      }

      const costBasisSnapshot = {
        schema_version: 1,
        source: 'inventory_balances_wac',
        basis: Object.fromEntries(
          sortedVariantIds.map((vid) => [
            vid,
            {
              unitCost:
                balanceMap.get(vid)?.weighted_average_cost ?? '0.000000',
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
           $13, NULL, '{"schema_version":1,"age_band":"unknown","gender":"unknown","source":"not_provided"}'::jsonb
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
        ],
      );

      // Order address
      const addrId = randomUUID();
      const sAddr = quote.shippingAddress;
      await client.query(
        `INSERT INTO order_addresses (
           id, order_id, kind, recipient_name, phone_e164, email,
           country_code, district, area, address_line, district_code, area_code,
           delivery_zone_snapshot, created_at
         ) VALUES (
           $1, $2, 'shipping', $3, $4, $5,
           $6, $7, $8, $9, $10, $11,
           $12, NOW()
         );`,
        [
          addrId,
          orderId,
          sAddr.recipientName,
          sAddr.phone,
          sAddr.email ?? null,
          sAddr.countryCode,
          sAddr.district,
          sAddr.area,
          sAddr.addressLine,
          sAddr.districtCode,
          sAddr.areaCode,
          JSON.stringify({ zoneCode: quote.delivery.zoneCode }),
        ],
      );

      // Order items
      for (let idx = 0; idx < quote.items.length; idx++) {
        const item = quote.items[idx];
        const bal = balanceMap.get(item.variantId);
        await client.query(
          `INSERT INTO order_items (
             id, order_id, variant_id, product_id, category_id, line_number,
             sku_snapshot, name_snapshot, options_snapshot, quantity,
             unit_price_minor, line_subtotal_minor, discount_minor, tax_minor, line_total_minor,
             unit_cost, returned_quantity, created_at
           ) VALUES (
             $1, $2, $3, $4, 'root', $5,
             $6, $7, '{}'::jsonb, $8,
             $9, $10, 0, 0, $10,
             $11, 0, NOW()
           );`,
          [
            randomUUID(),
            orderId,
            item.variantId,
            item.productId,
            idx + 1,
            item.sku,
            item.title,
            item.quantity,
            BigInt(item.unitPriceMinor),
            BigInt(item.lineSubtotalMinor),
            bal?.weighted_average_cost ?? '0.000000',
          ],
        );
      }

      // Order status event
      await client.query(
        `INSERT INTO order_status_events (
           id, order_id, dimension, previous_status, next_status, reason,
           actor_staff_id, operation_key, occurred_at, created_at
         ) VALUES (
           $1, $2, 'fulfillment', NULL, 'pending', 'Order placed by staff',
           $3, $4, NOW(), NOW()
         );`,
        [
          randomUUID(),
          orderId,
          staffAuthority.staffId,
          attempt.idempotency_key,
        ],
      );

      // Replacement return linking if present
      const replacementForReturnId = (attempt.quote_snapshot as any)
        ?.replacementForReturnId;
      if (replacementForReturnId) {
        if (this.returnsService) {
          await this.returnsService.linkReplacementOrder(
            replacementForReturnId,
            orderId,
            client,
          );
        } else {
          await client.query(
            `UPDATE returns SET replacement_order_id = $1 WHERE id = $2;`,
            [orderId, replacementForReturnId],
          );
        }
      }

      // Update checkout_attempts to submitted
      const placementSnapshot = {
        requestHash: placementRequestHash,
        orderId,
        placedAt: placedAt.toISOString(),
      };
      const updatedQuoteSnapshot = {
        ...quote,
        placement: placementSnapshot,
      };

      await client.query(
        `UPDATE checkout_attempts
         SET status = 'submitted',
             quote_snapshot = $1,
             conversion_session_id = NULL,
             conversion_context = $2,
             updated_at = NOW()
         WHERE id = $3;`,
        [
          JSON.stringify(updatedQuoteSnapshot),
          JSON.stringify({ schema_version: 1, state: 'untracked' }),
          attempt.id,
        ],
      );

      if (this.attributionService) {
        await this.attributionService.recordOrderAttribution({
          orderId,
          placedAt,
          sessionId: null,
          client,
        });
      }

      // Audit & Outbox
      ctx.recordAudit({
        action: 'order.admin_place',
        resourceType: 'order',
        resourceIdentity: orderId,
        actorUserId: staffAuthority.userId,
        actorSnapshot: {
          type: 'staff',
          staffId: staffAuthority.staffId,
          roleCode: staffAuthority.roleCode,
        },
        reason: 'Staff placed manual/exchange order',
        afterRedacted: {
          orderId,
          publicNumber,
          payableMinor: quote.totals.payableMinor,
          customerId: attempt.customer_id,
        },
        correlationId: attempt.id,
      });

      ctx.recordOutbox({
        eventKey: `outbox:order.placed:${orderId}`,
        topic: 'order.placed',
        aggregateType: 'order',
        aggregateIdentity: orderId,
        payload: {
          orderId,
          publicNumber,
          customerId: attempt.customer_id,
          payableMinor: quote.totals.payableMinor,
          placedAt: placedAt.toISOString(),
          initiatedByStaffId: staffAuthority.staffId,
        },
      });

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
          receiptToken: rawReceiptToken,
        },
        isReplay: false,
      };
    });
  }

  /**
   * In-memory atomic placement
   */
  private async placeAdminOrderMemory(
    attempt: CheckoutAttemptRecord,
    quote: QuoteView,
    staffAuthority: EffectiveStaffAuthority,
    placementRequestHash: string,
  ): Promise<{ placedOrder: PlacedOrderData; isReplay: boolean }> {
    const requiredQtyMap = new Map<string, number>();
    for (const item of quote.items) {
      const cur = requiredQtyMap.get(item.variantId) ?? 0;
      requiredQtyMap.set(item.variantId, cur + item.quantity);
    }
    const sortedVariantIds = Array.from(requiredQtyMap.keys()).sort();

    // Acquire concurrency locks in sorted variant order
    for (const vid of sortedVariantIds) {
      while (this.variantLocks.has(vid)) {
        await this.variantLocks.get(vid);
      }
    }

    const releaseFns: Array<() => void> = [];
    for (const vid of sortedVariantIds) {
      let resolveLock!: () => void;
      const p = new Promise<void>((res) => {
        resolveLock = res;
      });
      this.variantLocks.set(vid, p);
      releaseFns.push(() => {
        this.variantLocks.delete(vid);
        resolveLock();
      });
    }

    try {
      // Check available stock
      for (const [vid, reqQty] of requiredQtyMap.entries()) {
        const bal = this.cartService.getMemoryBalance(vid);
        if (!bal) {
          throw new DomainException(DOMAIN_ERROR_CODES.STOCK_UNAVAILABLE, {
            message: `Inventory balance record not found for variant ${vid}.`,
          });
        }
        const available = bal.sellableOnHand - bal.reservedQuantity;
        if (available < reqQty) {
          throw new DomainException(DOMAIN_ERROR_CODES.STOCK_UNAVAILABLE, {
            message: `Insufficient sellable stock for variant ${vid}.`,
          });
        }
      }

      // Reserve stock
      for (const [vid, reqQty] of requiredQtyMap.entries()) {
        this.cartService.adjustMemoryBalanceReservedQuantity(vid, reqQty);
      }

      const orderId = randomUUID();
      const publicNumber = generatePublicNumber();
      const isGuest = attempt.customer_id === null;

      let guestAccessTokenHash: string | null = null;
      let rawReceiptToken: string | null = null;
      if (isGuest) {
        const derived = deriveGuestReceiptToken(orderId, attempt.id);
        rawReceiptToken = derived.receiptToken;
        guestAccessTokenHash = derived.receiptTokenHash;
      }

      const placedAt = new Date().toISOString();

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
        cost_basis_snapshot: {
          schema_version: 1,
          source: 'inventory_balances_wac',
          basis: Object.fromEntries(
            sortedVariantIds.map((vid) => [
              vid,
              {
                unitCost:
                  this.cartService.getMemoryBalance(vid)?.weightedAverageCost ??
                  '0.000000',
                currency: 'BDT',
              },
            ]),
          ),
        },
        placed_at: placedAt,
        delivered_at: null,
        cancelled_at: null,
        revision: 1n,
        updated_at: placedAt,
        created_at: placedAt,
        guest_access_token_hash: guestAccessTokenHash,
        demographic_consent_id: null,
        demographic_snapshot: {
          schema_version: 1,
          age_band: 'unknown',
          gender: 'unknown',
          source: 'not_provided',
        },
      };

      const addressRecord: OrderAddressRecord = {
        id: randomUUID(),
        order_id: orderId,
        kind: 'shipping',
        recipient_name: quote.shippingAddress.recipientName,
        phone_e164: quote.shippingAddress.phone,
        email: quote.shippingAddress.email ?? null,
        country_code: quote.shippingAddress.countryCode,
        district: quote.shippingAddress.district,
        area: quote.shippingAddress.area,
        postal_code: null,
        address_line: quote.shippingAddress.addressLine,
        delivery_zone_snapshot: { zoneCode: quote.delivery.zoneCode },
        created_at: placedAt,
        district_code: quote.shippingAddress.districtCode,
        area_code: quote.shippingAddress.areaCode,
      };

      const itemRecords: OrderItemRecord[] = quote.items.map((it, idx) => ({
        id: randomUUID(),
        order_id: orderId,
        variant_id: it.variantId,
        product_id: it.productId,
        category_id: 'root',
        line_number: idx + 1,
        sku_snapshot: it.sku,
        name_snapshot: it.title,
        options_snapshot: {},
        quantity: it.quantity,
        unit_price_minor: it.unitPriceMinor,
        line_subtotal_minor: it.lineSubtotalMinor,
        discount_minor: 0,
        tax_minor: 0,
        line_total_minor: it.lineSubtotalMinor,
        unit_cost:
          this.cartService.getMemoryBalance(it.variantId)
            ?.weightedAverageCost ?? '0.000000',
        returned_quantity: 0,
        created_at: placedAt,
      }));

      const statusEvent: OrderStatusEventRecord = {
        id: randomUUID(),
        order_id: orderId,
        dimension: 'fulfillment',
        previous_status: null,
        next_status: 'pending',
        reason: 'Order placed by staff',
        actor_staff_id: staffAuthority.staffId,
        operation_key: attempt.idempotency_key,
        occurred_at: placedAt,
        created_at: placedAt,
      };

      this.placementService.saveMemoryOrder(
        orderRecord,
        itemRecords,
        [addressRecord],
        [statusEvent],
      );

      // Link replacement return if present
      const replacementForReturnId = (attempt.quote_snapshot as any)
        ?.replacementForReturnId;
      if (replacementForReturnId) {
        if (this.returnsService) {
          await this.returnsService.linkReplacementOrder(
            replacementForReturnId,
            orderId,
          );
        }
        this.replacementLinks.set(replacementForReturnId, orderId);
      }

      // Update attempt in memory
      const placementSnapshot = {
        requestHash: placementRequestHash,
        orderId,
        placedAt,
      };
      const updatedQuote = {
        ...quote,
        placement: placementSnapshot,
      };
      attempt.status = 'submitted';
      attempt.quote_snapshot = updatedQuote;
      attempt.updated_at = placedAt;
      attempt.conversion_session_id = null;
      attempt.conversion_context = {
        schema_version: 1,
        state: 'untracked',
      };
      this.quoteService.updateMemoryCheckoutAttempt(attempt);

      if (this.attributionService) {
        await this.attributionService.recordOrderAttribution({
          orderId,
          placedAt,
          sessionId: null,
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
          receiptToken: rawReceiptToken,
        },
        isReplay: false,
      };
    } finally {
      for (const fn of releaseFns) {
        fn();
      }
    }
  }

  private async resolveAndValidateItems(
    itemsInput: AdminQuoteInput['items'],
    isDb: boolean,
  ): Promise<QuoteItemView[]> {
    const quoteItems: QuoteItemView[] = [];

    if (isDb) {
      const variantIds = itemsInput.map((i) => i.variantId);
      const res = await this.db.query<{
        variant_id: string;
        product_id: string;
        sku: string;
        price_minor: string | number;
        variant_status: string;
        title: string;
        product_status: string;
      }>(
        `SELECT v.id AS variant_id, v.product_id, v.sku, v.price_minor, v.status AS variant_status,
                p.title, p.status AS product_status
         FROM variants v
         JOIN products p ON v.product_id = p.id
         WHERE v.id = ANY($1);`,
        [variantIds],
      );

      const map = new Map<string, (typeof res.rows)[0]>();
      for (const row of res.rows) {
        map.set(row.variant_id, row);
      }

      for (const item of itemsInput) {
        const found = map.get(item.variantId);
        if (!found) {
          throw new DomainException(DOMAIN_ERROR_CODES.NOT_FOUND, {
            message: `Variant with ID "${item.variantId}" not found.`,
            details: [
              {
                field: 'variantId',
                code: 'VARIANT_NOT_FOUND',
                message: 'Variant not found',
              },
            ],
          });
        }
        if (
          found.variant_status !== 'active' ||
          (found.product_status !== 'published' &&
            found.product_status !== 'active')
        ) {
          throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
            message: `Variant "${item.variantId}" is unavailable.`,
            details: [
              {
                field: 'variantId',
                code: 'VARIANT_UNAVAILABLE',
                message: 'Variant is unavailable',
              },
            ],
          });
        }

        const unitPriceMinor = String(found.price_minor);
        const lineSubtotal = (
          BigInt(unitPriceMinor) * BigInt(item.quantity)
        ).toString();

        quoteItems.push({
          variantId: found.variant_id,
          productId: found.product_id,
          title: found.title,
          sku: found.sku,
          quantity: item.quantity,
          unitPriceMinor,
          lineSubtotalMinor: lineSubtotal,
        });
      }
    } else {
      for (const item of itemsInput) {
        const variant = this.cartService.getMemoryVariant(item.variantId);
        if (!variant) {
          throw new DomainException(DOMAIN_ERROR_CODES.NOT_FOUND, {
            message: `Variant with ID "${item.variantId}" not found.`,
            details: [
              {
                field: 'variantId',
                code: 'VARIANT_NOT_FOUND',
                message: 'Variant not found',
              },
            ],
          });
        }
        if (variant.status !== 'active') {
          throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
            message: `Variant "${item.variantId}" is unavailable.`,
            details: [
              {
                field: 'variantId',
                code: 'VARIANT_UNAVAILABLE',
                message: 'Variant is unavailable',
              },
            ],
          });
        }

        const product = this.cartService.getMemoryProduct(variant.productId);
        if (
          product &&
          product.status !== 'published' &&
          (product as any).status !== 'active'
        ) {
          throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
            message: `Product for variant "${item.variantId}" is archived.`,
            details: [
              {
                field: 'variantId',
                code: 'VARIANT_UNAVAILABLE',
                message: 'Product is archived',
              },
            ],
          });
        }

        const unitPriceMinor = String(variant.priceMinor);
        const lineSubtotal = (
          BigInt(unitPriceMinor) * BigInt(item.quantity)
        ).toString();

        quoteItems.push({
          variantId: variant.id,
          productId: variant.productId,
          title: variant.title ?? 'Product Title',
          sku: variant.sku,
          quantity: item.quantity,
          unitPriceMinor,
          lineSubtotalMinor: lineSubtotal,
        });
      }
    }

    return quoteItems;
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
    return (this.quoteService as any).memoryCheckoutAttempts.get(key) ?? null;
  }

  private async getCheckoutAttempt(
    id: string,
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
        [id],
      );
      return res.rows[0] ?? null;
    }
    return this.quoteService.getMemoryCheckoutAttemptById(id) ?? null;
  }

  private async findOrderByCheckoutId(
    checkoutId: string,
    isDb: boolean,
  ): Promise<OrderRecord | null> {
    if (isDb) {
      const res = await this.db.query<OrderRecord>(
        `SELECT * FROM orders WHERE checkout_id = $1;`,
        [checkoutId],
      );
      return res.rows[0] ?? null;
    }

    for (const order of (this.placementService as any).memoryOrders.values()) {
      if (order.checkout_id === checkoutId) {
        return order;
      }
    }
    return null;
  }
}
