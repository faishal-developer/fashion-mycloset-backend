import { Injectable, Logger } from '@nestjs/common';
import { createHash, randomUUID } from 'node:crypto';
import { DatabaseService } from '../platform/database/database.service.js';
import { UnitOfWorkService } from '../platform/command/unit-of-work.service.js';
import { DomainException } from '../platform/errors/domain-exception.js';
import { DOMAIN_ERROR_CODES } from '../platform/errors/error-catalog.js';
import { CheckoutPlacementService } from '../checkout/checkout-placement.service.js';
import { CheckoutQuoteService } from '../checkout/checkout-quote.service.js';
import type { EffectiveStaffAuthority } from '../identity/identity.types.js';
import type {
  CustomerOrderDetail,
  CustomerOrderItemView,
  CustomerOrderAddressView,
  CustomerOrderDiscountView,
  OrderClaimInput,
  SupportOrderClaimInput,
  GuestOrderClaimRecord,
} from './orders.types.js';
import type {
  OrderRecord,
  OrderItemRecord,
  OrderAddressRecord,
  OrderDiscountRecord,
  OrderStatusEventRecord,
} from '../checkout/checkout.types.js';

@Injectable()
export class OrderClaimService {
  private readonly logger = new Logger(OrderClaimService.name);

  // In-memory claims store for unit and integration testing without DB
  private readonly memoryClaims = new Map<string, GuestOrderClaimRecord>();
  private readonly claimLocks = new Map<string, Promise<void>>();

  constructor(
    private readonly db: DatabaseService,
    private readonly uow: UnitOfWorkService,
    private readonly placementService: CheckoutPlacementService,
    private readonly quoteService: CheckoutQuoteService,
  ) {
    this.quoteService.setOrderClaimedCheckFn((checkoutId: string) => {
      for (const order of (
        this.placementService as any
      ).memoryOrders.values()) {
        if (order.checkout_id === checkoutId) {
          return (
            order.customer_id !== null && order.guest_access_token_hash === null
          );
        }
      }
      return false;
    });
  }

  public clearMemoryClaims(): void {
    this.memoryClaims.clear();
    this.claimLocks.clear();
  }

  public getMemoryClaim(orderId: string): GuestOrderClaimRecord | undefined {
    return this.memoryClaims.get(orderId);
  }

  /**
   * POST /me/order-claims
   * Customer claims a guest order using HMAC receipt token proof.
   * Atomically assigns order, revokes guest capability, and records guest_order_claims.
   */
  public async claimGuestOrderAsCustomer(
    customerId: string,
    input: OrderClaimInput,
  ): Promise<CustomerOrderDetail> {
    const isDb = this.db.isConfigured();

    // 1. Fetch order by public number
    const order = await this.findOrderByPublicNumber(input.publicNumber, isDb);
    if (!order) {
      throw new DomainException(DOMAIN_ERROR_CODES.NOT_FOUND, {
        message: 'Order not found.',
      });
    }

    // 2. Existing account guard
    if (order.customer_id !== null) {
      if (order.customer_id === customerId) {
        // Idempotent replay: already claimed by this customer
        return this.projectCustomerOrderDetail(order, isDb);
      }
      // Order already belongs to another registered customer
      throw new DomainException(DOMAIN_ERROR_CODES.RESOURCE_IN_USE, {
        message: 'Existing account order cannot be reassigned.',
      });
    }

    // 3. Receipt capability proof check
    const tokenHash = createHash('sha256')
      .update(input.receiptToken)
      .digest('hex');

    if (
      !order.guest_access_token_hash ||
      order.guest_access_token_hash !== tokenHash
    ) {
      throw new DomainException(DOMAIN_ERROR_CODES.NOT_FOUND, {
        message: 'Order not found or invalid receipt proof.',
      });
    }

    // 4. Atomic claim transaction
    if (isDb) {
      return this.claimGuestOrderAsCustomerDb(order.id, customerId, tokenHash);
    }
    return this.claimGuestOrderAsCustomerMemory(order, customerId, tokenHash);
  }

