import { Injectable, Logger } from '@nestjs/common';
import { createHash } from 'node:crypto';
import { DatabaseService } from '../platform/database/database.service.js';
import { CursorService } from '../platform/pagination/cursor.service.js';
import { ETagService } from '../platform/concurrency/etag.service.js';
import { DomainException } from '../platform/errors/domain-exception.js';
import { DOMAIN_ERROR_CODES } from '../platform/errors/error-catalog.js';
import { CheckoutPlacementService } from '../checkout/checkout-placement.service.js';
import { OrderClaimService } from './order-claim.service.js';
import type { EffectiveStaffAuthority } from '../identity/identity.types.js';
import type { Page } from '../platform/pagination/cursor.types.js';
import type {
  OrderRecord,
  OrderItemRecord,
  OrderAddressRecord,
  OrderDiscountRecord,
  OrderStatusEventRecord,
} from '../checkout/checkout.types.js';
import type {
  PublicOrderStatus,
  CustomerOrderSummary,
  CustomerOrderDetail,
  CustomerOrderQuery,
  AdminOrderSummary,
  AdminOrderDetail,
  AdminOrderItemView,
  AdminOrderQuery,
  InvoiceView,
  InvoiceBusinessInfo,
  InvoiceLineItem,
} from './orders.types.js';

export interface InvoiceAccessContext {
  type: 'customer' | 'guest' | 'staff';
  customerId?: string;
  guestToken?: string;
  staffAuthority?: EffectiveStaffAuthority;
}

const DEFAULT_BUSINESS_INFO: InvoiceBusinessInfo = {
  name: 'ClothMart',
  legalName: 'ClothMart B2C Ltd.',
  vatRegistrationNumber: 'BIN-001928374-0101',
  tin: 'TIN-482910482910',
  address: 'Level 5, Plot 14, Road 11, Banani, Dhaka-1213, Bangladesh',
  contactPhone: '+880 9612-889900',
  contactEmail: 'orders@clothmart.com.bd',
  website: 'https://clothmart.com.bd',
};

@Injectable()
export class OrderProjectionService {
  private readonly logger = new Logger(OrderProjectionService.name);

  constructor(
    private readonly db: DatabaseService,
    private readonly cursorService: CursorService,
    private readonly etagService: ETagService,
    private readonly placementService: CheckoutPlacementService,
    private readonly orderClaimService: OrderClaimService,
  ) {}

  /**
   * GET /api/v1/orders/track/:publicNumber
   * Coarse public status lookup. Conforms to API SPECIFICATION.md § 6.4.
   * Excludes all private data (names, items, totals, addresses, contacts).
   */
  async getPublicTracking(publicNumber: string): Promise<PublicOrderStatus> {
    const isDb = this.db.isConfigured();
    const order = await this.findOrderByPublicNumber(publicNumber, isDb);
    if (!order) {
      throw new DomainException(DOMAIN_ERROR_CODES.NOT_FOUND, {
        message: 'Order not found.',
      });
    }

    const coarseStatus = this.mapToCoarseStatus(order.fulfillment_status);
    const statusUpdatedAt = new Date(order.updated_at).toISOString();

    return {
      publicNumber: order.public_number,
      status: coarseStatus,
      statusUpdatedAt,
    };
  }