  /**
   * POST /admin/customers/:customerId/order-claims
   * Staff-assisted claim for customer support workflows with audited review.
   */
  public async claimOrderWithSupportReview(
    staffActor: EffectiveStaffAuthority,
    targetCustomerId: string,
    input: SupportOrderClaimInput,
  ): Promise<CustomerOrderDetail> {
    const isDb = this.db.isConfigured();

    // 1. Fetch order by UUID
    const order = await this.findOrderById(input.orderId, isDb);
    if (!order) {
      throw new DomainException(DOMAIN_ERROR_CODES.NOT_FOUND, {
        message: 'Order not found.',
      });
    }

    // 2. Existing account guard
    if (order.customer_id !== null) {
      if (order.customer_id === targetCustomerId) {
        return this.projectCustomerOrderDetail(order, isDb);
      }
      throw new DomainException(DOMAIN_ERROR_CODES.RESOURCE_IN_USE, {
        message: 'Existing account order cannot be reassigned.',
      });
    }

    // 3. Atomic support claim transaction
    if (isDb) {
      return this.claimOrderWithSupportReviewDb(
        order.id,
        targetCustomerId,
        staffActor,
        input,
      );
    }
    return this.claimOrderWithSupportReviewMemory(
      order,
      targetCustomerId,
      staffActor,
      input,
    );
  }

  /**
   * GET /guest/orders/:publicNumber
   * Private guest order detail read using X-Guest-Order-Token capability header.
   */
  public async getGuestOrderDetailByToken(
    publicNumber: string,
    rawToken: string,
  ): Promise<CustomerOrderDetail> {
    const isDb = this.db.isConfigured();
    const order = await this.findOrderByPublicNumber(publicNumber, isDb);
    if (!order) {
      throw new DomainException(DOMAIN_ERROR_CODES.NOT_FOUND, {
        message: 'Order not found.',
      });
    }

    // Capability revoked check (if claimed by customer or revoked, guest access is cut off)
    if (!order.guest_access_token_hash) {
      throw new DomainException(DOMAIN_ERROR_CODES.NOT_FOUND, {
        message: 'Order not found.',
      });
    }

    const tokenHash = createHash('sha256').update(rawToken).digest('hex');
    if (order.guest_access_token_hash !== tokenHash) {
      throw new DomainException(DOMAIN_ERROR_CODES.NOT_FOUND, {
        message: 'Order not found.',
      });
    }

    return this.projectCustomerOrderDetail(order, isDb);
  }

  /**
   * Database transactional customer claim
   */
  private async claimGuestOrderAsCustomerDb(
    orderId: string,
    customerId: string,
    expectedTokenHash: string,
  ): Promise<CustomerOrderDetail> {
    return this.uow.execute(async (ctx) => {
      const client = ctx.client;

      // Lock order row
      const orderRes = await client.query<OrderRecord>(
        `SELECT * FROM orders WHERE id = $1 FOR UPDATE;`,
        [orderId],
      );
      if (orderRes.rows.length === 0) {
        throw new DomainException(DOMAIN_ERROR_CODES.NOT_FOUND, {
          message: 'Order not found.',
        });
      }

      const lockedOrder = orderRes.rows[0];
      if (lockedOrder.customer_id !== null) {
        if (lockedOrder.customer_id === customerId) {
          return this.projectCustomerOrderDetail(lockedOrder, true);
        }
        throw new DomainException(DOMAIN_ERROR_CODES.RESOURCE_IN_USE, {
          message: 'Existing account order cannot be reassigned.',
        });
      }

      if (
        !lockedOrder.guest_access_token_hash ||
        lockedOrder.guest_access_token_hash !== expectedTokenHash
      ) {
        throw new DomainException(DOMAIN_ERROR_CODES.NOT_FOUND, {
          message: 'Invalid receipt proof.',
        });
      }

      // Update orders: link customer and atomically revoke guest token capability
      await client.query(
        `UPDATE orders
         SET customer_id = $1,
             guest_access_token_hash = NULL,
             revision = revision + 1,
             updated_at = NOW()
         WHERE id = $2;`,
        [customerId, orderId],
      );

      // Insert guest_order_claims
      const verifiedContactHash = createHash('sha256')
        .update(`customer:${customerId}`)
        .digest('hex');

      await client.query(
        `INSERT INTO guest_order_claims (
           id, order_id, customer_id, verified_contact_hash, verified_at, created_at
         ) VALUES ($1, $2, $3, $4, NOW(), NOW());`,
        [randomUUID(), orderId, customerId, verifiedContactHash],
      );

      // Audit event
      ctx.recordAudit({
        action: 'order.claim',
        resourceType: 'order',
        resourceIdentity: orderId,
        actorUserId: customerId,
        actorSnapshot: { type: 'customer', id: customerId },
        reason: 'Customer receipt proof self-claim',
        correlationId: `claim:${orderId}`,
      });

      // Refetch updated order
      const updatedRes = await client.query<OrderRecord>(
        `SELECT * FROM orders WHERE id = $1;`,
        [orderId],
      );
      return this.projectCustomerOrderDetail(updatedRes.rows[0], true);
    });
  }

  /**
   * Database transactional support claim
   */
  private async claimOrderWithSupportReviewDb(
    orderId: string,
    targetCustomerId: string,
    staffActor: EffectiveStaffAuthority,
    input: SupportOrderClaimInput,
  ): Promise<CustomerOrderDetail> {
    return this.uow.execute(async (ctx) => {
      const client = ctx.client;

      const orderRes = await client.query<OrderRecord>(
        `SELECT * FROM orders WHERE id = $1 FOR UPDATE;`,
        [orderId],
      );
      if (orderRes.rows.length === 0) {
        throw new DomainException(DOMAIN_ERROR_CODES.NOT_FOUND, {
          message: 'Order not found.',
        });
      }

      const lockedOrder = orderRes.rows[0];
      if (lockedOrder.customer_id !== null) {
        if (lockedOrder.customer_id === targetCustomerId) {
          return this.projectCustomerOrderDetail(lockedOrder, true);
        }
        throw new DomainException(DOMAIN_ERROR_CODES.RESOURCE_IN_USE, {
          message: 'Existing account order cannot be reassigned.',
        });
      }

      // Update orders
      await client.query(
        `UPDATE orders
         SET customer_id = $1,
             guest_access_token_hash = NULL,
             revision = revision + 1,
             updated_at = NOW()
         WHERE id = $2;`,
        [targetCustomerId, orderId],
      );

      // Insert guest_order_claims
      const verifiedContactHash = createHash('sha256')
        .update(`support_review:${staffActor.staffId}:${input.reason}`)
        .digest('hex');

      await client.query(
        `INSERT INTO guest_order_claims (
           id, order_id, customer_id, verified_contact_hash, verified_at, created_at
         ) VALUES ($1, $2, $3, $4, NOW(), NOW());`,
        [randomUUID(), orderId, targetCustomerId, verifiedContactHash],
      );

      // Audit event
      ctx.recordAudit({
        action: 'order.support_claim',
        resourceType: 'order',
        resourceIdentity: orderId,
        actorUserId: staffActor.userId,
        actorSnapshot: {
          type: 'staff',
          staffId: staffActor.staffId,
          roleCode: staffActor.roleCode,
        },
        reason: input.reason,
        afterRedacted: {
          targetCustomerId,
          method: input.method,
          evidenceSummary: input.evidenceSummary,
        },
        correlationId: `support_claim:${orderId}`,
      });

      const updatedRes = await client.query<OrderRecord>(
        `SELECT * FROM orders WHERE id = $1;`,
        [orderId],
      );
      return this.projectCustomerOrderDetail(updatedRes.rows[0], true);
    });
  }