  /**
   * GET /api/v1/me/orders
   * Paginated list of orders owned by the authenticated customer.
   */
  async getCustomerOrders(
    customerId: string,
    query: CustomerOrderQuery,
  ): Promise<Page<CustomerOrderSummary>> {
    const isDb = this.db.isConfigured();
    const limit = query.limit ?? 20;

    let lastPlacedAt: string | null = null;
    let lastId: string | null = null;

    if (query.cursor) {
      const decoded = this.cursorService.decodeAndValidateCursor(query.cursor, {
        sort: 'placed_at:desc,id:desc',
      });
      lastPlacedAt =
        decoded.lastValue !== null ? String(decoded.lastValue) : null;
      lastId = decoded.lastId;
    }

    if (isDb) {
      const conditions: string[] = ['customer_id = $1'];
      const params: any[] = [customerId];
      let pIdx = 2;

      if (query.status) {
        conditions.push(`fulfillment_status = $${pIdx++}`);
        params.push(query.status);
      }
      if (query.from) {
        conditions.push(`placed_at >= $${pIdx++}`);
        params.push(query.from);
      }
      if (query.to) {
        conditions.push(`placed_at <= $${pIdx++}`);
        params.push(query.to);
      }

      if (lastPlacedAt && lastId) {
        conditions.push(`(placed_at, id) < ($${pIdx++}, $${pIdx++})`);
        params.push(lastPlacedAt, lastId);
      }

      params.push(limit + 1);

      const sql = `
        SELECT o.id, o.public_number, o.fulfillment_status, o.payment_status,
               o.payable_minor, o.currency, o.placed_at,
               COALESCE((SELECT SUM(quantity) FROM order_items WHERE order_id = o.id), 0) AS item_count
        FROM orders o
        WHERE ${conditions.join(' AND ')}
        ORDER BY o.placed_at DESC, o.id DESC
        LIMIT $${pIdx};
      `;

      const res = await this.db.query<{
        id: string;
        public_number: string;
        fulfillment_status: string;
        payment_status: string;
        payable_minor: string | number | bigint;
        currency: string;
        placed_at: string | Date;
        item_count: string | number;
      }>(sql, params);

      const hasMore = res.rows.length > limit;
      const rows = hasMore ? res.rows.slice(0, limit) : res.rows;

      const items: CustomerOrderSummary[] = rows.map((r) => ({
        id: r.id,
        publicNumber: r.public_number,
        fulfillmentStatus: r.fulfillment_status,
        paymentStatus: r.payment_status,
        payableMinor: String(r.payable_minor),
        currency: 'BDT',
        itemCount: Number(r.item_count),
        placedAt: new Date(r.placed_at).toISOString(),
      }));

      let nextCursor: string | null = null;
      if (hasMore && items.length > 0) {
        const last = rows[rows.length - 1];
        nextCursor = this.cursorService.encodeCursor({
          sort: 'placed_at:desc,id:desc',
          lastValue: new Date(last.placed_at).toISOString(),
          lastId: last.id,
        });
      }

      return {
        data: items,
        meta: {
          pagination: {
            limit,
            hasMore,
            nextCursor,
          },
        },
      };
    }

    // In-memory fallback
    const allOrders = this.placementService.getAllMemoryOrders();
    let filtered = allOrders.filter((o) => o.customer_id === customerId);

    if (query.status) {
      filtered = filtered.filter((o) => o.fulfillment_status === query.status);
    }
    if (query.from) {
      const fromTime = new Date(query.from).getTime();
      filtered = filtered.filter(
        (o) => new Date(o.placed_at).getTime() >= fromTime,
      );
    }
    if (query.to) {
      const toTime = new Date(query.to).getTime();
      filtered = filtered.filter(
        (o) => new Date(o.placed_at).getTime() <= toTime,
      );
    }

    filtered.sort((a, b) => {
      const tA = new Date(a.placed_at).getTime();
      const tB = new Date(b.placed_at).getTime();
      if (tA !== tB) return tB - tA;
      return b.id.localeCompare(a.id);
    });

    if (lastPlacedAt && lastId) {
      const lastTime = new Date(lastPlacedAt).getTime();
      const idx = filtered.findIndex((o) => {
        const ot = new Date(o.placed_at).getTime();
        return (
          ot < lastTime || (ot === lastTime && o.id.localeCompare(lastId!) < 0)
        );
      });
      filtered = idx >= 0 ? filtered.slice(idx) : [];
    }

    const hasMore = filtered.length > limit;
    const paged = hasMore ? filtered.slice(0, limit) : filtered;

    const items: CustomerOrderSummary[] = paged.map((o) => {
      const orderItems = this.placementService.getMemoryOrderItems(o.id);
      const itemCount = orderItems.reduce((acc, it) => acc + it.quantity, 0);
      return {
        id: o.id,
        publicNumber: o.public_number,
        fulfillmentStatus: o.fulfillment_status,
        paymentStatus: o.payment_status,
        payableMinor: o.payable_minor.toString(),
        currency: 'BDT',
        itemCount,
        placedAt: new Date(o.placed_at).toISOString(),
      };
    });

    let nextCursor: string | null = null;
    if (hasMore && items.length > 0) {
      const last = paged[paged.length - 1];
      nextCursor = this.cursorService.encodeCursor({
        sort: 'placed_at:desc,id:desc',
        lastValue: new Date(last.placed_at).toISOString(),
        lastId: last.id,
      });
    }

    return {
      data: items,
      meta: {
        pagination: {
          limit,
          hasMore,
          nextCursor,
        },
      },
    };
  }