  /**
   * In-memory customer self-claim
   */
  private async claimGuestOrderAsCustomerMemory(
    order: OrderRecord,
    customerId: string,
    _tokenHash: string,
  ): Promise<CustomerOrderDetail> {
    // Acquire concurrency lock on order to prevent race conditions
    while (this.claimLocks.has(order.id)) {
      await this.claimLocks.get(order.id);
    }
    let resolveLock!: () => void;
    const lockPromise = new Promise<void>((resolve) => {
      resolveLock = resolve;
    });
    this.claimLocks.set(order.id, lockPromise);

    try {
      const currentOrder = this.placementService.getMemoryOrder(order.id)!;
      if (currentOrder.customer_id !== null) {
        if (currentOrder.customer_id === customerId) {
          return this.projectCustomerOrderDetail(currentOrder, false);
        }
        throw new DomainException(DOMAIN_ERROR_CODES.RESOURCE_IN_USE, {
          message: 'Existing account order cannot be reassigned.',
        });
      }

      // Update in-memory order
      currentOrder.customer_id = customerId;
      currentOrder.guest_access_token_hash = null;
      currentOrder.revision = BigInt(currentOrder.revision) + 1n;
      currentOrder.updated_at = new Date().toISOString();

      // Record claim
      const claimRecord: GuestOrderClaimRecord = {
        id: randomUUID(),
        order_id: currentOrder.id,
        customer_id: customerId,
        verified_contact_hash: createHash('sha256')
          .update(`customer:${customerId}`)
          .digest('hex'),
        verified_at: new Date().toISOString(),
        created_at: new Date().toISOString(),
      };
      this.memoryClaims.set(currentOrder.id, claimRecord);

      return this.projectCustomerOrderDetail(currentOrder, false);
    } finally {
      this.claimLocks.delete(order.id);
      resolveLock();
    }
  }

  /**
   * In-memory support claim
   */
  private async claimOrderWithSupportReviewMemory(
    order: OrderRecord,
    targetCustomerId: string,
    staffActor: EffectiveStaffAuthority,
    input: SupportOrderClaimInput,
  ): Promise<CustomerOrderDetail> {
    const currentOrder = this.placementService.getMemoryOrder(order.id)!;
    if (currentOrder.customer_id !== null) {
      if (currentOrder.customer_id === targetCustomerId) {
        return this.projectCustomerOrderDetail(currentOrder, false);
      }
      throw new DomainException(DOMAIN_ERROR_CODES.RESOURCE_IN_USE, {
        message: 'Existing account order cannot be reassigned.',
      });
    }

    currentOrder.customer_id = targetCustomerId;
    currentOrder.guest_access_token_hash = null;
    currentOrder.revision = BigInt(currentOrder.revision) + 1n;
    currentOrder.updated_at = new Date().toISOString();

    const claimRecord: GuestOrderClaimRecord = {
      id: randomUUID(),
      order_id: currentOrder.id,
      customer_id: targetCustomerId,
      verified_contact_hash: createHash('sha256')
        .update(`support_review:${staffActor.staffId}:${input.reason}`)
        .digest('hex'),
      verified_at: new Date().toISOString(),
      created_at: new Date().toISOString(),
    };
    this.memoryClaims.set(currentOrder.id, claimRecord);

    return this.projectCustomerOrderDetail(currentOrder, false);
  }