  /**
   * GET /api/v1/me/orders/:orderId
   * Private customer order detail. Must be owned by authenticated customer.
   */
  async getCustomerOrderDetail(
    customerId: string,
    orderId: string,
  ): Promise<CustomerOrderDetail> {
    const isDb = this.db.isConfigured();
    const order = await this.findOrderById(orderId, isDb);
    if (!order || order.customer_id !== customerId) {
      throw new DomainException(DOMAIN_ERROR_CODES.NOT_FOUND, {
        message: 'Order not found.',
      });
    }

    return this.orderClaimService.projectCustomerOrderDetail(order, isDb);
  }

  /**
   * GET /api/v1/guest/orders/:publicNumber
   * Private guest order detail with capability proof header X-Guest-Order-Token.
   */
  async getGuestOrderDetail(
    publicNumber: string,
    token: string,
  ): Promise<CustomerOrderDetail> {
    return this.orderClaimService.getGuestOrderDetailByToken(
      publicNumber,
      token,
    );
  }

  /**
   * GET invoice projection for customer, guest, or staff surfaces.
   * Conforms to API SPECIFICATION.md § 6.4 & § 11.1.
   * Invariant: An unpaid/pending COD order is NEVER labelled as paid!
   */
  async getInvoice(
    orderIdentifier: string,
    context: InvoiceAccessContext,
  ): Promise<InvoiceView> {
    const isDb = this.db.isConfigured();
    let order: OrderRecord | null = null;

    if (orderIdentifier.startsWith('CM-')) {
      order = await this.findOrderByPublicNumber(orderIdentifier, isDb);
    } else {
      order = await this.findOrderById(orderIdentifier, isDb);
    }

    if (!order) {
      throw new DomainException(DOMAIN_ERROR_CODES.NOT_FOUND, {
        message: 'Order not found.',
      });
    }

    // Access authorization check
    if (context.type === 'customer') {
      if (!context.customerId || order.customer_id !== context.customerId) {
        throw new DomainException(DOMAIN_ERROR_CODES.NOT_FOUND, {
          message: 'Order not found.',
        });
      }
    } else if (context.type === 'guest') {
      if (!context.guestToken || !order.guest_access_token_hash) {
        throw new DomainException(DOMAIN_ERROR_CODES.NOT_FOUND, {
          message: 'Order not found.',
        });
      }
      const tokenHash = createHash('sha256')
        .update(context.guestToken.trim(), 'utf8')
        .digest('hex');
      if (tokenHash !== order.guest_access_token_hash) {
        throw new DomainException(DOMAIN_ERROR_CODES.NOT_FOUND, {
          message: 'Order not found.',
        });
      }
    } else if (context.type === 'staff') {
      if (
        !context.staffAuthority ||
        !context.staffAuthority.hasPermission('orders.view')
      ) {
        throw new DomainException(DOMAIN_ERROR_CODES.PERMISSION_DENIED, {
          message: 'Insufficient staff permissions: required [orders.view]',
        });
      }
    }

    // Fetch child records
    let items: OrderItemRecord[] = [];
    let shippingAddress: OrderAddressRecord | undefined;
    let billingAddress: OrderAddressRecord | undefined;
    let discounts: OrderDiscountRecord[] = [];

    if (isDb) {
      const itemsRes = await this.db.query<OrderItemRecord>(
        `SELECT * FROM order_items WHERE order_id = $1 ORDER BY line_number ASC;`,
        [order.id],
      );
      items = itemsRes.rows;

      const addrRes = await this.db.query<OrderAddressRecord>(
        `SELECT * FROM order_addresses WHERE order_id = $1;`,
        [order.id],
      );
      shippingAddress = addrRes.rows.find((a) => a.kind === 'shipping');
      billingAddress = addrRes.rows.find((a) => a.kind === 'billing');

      const discRes = await this.db.query<OrderDiscountRecord>(
        `SELECT * FROM order_discounts WHERE order_id = $1;`,
        [order.id],
      );
      discounts = discRes.rows;
    } else {
      items = this.placementService.getMemoryOrderItems(order.id);
      const addrs = this.placementService.getMemoryOrderAddresses(order.id);
      shippingAddress = addrs.find((a) => a.kind === 'shipping');
      billingAddress = addrs.find((a) => a.kind === 'billing');
      discounts = this.placementService.getMemoryOrderDiscounts(order.id);
    }

    const lineItems: InvoiceLineItem[] = items.map((i) => ({
      lineNumber: i.line_number,
      sku: i.sku_snapshot,
      name: i.name_snapshot,
      options:
        typeof i.options_snapshot === 'string'
          ? JSON.parse(i.options_snapshot)
          : (i.options_snapshot as Record<string, string>) || {},
      quantity: i.quantity,
      unitPriceMinor: i.unit_price_minor.toString(),
      lineSubtotalMinor: i.line_subtotal_minor.toString(),
      discountMinor: i.discount_minor.toString(),
      taxMinor: i.tax_minor.toString(),
      lineTotalMinor: i.line_total_minor.toString(),
    }));

    const isPaid = order.payment_status === 'paid';
    const payableMinor = order.payable_minor.toString();
    const collectedMinor = isPaid ? payableMinor : '0';
    const outstandingMinor = isPaid
      ? '0'
      : (BigInt(payableMinor) - BigInt(collectedMinor)).toString();

    const shippingView = {
      recipientName: shippingAddress?.recipient_name || '',
      phone: shippingAddress?.phone_e164 || '',
      countryCode: shippingAddress?.country_code || 'BD',
      district: shippingAddress?.district || '',
      area: shippingAddress?.area || '',
      addressLine: shippingAddress?.address_line || '',
      districtCode: shippingAddress?.district_code || null,
      areaCode: shippingAddress?.area_code || null,
    };

    const billingView = billingAddress
      ? {
          recipientName: billingAddress.recipient_name,
          phone: billingAddress.phone_e164,
          countryCode: billingAddress.country_code,
          district: billingAddress.district,
          area: billingAddress.area,
          addressLine: billingAddress.address_line,
          districtCode: billingAddress.district_code || null,
          areaCode: billingAddress.area_code || null,
        }
      : shippingView;

    return {
      business: DEFAULT_BUSINESS_INFO,
      reference: {
        invoiceNumber: `INV-${order.public_number}`,
        orderId: order.id,
        publicNumber: order.public_number,
        invoiceDate: new Date().toISOString(),
        placedAt: new Date(order.placed_at).toISOString(),
      },
      customer: {
        id: order.customer_id,
        displayName: shippingView.recipientName || null,
        shippingAddress: shippingView,
        billingAddress: billingView,
      },
      items: lineItems,
      totals: {
        subtotalMinor: order.subtotal_minor.toString(),
        discountMinor: order.discount_minor.toString(),
        deliveryMinor: order.delivery_minor.toString(),
        taxMinor: order.tax_minor.toString(),
        payableMinor: payableMinor,
        currency: 'BDT',
      },
      payment: {
        paymentMethod: 'cod',
        paymentStatus: order.payment_status,
        isPaid,
        collectedMinor,
        outstandingMinor,
        note: isPaid
          ? 'Payment captured in full.'
          : 'Cash on Delivery - Collection due upon delivery.',
      },
      credits: [],
    };
  }

  /**
   * GET /api/v1/admin/orders
   * Paginated administrative order list with search and filters.
   * Access: S:orders.view.
   */
  async getAdminOrders(
    query: AdminOrderQuery,
  ): Promise<Page<AdminOrderSummary>> {
    const isDb = this.db.isConfigured();
    const limit = query.limit ?? 20;

    let lastValue: string | null = null;
    let lastId: string | null = null;

    if (query.cursor) {
      const decoded = this.cursorService.decodeAndValidateCursor(query.cursor, {
        sort: 'order:desc',
      });
      lastValue = decoded.lastValue !== null ? String(decoded.lastValue) : null;
      lastId = decoded.lastId;
    }

    if (isDb) {
      const conditions: string[] = ['1=1'];
      const params: any[] = [];
      let pIdx = 1;

      if (query.fulfillmentStatus) {
        conditions.push(`o.fulfillment_status = $${pIdx++}`);
        params.push(query.fulfillmentStatus);
      }
      if (query.paymentStatus) {
        conditions.push(`o.payment_status = $${pIdx++}`);
        params.push(query.paymentStatus);
      }
      if (query.customerId) {
        conditions.push(`o.customer_id = $${pIdx++}`);
        params.push(query.customerId);
      }

      const dateField =
        query.dateBasis === 'delivered'
          ? 'o.delivered_at'
          : query.dateBasis === 'collected'
            ? 'o.updated_at'
            : 'o.placed_at';

      if (query.from) {
        conditions.push(`${dateField} >= $${pIdx++}`);
        params.push(query.from);
      }
      if (query.to) {
        conditions.push(`${dateField} <= $${pIdx++}`);
        params.push(query.to);
      }

      if (query.q) {
        conditions.push(`(
          o.public_number ILIKE $${pIdx} OR
          EXISTS (
            SELECT 1 FROM order_addresses oa
            WHERE oa.order_id = o.id
              AND (oa.recipient_name ILIKE $${pIdx} OR oa.phone_e164 ILIKE $${pIdx})
          )
        )`);
        params.push(`%${query.q}%`);
        pIdx++;
      }

      if (lastValue && lastId) {
        conditions.push(`(${dateField}, o.id) < ($${pIdx++}, $${pIdx++})`);
        params.push(lastValue, lastId);
      }

      params.push(limit + 1);

      const sql = `
        SELECT o.id, o.public_number, o.customer_id, o.placed_as_guest,
               o.fulfillment_status, o.payment_status, o.payable_minor,
               o.currency, o.placed_at, o.revision,
               COALESCE((SELECT SUM(quantity) FROM order_items WHERE order_id = o.id), 0) AS item_count,
               COALESCE(
                 (SELECT recipient_name FROM order_addresses WHERE order_id = o.id AND kind = 'shipping' LIMIT 1),
                 'Guest'
               ) AS customer_display_name
        FROM orders o
        WHERE ${conditions.join(' AND ')}
        ORDER BY ${dateField} DESC, o.id DESC
        LIMIT $${pIdx};
      `;

      const res = await this.db.query<{
        id: string;
        public_number: string;
        customer_id: string | null;
        placed_as_guest: boolean;
        fulfillment_status: string;
        payment_status: string;
        payable_minor: string | number | bigint;
        currency: string;
        placed_at: string | Date;
        revision: string | number;
        item_count: string | number;
        customer_display_name: string;
      }>(sql, params);

      const hasMore = res.rows.length > limit;
      const rows = hasMore ? res.rows.slice(0, limit) : res.rows;

      const items: AdminOrderSummary[] = rows.map((r) => ({
        id: r.id,
        publicNumber: r.public_number,
        customerDisplayName: r.customer_display_name,
        customerId: r.customer_id,
        placedAsGuest: r.placed_as_guest,
        fulfillmentStatus: r.fulfillment_status,
        paymentStatus: r.payment_status,
        itemCount: Number(r.item_count),
        payableMinor: String(r.payable_minor),
        currency: 'BDT',
        placedAt: new Date(r.placed_at).toISOString(),
        revision: String(r.revision),
      }));

      let nextCursor: string | null = null;
      if (hasMore && items.length > 0) {
        const last = rows[rows.length - 1];
        nextCursor = this.cursorService.encodeCursor({
          sort: 'order:desc',
          lastValue: new Date(last.placed_at).toISOString(),
          lastId: last.id,
        });
      }

      return {
        data: items,
        meta: {
          pagination: {
            limit,
            hasMore,
            nextCursor,
          },
        },
      };
    }

    // In-memory fallback
    const allOrders = this.placementService.getAllMemoryOrders();
    let filtered = [...allOrders];

    if (query.fulfillmentStatus) {
      filtered = filtered.filter(
        (o) => o.fulfillment_status === query.fulfillmentStatus,
      );
    }
    if (query.paymentStatus) {
      filtered = filtered.filter(
        (o) => o.payment_status === query.paymentStatus,
      );
    }
    if (query.customerId) {
      filtered = filtered.filter((o) => o.customer_id === query.customerId);
    }

    const dateField =
      query.dateBasis === 'delivered'
        ? 'delivered_at'
        : query.dateBasis === 'collected'
          ? 'updated_at'
          : 'placed_at';

    if (query.from) {
      const fromTime = new Date(query.from).getTime();
      filtered = filtered.filter(
        (o) => new Date(o[dateField] || o.placed_at).getTime() >= fromTime,
      );
    }
    if (query.to) {
      const toTime = new Date(query.to).getTime();
      filtered = filtered.filter(
        (o) => new Date(o[dateField] || o.placed_at).getTime() <= toTime,
      );
    }

    if (query.q) {
      const needle = query.q.toLowerCase();
      filtered = filtered.filter((o) => {
        if (o.public_number.toLowerCase().includes(needle)) return true;
        const addrs = this.placementService.getMemoryOrderAddresses(o.id);
        return addrs.some(
          (a) =>
            a.recipient_name.toLowerCase().includes(needle) ||
            a.phone_e164.includes(needle),
        );
      });
    }

    filtered.sort((a, b) => {
      const tA = new Date(a[dateField] || a.placed_at).getTime();
      const tB = new Date(b[dateField] || b.placed_at).getTime();
      if (tA !== tB) return tB - tA;
      return b.id.localeCompare(a.id);
    });

    if (lastValue && lastId) {
      const lastTime = new Date(lastValue).getTime();
      const idx = filtered.findIndex((o) => {
        const ot = new Date(o[dateField] || o.placed_at).getTime();
        return (
          ot < lastTime || (ot === lastTime && o.id.localeCompare(lastId!) < 0)
        );
      });
      filtered = idx >= 0 ? filtered.slice(idx) : [];
    }

    const hasMore = filtered.length > limit;
    const paged = hasMore ? filtered.slice(0, limit) : filtered;

    const items: AdminOrderSummary[] = paged.map((o) => {
      const orderItems = this.placementService.getMemoryOrderItems(o.id);
      const itemCount = orderItems.reduce((acc, it) => acc + it.quantity, 0);
      const addrs = this.placementService.getMemoryOrderAddresses(o.id);
      const shipping = addrs.find((a) => a.kind === 'shipping');

      return {
        id: o.id,
        publicNumber: o.public_number,
        customerDisplayName: shipping?.recipient_name || 'Guest',
        customerId: o.customer_id,
        placedAsGuest: o.placed_as_guest,
        fulfillmentStatus: o.fulfillment_status,
        paymentStatus: o.payment_status,
        itemCount,
        payableMinor: o.payable_minor.toString(),
        currency: 'BDT',
        placedAt: new Date(o.placed_at).toISOString(),
        revision: o.revision.toString(),
      };
    });

    let nextCursor: string | null = null;
    if (hasMore && items.length > 0) {
      const last = paged[paged.length - 1];
      nextCursor = this.cursorService.encodeCursor({
        sort: 'order:desc',
        lastValue: new Date(last[dateField] || last.placed_at).toISOString(),
        lastId: last.id,
      });
    }

    return {
      data: items,
      meta: {
        pagination: {
          limit,
          hasMore,
          nextCursor,
        },
      },
    };
  }