  /**
   * Projects authoritative CustomerOrderDetail adhering to API § 6.4.
   * Excludes cost basis, demographic snapshots, internal notes, and staff actors.
   */
  public async projectCustomerOrderDetail(
    order: OrderRecord,
    isDb: boolean,
  ): Promise<CustomerOrderDetail> {
    let items: OrderItemRecord[] = [];
    let shippingAddress: OrderAddressRecord | undefined;
    let discounts: OrderDiscountRecord[] = [];
    let statusEvents: OrderStatusEventRecord[] = [];

    if (isDb) {
      const itemsRes = await this.db.query<OrderItemRecord>(
        `SELECT * FROM order_items WHERE order_id = $1 ORDER BY line_number ASC;`,
        [order.id],
      );
      items = itemsRes.rows;

      const addrRes = await this.db.query<OrderAddressRecord>(
        `SELECT * FROM order_addresses WHERE order_id = $1 AND kind = 'shipping';`,
        [order.id],
      );
      shippingAddress = addrRes.rows[0];

      const discRes = await this.db.query<OrderDiscountRecord>(
        `SELECT * FROM order_discounts WHERE order_id = $1;`,
        [order.id],
      );
      discounts = discRes.rows;

      const eventRes = await this.db.query<OrderStatusEventRecord>(
        `SELECT * FROM order_status_events WHERE order_id = $1 ORDER BY occurred_at ASC;`,
        [order.id],
      );
      statusEvents = eventRes.rows;
    } else {
      items = this.placementService.getMemoryOrderItems(order.id);
      shippingAddress = this.placementService
        .getMemoryOrderAddresses(order.id)
        .find((a) => a.kind === 'shipping');
      discounts = this.placementService.getMemoryOrderDiscounts(order.id);
      statusEvents = this.placementService.getMemoryOrderStatusEvents(order.id);
    }

    const itemViews: CustomerOrderItemView[] = items.map((i) => ({
      id: i.id,
      variantId: i.variant_id,
      productId: i.product_id,
      title: i.name_snapshot,
      sku: i.sku_snapshot,
      quantity: i.quantity,
      unitPriceMinor: i.unit_price_minor.toString(),
      lineSubtotalMinor: i.line_subtotal_minor.toString(),
    }));

    const addressView: CustomerOrderAddressView = {
      recipientName: shippingAddress?.recipient_name || '',
      phone: shippingAddress?.phone_e164 || '',
      countryCode: shippingAddress?.country_code || 'BD',
      district: shippingAddress?.district || '',
      area: shippingAddress?.area || '',
      addressLine: shippingAddress?.address_line || '',
      districtCode: shippingAddress?.district_code || null,
      areaCode: shippingAddress?.area_code || null,
    };

    const discountViews: CustomerOrderDiscountView[] = discounts.map((d) => ({
      title: (d.rule_snapshot as any)?.title || d.allocation_key,
      amountMinor: d.amount_minor.toString(),
    }));

    const shippingMilestones = statusEvents
      .filter((e) => e.dimension === 'fulfillment')
      .map((e) => ({
        status: e.next_status,
        occurredAt: new Date(e.occurred_at).toISOString(),
      }));

    const totalQuantity = items.reduce((sum, item) => sum + item.quantity, 0);

    return {
      id: order.id,
      publicNumber: order.public_number,
      fulfillmentStatus: order.fulfillment_status,
      paymentStatus: order.payment_status,
      payableMinor: order.payable_minor.toString(),
      currency: 'BDT',
      itemCount: totalQuantity,
      placedAt: new Date(order.placed_at).toISOString(),
      items: itemViews,
      deliveryAddress: addressView,
      appliedDiscounts: discountViews,
      shippingMilestones,
      allowedCustomerActions: ['track', 'contact_support'],
    };
  }

  private async findOrderByPublicNumber(
    publicNumber: string,
    isDb: boolean,
  ): Promise<OrderRecord | null> {
    if (isDb) {
      const res = await this.db.query<OrderRecord>(
        `SELECT * FROM orders WHERE public_number = $1;`,
        [publicNumber],
      );
      return res.rows[0] ?? null;
    }

    // In memory lookup
    for (const order of (this.placementService as any).memoryOrders.values()) {
      if (order.public_number === publicNumber) {
        return order;
      }
    }
    return null;
  }

  private async findOrderById(
    orderId: string,
    isDb: boolean,
  ): Promise<OrderRecord | null> {
    if (isDb) {
      const res = await this.db.query<OrderRecord>(
        `SELECT * FROM orders WHERE id = $1;`,
        [orderId],
      );
      return res.rows[0] ?? null;
    }

    return this.placementService.getMemoryOrder(orderId) ?? null;
  }
}