  /**
   * GET /api/v1/admin/orders/:orderId
   * Admin order detail with ETag header and cost filtering via finance.view.
   * Access: S:orders.view.
   */
  async getAdminOrderDetail(
    orderId: string,
    authority: EffectiveStaffAuthority,
  ): Promise<{ order: AdminOrderDetail; etag: string }> {
    const isDb = this.db.isConfigured();
    const order = await this.findOrderById(orderId, isDb);
    if (!order) {
      throw new DomainException(DOMAIN_ERROR_CODES.NOT_FOUND, {
        message: 'Order not found.',
      });
    }

    const canViewFinance = authority.hasPermission('finance.view');

    let items: OrderItemRecord[] = [];
    let shippingAddress: OrderAddressRecord | undefined;
    let billingAddress: OrderAddressRecord | undefined;
    let discounts: OrderDiscountRecord[] = [];
    let statusEvents: OrderStatusEventRecord[] = [];

    if (isDb) {
      const itemsRes = await this.db.query<OrderItemRecord>(
        `SELECT * FROM order_items WHERE order_id = $1 ORDER BY line_number ASC;`,
        [order.id],
      );
      items = itemsRes.rows;

      const addrRes = await this.db.query<OrderAddressRecord>(
        `SELECT * FROM order_addresses WHERE order_id = $1;`,
        [order.id],
      );
      shippingAddress = addrRes.rows.find((a) => a.kind === 'shipping');
      billingAddress = addrRes.rows.find((a) => a.kind === 'billing');

      const discRes = await this.db.query<OrderDiscountRecord>(
        `SELECT * FROM order_discounts WHERE order_id = $1;`,
        [order.id],
      );
      discounts = discRes.rows;

      const eventRes = await this.db.query<OrderStatusEventRecord>(
        `SELECT * FROM order_status_events WHERE order_id = $1 ORDER BY occurred_at DESC LIMIT 10;`,
        [order.id],
      );
      statusEvents = eventRes.rows;
    } else {
      items = this.placementService.getMemoryOrderItems(order.id);
      const addrs = this.placementService.getMemoryOrderAddresses(order.id);
      shippingAddress = addrs.find((a) => a.kind === 'shipping');
      billingAddress = addrs.find((a) => a.kind === 'billing');
      discounts = this.placementService.getMemoryOrderDiscounts(order.id);
      statusEvents = this.placementService.getMemoryOrderStatusEvents(order.id);
    }

    const itemViews: AdminOrderItemView[] = items.map((i) => {
      const base: AdminOrderItemView = {
        id: i.id,
        variantId: i.variant_id,
        productId: i.product_id,
        categoryId: i.category_id,
        lineNumber: i.line_number,
        sku: i.sku_snapshot,
        name: i.name_snapshot,
        options:
          typeof i.options_snapshot === 'string'
            ? JSON.parse(i.options_snapshot)
            : (i.options_snapshot as Record<string, unknown>) || {},
        quantity: i.quantity,
        unitPriceMinor: i.unit_price_minor.toString(),
        lineSubtotalMinor: i.line_subtotal_minor.toString(),
        discountMinor: i.discount_minor.toString(),
        taxMinor: i.tax_minor.toString(),
        lineTotalMinor: i.line_total_minor.toString(),
        returnedQuantity: i.returned_quantity,
        createdAt: new Date(i.created_at).toISOString(),
      };

      if (canViewFinance) {
        base.unitCost = i.unit_cost.toString();
      }

      return base;
    });

    const shippingView = {
      recipientName: shippingAddress?.recipient_name || '',
      phone: shippingAddress?.phone_e164 || '',
      countryCode: shippingAddress?.country_code || 'BD',
      district: shippingAddress?.district || '',
      area: shippingAddress?.area || '',
      addressLine: shippingAddress?.address_line || '',
      districtCode: shippingAddress?.district_code || null,
      areaCode: shippingAddress?.area_code || null,
    };

    const billingView = billingAddress
      ? {
          recipientName: billingAddress.recipient_name,
          phone: billingAddress.phone_e164,
          countryCode: billingAddress.country_code,
          district: billingAddress.district,
          area: billingAddress.area,
          addressLine: billingAddress.address_line,
          districtCode: billingAddress.district_code || null,
          areaCode: billingAddress.area_code || null,
        }
      : undefined;

    const discountViews = discounts.map((d) => ({
      title: (d.rule_snapshot as any)?.title || d.allocation_key,
      amountMinor: d.amount_minor.toString(),
    }));

    const transitionHistory = statusEvents.slice(0, 10).map((e) => ({
      id: e.id,
      dimension: e.dimension,
      previousStatus: e.previous_status,
      nextStatus: e.next_status,
      reason: e.reason || '',
      occurredAt: new Date(e.occurred_at).toISOString(),
      actorStaffId: e.actor_staff_id,
    }));

    const allowedTransitions = this.computeAllowedTransitions(
      order.fulfillment_status,
    );
    const totalQuantity = items.reduce((sum, it) => sum + it.quantity, 0);

    const etag = this.etagService.computeRevisionETag(
      'order',
      order.id,
      BigInt(order.revision),
    );

    const detail: AdminOrderDetail = {
      id: order.id,
      publicNumber: order.public_number,
      customerDisplayName: shippingView.recipientName || 'Guest',
      customerId: order.customer_id,
      placedAsGuest: order.placed_as_guest,
      fulfillmentStatus: order.fulfillment_status,
      paymentStatus: order.payment_status,
      itemCount: totalQuantity,
      payableMinor: order.payable_minor.toString(),
      currency: 'BDT',
      placedAt: new Date(order.placed_at).toISOString(),
      revision: order.revision.toString(),
      items: itemViews,
      addresses: {
        shipping: shippingView,
        billing: billingView,
      },
      discounts: discountViews,
      allowedTransitions,
      transitionHistory,
      shipmentsSummary: [],
      collectionsSummary: [],
      returnsSummary: [],
      creditsSummary: [],
      refundsSummary: [],
    };

    if (canViewFinance && order.cost_basis_snapshot) {
      detail.costBasisSnapshot =
        typeof order.cost_basis_snapshot === 'string'
          ? JSON.parse(order.cost_basis_snapshot)
          : (order.cost_basis_snapshot as Record<string, unknown>);
    }

    return { order: detail, etag };
  }

  private computeAllowedTransitions(status: string): string[] {
    switch (status) {
      case 'pending':
        return ['confirmed', 'cancelled'];
      case 'confirmed':
        return ['processing', 'cancelled'];
      case 'processing':
        return ['packed', 'cancelled'];
      case 'packed':
        // Once packed, pre-dispatch cancellation is still permitted until dispatched via shipment.
        // 'shipped' is driven by shipment dispatch (POST /api/v1/admin/shipments/:id/events), not order transitions.
        return ['cancelled'];
      default:
        return [];
    }
  }

  private mapToCoarseStatus(
    fulfillmentStatus: string,
  ): PublicOrderStatus['status'] {
    switch (fulfillmentStatus) {
      case 'confirmed':
        return 'confirmed';
      case 'processing':
        return 'processing';
      case 'packed':
        return 'packed';
      case 'shipped':
        return 'shipped';
      case 'out_for_delivery':
        return 'out_for_delivery';
      case 'delivered':
        return 'delivered';
      case 'cancelled':
        return 'cancelled';
      case 'returned':
      case 'partially_returned':
      case 'failed_delivery':
        return 'returned';
      default:
        return 'pending';
    }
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

    for (const order of this.placementService.getAllMemoryOrders()) {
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
