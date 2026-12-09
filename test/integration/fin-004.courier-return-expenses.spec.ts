import dotenv from 'dotenv';
dotenv.config();

import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { Test, TestingModule } from '@nestjs/testing';
import {
  FastifyAdapter,
  NestFastifyApplication,
} from '@nestjs/platform-fastify';
import { randomUUID } from 'node:crypto';
import { UnprocessableEntityException } from '@nestjs/common';
import { AppModule } from '../../src/app.module.js';
import { setupApp } from '../../src/modules/platform/setup.js';
import { DatabaseService } from '../../src/modules/platform/database/database.service.js';
import { ProductProfitabilityService } from '../../src/modules/finance/product-profitability.service.js';
import { calculatePartialReturnCogsReversal } from '../../src/modules/platform/finance/unit-cost.util.js';
import { PermissionEvaluatorService } from '../../src/modules/identity/permission-evaluator.service.js';
import { ShipmentEventService } from '../../src/modules/fulfillment/shipment-event.service.js';
import { ShipmentBookingService } from '../../src/modules/fulfillment/shipment-booking.service.js';
import type { EffectiveStaffAuthority } from '../../src/modules/identity/identity.types.js';
import type { ShipmentRecord } from '../../src/modules/fulfillment/fulfillment.types.js';

describe('FIN-004: Courier & Return Expenses Accounting Integrity Integration Tests', { timeout: 30_000 }, () => {
  let app: NestFastifyApplication;
  let db: DatabaseService;
  let profitabilityService: ProductProfitabilityService;
  let eventService: ShipmentEventService;
  let bookingService: ShipmentBookingService;

  const createdOrderIds = new Set<string>();
  const createdCheckoutIds = new Set<string>();
  const createdCartIds = new Set<string>();
  const createdShipmentIds = new Set<string>();
  const createdExpenseReferences = new Set<string>();
  const createdVariantIds = new Set<string>();
  let initialDamagedQtyOfSeededVariant: number | undefined;

  const origin = 'http://localhost:3000';
  const testStaffId = '32dbe50a-6dd0-4f79-971b-a4f0415fcd7a'; // Seeded admin profile
  const testUserId = '4964c4fd-0199-46ac-9746-0b63ed606b95';
  const defaultCategoryId = 'f207f60f-220c-49b1-9a83-38ffa8f8d415'; // Seeded category

  const staffFullFinance: EffectiveStaffAuthority = {
    staffId: testStaffId,
    userId: testUserId,
    roleCode: 'admin',
    staffStatus: 'active',
    userStatus: 'active',
    permissionRevision: 1,
    isSuperAdmin: false,
    isGovernance: false,
    permissions: new Set([
      'finance.view',
      'finance.edit',
      'finance.manage',
      'reports.view',
      'catalog.view',
      'orders.manage',
    ]),
    hasPermission: (code: string) =>
      [
        'finance.view',
        'finance.edit',
        'finance.manage',
        'reports.view',
        'catalog.view',
        'orders.manage',
      ].includes(code),
    hasAllPermissions: (...codes: string[]) =>
      codes.every((c) =>
        [
          'finance.view',
          'finance.edit',
          'finance.manage',
          'reports.view',
          'catalog.view',
          'orders.manage',
        ].includes(c),
      ),
  };

  beforeAll(async () => {
    const dbConfig = {
      connectionString: process.env.DATABASE_URL!,
      max: 10,
      connectionTimeoutMillis: 15000,
      idleTimeoutMillis: 10000,
      statementTimeoutMs: 30000,
      lockTimeoutMs: 10000,
    };
    const customDbService = new DatabaseService(dbConfig);

    const moduleRef: TestingModule = await Test.createTestingModule({
      imports: [AppModule],
    })
      .overrideProvider(DatabaseService)
      .useValue(customDbService)
      .overrideProvider(PermissionEvaluatorService)
      .useValue({
        evaluateAuthority: async (staffId: string) => {
          if (staffId === testStaffId) return staffFullFinance;
          return {
            staffId,
            userId: testUserId,
            roleCode: 'maker_agent',
            staffStatus: 'active',
            userStatus: 'active',
            permissionRevision: 1,
            isSuperAdmin: false,
            isGovernance: false,
            permissions: new Set(['reports.view']),
            hasPermission: (c: string) => c === 'reports.view',
            hasAllPermissions: (...codes: string[]) => codes.every((c) => c === 'reports.view'),
          };
        },
      })
      .compile();

    app = moduleRef.createNestApplication<NestFastifyApplication>(
      new FastifyAdapter({ bodyLimit: 65536 }),
    );

    setupApp(app);
    await app.init();
    await app.getHttpAdapter().getInstance().ready();

    db = moduleRef.get(DatabaseService);
    profitabilityService = moduleRef.get(ProductProfitabilityService);
    eventService = moduleRef.get(ShipmentEventService);
    bookingService = moduleRef.get(ShipmentBookingService);
  }, 60_000);

  afterAll(async () => {
    try {
      if (db && db.isConfigured() && initialDamagedQtyOfSeededVariant !== undefined) {
        await db.query(
          `UPDATE inventory_balances SET damaged_quantity = $1 WHERE variant_id = $2;`,
          [initialDamagedQtyOfSeededVariant, '52d55041-d69c-4928-a1d8-deff9e11077b'],
        );
      }
    } catch (err) {
      console.error('Teardown cleanup error in fin-004:', err);
    } finally {
      if (app) {
        await app.close();
      }
    }
  });

  async function fetchCsrfToken(): Promise<{ token: string; cookie: string }> {
    const res = await app.inject({
      method: 'GET',
      url: '/api/v1/session/csrf?audience=staff',
      headers: { origin },
    });
    expect(res.statusCode).toBe(200);
    const body = JSON.parse(res.body);
    const setCookie = res.headers['set-cookie'];
    const cookieStr = Array.isArray(setCookie) ? setCookie.join('; ') : (setCookie ?? '');
    return { token: body.csrfToken, cookie: cookieStr };
  }

  async function createTestOrder(params: {
    fulfillmentStatus: string;
    paymentStatus: string;
    subtotalMinor: number;
    deliveryMinor: number;
  }) {
    const orderId = randomUUID();
    const cartId = randomUUID();
    const checkoutId = randomUUID();
    const publicNumber = `ORD-${orderId.substring(0, 8).toUpperCase()}`;

    createdOrderIds.add(orderId);
    createdCheckoutIds.add(checkoutId);
    createdCartIds.add(cartId);

    // 1. Carts
    await db.query(
      `INSERT INTO carts (id, customer_id, guest_token_hash, status, last_activity_at, expires_at, revision, created_at, updated_at)
       VALUES ($1, NULL, $2, 'active', NOW(), NOW() + INTERVAL '7 days', 1, NOW(), NOW());`,
      [cartId, `guest-token-${cartId}`],
    );

    // 2. Checkout Attempts
    await db.query(
      `INSERT INTO checkout_attempts (
         id, cart_id, customer_id, guest_subject_hash, idempotency_key, request_hash,
         quoted_total_minor, quote_snapshot, currency, status, expires_at, created_at, updated_at
       ) VALUES (
         $1, $2, NULL, $3, $4, $5,
         $6, '{}'::jsonb, 'BDT', 'submitted', NOW() + INTERVAL '1 day', NOW(), NOW()
       );`,
      [checkoutId, cartId, `guest-sub-${checkoutId}`, `idem-${checkoutId}`, `req-${checkoutId}`, params.subtotalMinor + params.deliveryMinor],
    );

    // 3. Orders
    await db.query(
      `INSERT INTO orders (
         id, checkout_id, customer_id, public_number, placed_as_guest,
         fulfillment_status, payment_status, currency,
         subtotal_minor, discount_minor, delivery_minor, tax_minor, payable_minor,
         cost_basis_snapshot, placed_at, revision, updated_at
     ) VALUES (
         $1, $2, NULL, $3, true,
         $4, $5, 'BDT',
         $6, 0, $7, 0, $8,
         '[]'::jsonb, NOW(), 1, NOW()
       );`,
      [
        orderId,
        checkoutId,
        publicNumber,
        params.fulfillmentStatus,
        params.paymentStatus,
        params.subtotalMinor,
        params.deliveryMinor,
        params.subtotalMinor + params.deliveryMinor,
      ],
    );

    return { orderId, checkoutId, cartId, publicNumber };
  }

  // ===========================================================================
  // 1. OUTBOUND COURIER COSTS: shipments.delivery_cost_minor + adjustments
  // ===========================================================================
  describe('1. Outbound Courier Accounting Integrity', () => {
    it('calculates outbound courier expense from delivery_cost_minor plus posted adjustments without 6000 fallback', async () => {
      const { orderId } = await createTestOrder({
        fulfillmentStatus: 'delivered',
        paymentStatus: 'paid',
        subtotalMinor: 250000,
        deliveryMinor: 10000,
      });

      const shipmentId = randomUUID();
      createdShipmentIds.add(shipmentId);

      // Seed shipment with exact outbound cost (7500 minor = ৳75)
      await db.query(
        `INSERT INTO shipments (
          id, order_id, courier, merchant_account, booking_key,
          status, delivery_cost_minor, cod_expected_minor, delivery_cost_posted_at, delivered_at, created_at, updated_at
        ) VALUES (
          $1, $2, 'pathao', 'default', $3,
          'delivered', 7500, 0, NOW(), NOW(), NOW(), NOW()
        );`,
        [shipmentId, orderId, `ship-booking-${shipmentId}`],
      );

      // Seed shipment cost adjustment (+1500 minor = +৳15 weight discrepancy)
      await db.query(
        `INSERT INTO shipment_cost_adjustments (
          id, shipment_id, actor_staff_id, operation_key, delta_minor,
          reason, posted_at, created_at
        ) VALUES (
          $1, $2, $3, $4, 1500,
          'Weight discrepancy after scale audit', NOW(), NOW()
        );`,
        [randomUUID(), shipmentId, testStaffId, `adj-op-${shipmentId}`],
      );

      const financials = await profitabilityService.getOrderFinancials(orderId);

      // Authoritative cost must equal 7500 + 1500 = 9000 poisha (৳90), NOT synthetic 6000
      expect(financials.actualCourierExpenseMinor).toBe(9000);
      expect(financials.courierLossMinor).toBe(0);
    });
  });

  // ===========================================================================
  // 2. RETURN COURIER EXPENSE: canonical 'delivery', RET:<shipment_id>, staff auth
  // ===========================================================================
  describe('2. Return Courier Expense Integrity & Duplicate Prevention', () => {
    it('records return courier expense with canonical delivery category and RET:<shipment_id> reference', async () => {
      const { orderId } = await createTestOrder({
        fulfillmentStatus: 'failed_delivery',
        paymentStatus: 'unpaid',
        subtotalMinor: 120000,
        deliveryMinor: 10000,
      });

      const shipmentId = randomUUID();
      createdShipmentIds.add(shipmentId);
      createdExpenseReferences.add(`RET:${shipmentId}`);
      const variantId = '52d55041-d69c-4928-a1d8-deff9e11077b'; // Existing seeded variant

      const varRes = await db.query<{ product_id: string }>(
        `SELECT product_id FROM variants WHERE id = $1;`,
        [variantId],
      );
      const productId = varRes.rows[0].product_id;

      // Seed order item
      await db.query(
        `INSERT INTO order_items (
          id, order_id, product_id, variant_id, category_id, line_number, name_snapshot, sku_snapshot,
          options_snapshot, quantity, unit_price_minor, line_subtotal_minor, discount_minor, tax_minor,
          line_total_minor, unit_cost, created_at
        ) VALUES (
          $1, $2, $3, $4, $5, 1, 'Silk Dupatta', 'DUP-01',
          '{}'::jsonb, 1, 120000, 120000, 0, 0,
          120000, 50000, NOW()
        );`,
        [randomUUID(), orderId, productId, variantId, defaultCategoryId],
      );

      // Seed shipment in failed_delivery status
      await db.query(
        `INSERT INTO shipments (
          id, order_id, courier, merchant_account, booking_key,
          status, delivery_cost_minor, cod_expected_minor, delivery_cost_posted_at, created_at, updated_at
        ) VALUES (
          $1, $2, 'steadfast', 'default', $3,
          'failed_delivery', 6500, 0, NOW(), NOW(), NOW()
        );`,
        [shipmentId, orderId, `ship-fail-${shipmentId}`],
      );

      const { token: csrfToken, cookie: sessionCookie } = await fetchCsrfToken();

      // Post failed delivery cost via Fastify injection
      const res = await app.inject({
        method: 'POST',
        url: `/api/v1/admin/orders/${orderId}/failed-delivery-cost`,
        headers: {
          origin,
          cookie: sessionCookie,
          'x-csrf-token': csrfToken,
          'x-staff-id': testStaffId,
        },
        payload: {
          shipmentId,
          outboundCourierMinor: 6500,
          returnCourierMinor: 5500,
          courierProvider: 'steadfast',
          disposition: 'restocked_saleable',
          reason: 'Customer rejected package at doorstep',
        },
      });

      expect(res.statusCode).toBe(200);
      const body = JSON.parse(res.body);
      expect(body.data.success).toBe(true);
      expect(body.data.returnCourierExpenseMinor).toBe(5500);
      expect(body.data.totalLossMinor).toBe(12000); // 6500 outbound + 5500 return

      // Verify expense record in Neon DB
      const expRes = await db.query<{
        category: string;
        amount_minor: string;
        reference: string;
        entered_by_staff_id: string;
        status: string;
      }>(
        `SELECT category, amount_minor, reference, entered_by_staff_id, status
         FROM expenses
         WHERE reference = $1;`,
        [`RET:${shipmentId}`],
      );

      expect(expRes.rows.length).toBe(1);
      const exp = expRes.rows[0];
      // Canonical category must be 'delivery'
      expect(exp.category).toBe('delivery');
      // Only incremental return fee (5500), NOT duplicated outbound
      expect(Number(exp.amount_minor)).toBe(5500);
      expect(exp.reference).toBe(`RET:${shipmentId}`);
      expect(exp.entered_by_staff_id).toBe(testStaffId);
      expect(exp.status).toBe('posted');
    });

    it('rejects duplicate return expense submission under RET:<shipment_id> with 409 Conflict', async () => {
      const { orderId } = await createTestOrder({
        fulfillmentStatus: 'failed_delivery',
        paymentStatus: 'unpaid',
        subtotalMinor: 80000,
        deliveryMinor: 10000,
      });

      const shipmentId = randomUUID();
      createdShipmentIds.add(shipmentId);
      createdExpenseReferences.add(`RET:${shipmentId}`);

      await db.query(
        `INSERT INTO shipments (
          id, order_id, courier, merchant_account, booking_key,
          status, delivery_cost_minor, cod_expected_minor, delivery_cost_posted_at, created_at, updated_at
        ) VALUES (
          $1, $2, 'redx', 'default', $3,
          'failed_delivery', 6000, 0, NOW(), NOW(), NOW()
        );`,
        [shipmentId, orderId, `ship-fail-${shipmentId}`],
      );

      // Pre-seed an existing posted return expense
      await db.query(
        `INSERT INTO expenses (
          category, amount_minor, currency, incurred_on, paid_at,
          order_id, entered_by_staff_id, reference, description, status, created_at
        ) VALUES (
          'delivery', 6000, 'BDT', CURRENT_DATE, CURRENT_DATE,
          $1, $2, $3, 'Return courier fee', 'posted', NOW()
        );`,
        [orderId, testStaffId, `RET:${shipmentId}`],
      );

      const { token: csrfToken, cookie: sessionCookie } = await fetchCsrfToken();

      // Attempt duplicate submission
      const res = await app.inject({
        method: 'POST',
        url: `/api/v1/admin/orders/${orderId}/failed-delivery-cost`,
        headers: {
          origin,
          cookie: sessionCookie,
          'x-csrf-token': csrfToken,
          'x-staff-id': testStaffId,
        },
        payload: {
          shipmentId,
          outboundCourierMinor: 6000,
          returnCourierMinor: 6000,
          courierProvider: 'redx',
          disposition: 'restocked_saleable',
        },
      });

      expect(res.statusCode).toBe(409);
      const body = JSON.parse(res.body);
      expect(body.error?.message || body.message).toContain('already recorded');
    });

    it('rejects unauthenticated caller lacking staff identity', async () => {
      const orderId = randomUUID();
      const { token: csrfToken, cookie: sessionCookie } = await fetchCsrfToken();

      const res = await app.inject({
        method: 'POST',
        url: `/api/v1/admin/orders/${orderId}/failed-delivery-cost`,
        headers: {
          origin,
          cookie: sessionCookie,
          'x-csrf-token': csrfToken,
          // Missing x-staff-id
        },
        payload: {
          outboundCourierMinor: 6000,
          returnCourierMinor: 6000,
          disposition: 'restocked_saleable',
        },
      });

      expect(res.statusCode).toBe(401);
    });
  });

  // ===========================================================================
  // 3. DAMAGED STOCK DISPOSITION: asset reclassification, NOT operating expense
  // ===========================================================================
  describe('3. Damaged Inventory Asset Reclassification vs Write-Off', () => {
    it('reclassifies damaged stock to inventory_balances.damaged_quantity without routing loss to cash expenses', async () => {
      const { orderId } = await createTestOrder({
        fulfillmentStatus: 'failed_delivery',
        paymentStatus: 'unpaid',
        subtotalMinor: 200000,
        deliveryMinor: 10000,
      });

      const shipmentId = randomUUID();
      createdShipmentIds.add(shipmentId);
      createdExpenseReferences.add(`RET:${shipmentId}`);
      const variantId = '52d55041-d69c-4928-a1d8-deff9e11077b'; // Existing seeded variant

      // Record initial damaged quantity
      const initBalRes = await db.query<{ damaged_quantity: number }>(
        `SELECT damaged_quantity FROM inventory_balances WHERE variant_id = $1;`,
        [variantId],
      );
      const initialDamaged = initBalRes.rows[0]?.damaged_quantity ?? 0;
      initialDamagedQtyOfSeededVariant = initialDamaged;

      const varRes = await db.query<{ product_id: string }>(
        `SELECT product_id FROM variants WHERE id = $1;`,
        [variantId],
      );
      const productId = varRes.rows[0].product_id;

      await db.query(
        `INSERT INTO order_items (
          id, order_id, product_id, variant_id, category_id, line_number, name_snapshot, sku_snapshot,
          options_snapshot, quantity, unit_price_minor, line_subtotal_minor, discount_minor, tax_minor,
          line_total_minor, unit_cost, created_at
        ) VALUES (
          $1, $2, $3, $4, $5, 1, 'Embroidered Kurti', 'KURTI-01',
          '{}'::jsonb, 2, 100000, 200000, 0, 0,
          200000, 75000, NOW()
        );`,
        [randomUUID(), orderId, productId, variantId, defaultCategoryId],
      );

      await db.query(
        `INSERT INTO shipments (
          id, order_id, courier, merchant_account, booking_key,
          status, delivery_cost_minor, cod_expected_minor, delivery_cost_posted_at, created_at, updated_at
        ) VALUES (
          $1, $2, 'paperfly', 'default', $3,
          'failed_delivery', 7000, 0, NOW(), NOW(), NOW()
        );`,
        [shipmentId, orderId, `ship-dmg-${shipmentId}`],
      );

      const { token: csrfToken, cookie: sessionCookie } = await fetchCsrfToken();

      const res = await app.inject({
        method: 'POST',
        url: `/api/v1/admin/orders/${orderId}/failed-delivery-cost`,
        headers: {
          origin,
          cookie: sessionCookie,
          'x-csrf-token': csrfToken,
          'x-staff-id': testStaffId,
        },
        payload: {
          shipmentId,
          outboundCourierMinor: 7000,
          returnCourierMinor: 6000,
          courierProvider: 'paperfly',
          disposition: 'damaged',
          damagedWriteOffMinor: 150000, // Should NOT be inserted into expenses
          reason: 'Transit water damage in heavy rain',
        },
      });

      expect(res.statusCode).toBe(200);

      // Verify inventory balances: damaged_quantity incremented by 2
      const balRes = await db.query<{ damaged_quantity: number }>(
        `SELECT damaged_quantity FROM inventory_balances WHERE variant_id = $1;`,
        [variantId],
      );
      expect(balRes.rows[0].damaged_quantity).toBe(initialDamaged + 2);

      // Verify stock_movements created with kind = 'adjust' and damaged_delta = 2
      const moveRes = await db.query<{ kind: string; damaged_delta: number; reason: string }>(
        `SELECT kind, damaged_delta, reason FROM stock_movements WHERE variant_id = $1 ORDER BY created_at DESC LIMIT 1;`,
        [variantId],
      );
      expect(moveRes.rows[0].kind).toBe('adjust');
      expect(moveRes.rows[0].damaged_delta).toBe(2);
      expect(moveRes.rows[0].reason).toContain('Damaged stock reclassification');

      // Verify expenses table ONLY contains the return courier cost (6000), NEVER the 150000 inventory write-off
      const expRes = await db.query<{ amount_minor: string; category: string }>(
        `SELECT amount_minor, category FROM expenses WHERE reference = $1;`,
        [`RET:${shipmentId}`],
      );
      expect(expRes.rows.length).toBe(1);
      expect(Number(expRes.rows[0].amount_minor)).toBe(6000);
      expect(expRes.rows[0].category).toBe('delivery');
    });
  });

  // ===========================================================================
  // 4. COGS REVERSAL CONSERVATION ACROSS PARTIAL RETURNS
  // ===========================================================================
  describe('4. Mathematical COGS Reversal Conservation', () => {
    it('conserves exactly 100 poisha total COGS across three sequential 1-unit partial returns (33, 34, 33)', () => {
      // 3 delivered units, original recognized COGS = 100 poisha
      const rev1 = calculatePartialReturnCogsReversal({
        originalDeliveredQty: 3,
        totalOriginalCogsMinor: 100,
        priorReturnedQty: 0,
        incrementalReturnedQty: 1,
      });
      expect(rev1).toBe(33n);

      const rev2 = calculatePartialReturnCogsReversal({
        originalDeliveredQty: 3,
        totalOriginalCogsMinor: 100,
        priorReturnedQty: 1,
        incrementalReturnedQty: 1,
      });
      expect(rev2).toBe(34n);

      const rev3 = calculatePartialReturnCogsReversal({
        originalDeliveredQty: 3,
        totalOriginalCogsMinor: 100,
        priorReturnedQty: 2,
        incrementalReturnedQty: 1,
      });
      expect(rev3).toBe(33n);

      // Cumulative sum must equal original total COGS exactly
      expect(rev1 + rev2 + rev3).toBe(100n);
    });
  });

  // ===========================================================================
  // 5. FINANCIAL INTEGRITY: Missing Cost Snapshot & Zero-Cost Item Handling
  // ===========================================================================
  describe('5. Financial Integrity: Missing Cost Snapshot & Zero-Cost Item Handling', () => {
    it('throws 422 UnprocessableEntityException when delivered shipment item lacks unit_cost snapshot', async () => {
      const { orderId } = await createTestOrder({
        fulfillmentStatus: 'delivered',
        paymentStatus: 'paid',
        subtotalMinor: 150000,
        deliveryMinor: 6000,
      });

      const variantId = '52d55041-d69c-4928-a1d8-deff9e11077b';
      const varRes = await db.query<{ product_id: string }>(
        `SELECT product_id FROM variants WHERE id = $1;`,
        [variantId],
      );
      const productId = varRes.rows[0].product_id;

      const orderItemId = randomUUID();
      await db.query(
        `INSERT INTO order_items (
          id, order_id, product_id, variant_id, category_id, line_number, name_snapshot, sku_snapshot,
          options_snapshot, quantity, unit_price_minor, line_subtotal_minor, discount_minor, tax_minor,
          line_total_minor, unit_cost, created_at
        ) VALUES (
          $1, $2, $3, $4, $5, 1, 'Delivered Item', 'DELIV-01',
          '{}'::jsonb, 1, 150000, 150000, 0, 0,
          150000, 50000, NOW()
        );`,
        [orderItemId, orderId, productId, variantId, defaultCategoryId],
      );

      const shipmentId = randomUUID();
      const pastDeliveredAt = new Date(Date.now() - 60000).toISOString();
      await db.query(
        `INSERT INTO shipments (
          id, order_id, courier, merchant_account, booking_key,
          status, delivery_cost_minor, cod_expected_minor, delivered_at, created_at, updated_at
        ) VALUES (
          $1, $2, 'Pathao', 'default', $3,
          'delivered', 6000, 0, $4, NOW(), NOW()
        );`,
        [shipmentId, orderId, `book-missing-${shipmentId}`, pastDeliveredAt],
      );

      // Seed delivered shipment item with NULL unit_cost
      await db.query(
        `INSERT INTO shipment_items (
          id, shipment_id, order_item_id, quantity, unit_cost,
          merchandise_minor, discount_minor, tax_minor, delivery_revenue_minor, created_at
        ) VALUES (
          $1, $2, $3, 1, NULL,
          150000, 0, 0, 0, NOW()
        );`,
        [randomUUID(), shipmentId, orderItemId],
      );

      const filterWindow = {
        from: new Date(Date.now() - 3600000).toISOString(),
        to: new Date(Date.now() + 3600000).toISOString(),
      };

      await expect(profitabilityService.getProfitabilityOverview(filterWindow)).rejects.toThrow(
        UnprocessableEntityException,
      );

      try {
        await profitabilityService.getProfitabilityOverview(filterWindow);
      } catch (err: any) {
        expect(err.message).toContain('Financial integrity violation');
        expect(err.message).toContain('lack historical unit_cost snapshots');
      }
    });

    it('correctly processes delivered promotional item with zero unit_cost without throwing', async () => {
      const { orderId } = await createTestOrder({
        fulfillmentStatus: 'delivered',
        paymentStatus: 'paid',
        subtotalMinor: 0,
        deliveryMinor: 6000,
      });

      const variantId = '52d55041-d69c-4928-a1d8-deff9e11077b';
      const varRes = await db.query<{ product_id: string }>(
        `SELECT product_id FROM variants WHERE id = $1;`,
        [variantId],
      );
      const productId = varRes.rows[0].product_id;

      // Seed promotional item with 0 unit_cost
      await db.query(
        `INSERT INTO order_items (
          id, order_id, product_id, variant_id, category_id, line_number, name_snapshot, sku_snapshot,
          options_snapshot, quantity, unit_price_minor, line_subtotal_minor, discount_minor, tax_minor,
          line_total_minor, unit_cost, created_at
        ) VALUES (
          $1, $2, $3, $4, $5, 1, 'Free Promotional Gift', 'FREE-GIFT-01',
          '{}'::jsonb, 1, 0, 0, 0, 0,
          0, 0, NOW()
        );`,
        [randomUUID(), orderId, productId, variantId, defaultCategoryId],
      );

      const financials = await profitabilityService.getOrderFinancials(orderId);
      expect(financials.totalCogsMinor).toBe(0);
      expect(financials.netMerchandiseRevenueMinor).toBe(0);
      expect(financials.recognizedProductProfitMinor).toBe(0);
    });
  });

  // ===========================================================================
  // 6. MOVING WAC CONSERVATION: Sequential Single-Unit Dispatches
  // ===========================================================================
  describe('6. Moving WAC Terminal Remainder Conservation (33 + 33 + 34 = 100 poisha)', () => {
    it('conserves 100 poisha total acquisition cost across sequential single-unit dispatches (33 + 33 + 34 = 100)', async () => {
      const testVariantId = randomUUID();

      const varRes = await db.query<{ product_id: string }>(
        `SELECT product_id FROM variants WHERE id = $1;`,
        ['52d55041-d69c-4928-a1d8-deff9e11077b'],
      );
      const productId = varRes.rows[0].product_id;

      // Create isolated test variant conforming to 0004_catalog_domain.sql schema
      await db.query(
        `INSERT INTO variants (
          id, product_id, sku, option_signature, price_minor, compare_at_minor,
          low_stock_threshold, status, revision, updated_at, created_at
        ) VALUES (
          $1, $2, $3, $4, 5000, 5000,
          0, 'active', 1, NOW(), NOW()
        );`,
        [testVariantId, productId, `SKU-WAC-${testVariantId.substring(0, 8)}`, `sig-${testVariantId.substring(0, 8)}`],
      );

      // Total inventory: 3 units. Initial WAC: 33.333333 poisha.
      await db.query(
        `INSERT INTO inventory_balances (
          variant_id, sellable_on_hand, reserved_quantity, quarantine_quantity, damaged_quantity,
          weighted_average_cost, revision, created_at, updated_at
        ) VALUES (
          $1, 3, 3, 0, 0,
          '33.333333', 1, NOW(), NOW()
        );`,
        [testVariantId],
      );

      // Inflow receipt: 3 units acquired for 100 poisha total (ROUND(3 * 33.333333) = 100 poisha)
      await db.query(
        `INSERT INTO stock_movements (
          variant_id, reservation_id, shipment_item_id, actor_staff_id,
          operation_key, kind, sellable_delta, reserved_delta,
          quarantine_delta, damaged_delta, unit_cost, reason,
          occurred_at, created_at
        ) VALUES (
          $1, NULL, NULL, $2,
          $3, 'receive', 3, 0,
          0, 0, '33.333333', 'Initial batch receipt (100 poisha total)',
          NOW(), NOW()
        );`,
        [testVariantId, testStaffId, `rec-${testVariantId}`],
      );

      const dispatchedCosts: number[] = [];

      // Execute 3 sequential single-unit dispatches
      for (let step = 1; step <= 3; step++) {
        const { orderId } = await createTestOrder({
          fulfillmentStatus: 'confirmed',
          paymentStatus: 'paid',
          subtotalMinor: 5000,
          deliveryMinor: 6000,
        });

        const orderItemId = randomUUID();
        await db.query(
          `INSERT INTO order_items (
            id, order_id, product_id, variant_id, category_id, line_number, name_snapshot, sku_snapshot,
            options_snapshot, quantity, unit_price_minor, line_subtotal_minor, discount_minor, tax_minor,
            line_total_minor, unit_cost, created_at
          ) VALUES (
            $1, $2, $3, $4, $5, 1, 'WAC Item', $6,
            '{}'::jsonb, 1, 5000, 5000, 0, 0,
            5000, '33.333333', NOW()
          );`,
          [orderItemId, orderId, productId, testVariantId, defaultCategoryId, `SKU-WAC-${step}`],
        );

        // Active reservation for this single-unit dispatch
        const reservationId = randomUUID();
        await db.query(
          `INSERT INTO stock_reservations (
            id, order_item_id, variant_id, quantity, status, operation_key, updated_at, created_at
          ) VALUES (
            $1, $2, $3, 1, 'active', $4, NOW(), NOW()
          );`,
          [reservationId, orderItemId, testVariantId, `hold-${orderItemId}`],
        );

        const shipmentId = randomUUID();

        await db.query(
          `INSERT INTO shipments (
            id, order_id, courier, merchant_account, booking_key,
            status, delivery_cost_minor, cod_expected_minor, created_at, updated_at
          ) VALUES (
            $1, $2, 'Pathao', 'default', $3,
            'booked', 6000, 0, NOW(), NOW()
          );`,
          [shipmentId, orderId, `book-${shipmentId}`],
        );

        const shipmentItemId = randomUUID();
        await db.query(
          `INSERT INTO shipment_items (
            id, shipment_id, order_item_id, quantity, unit_cost,
            merchandise_minor, discount_minor, tax_minor, delivery_revenue_minor, created_at
          ) VALUES (
            $1, $2, $3, 1, NULL,
            5000, 0, 0, 0, NOW()
          );`,
          [shipmentItemId, shipmentId, orderItemId],
        );

        const shipmentRow = (
          await db.query<ShipmentRecord>(`SELECT * FROM shipments WHERE id = $1;`, [shipmentId])
        ).rows[0];
        const etag = bookingService.computeShipmentETag(shipmentRow);

        await eventService.recordShipmentEvent(
          shipmentId,
          etag,
          randomUUID(),
          { status: 'shipped', occurredAt: new Date().toISOString() },
          staffFullFinance,
        );

        // Read back the frozen unit_cost on the shipment item
        const updatedItemRes = await db.query<{ unit_cost: string }>(
          `SELECT unit_cost FROM shipment_items WHERE id = $1;`,
          [shipmentItemId],
        );
        const frozenUnitCostStr = updatedItemRes.rows[0].unit_cost;
        const cogsMinor = Math.round(Number(frozenUnitCostStr) * 1);
        dispatchedCosts.push(cogsMinor);
      }

      // First dispatch: 1 unit @ 33.333333 -> 33 poisha
      expect(dispatchedCosts[0]).toBe(33);
      // Second dispatch: 1 unit @ 33.333333 -> 33 poisha
      expect(dispatchedCosts[1]).toBe(33);
      // Third dispatch: terminal remaining unit absorbs residual (100 - 66 = 34) -> 34 poisha
      expect(dispatchedCosts[2]).toBe(34);

      // Total recognized COGS must equal total acquisition cost: 33 + 33 + 34 = 100 poisha
      const totalDispatchedCogs = dispatchedCosts.reduce((a, b) => a + b, 0);
      expect(totalDispatchedCogs).toBe(100);

      // Final sellable stock must be 0
      const balRes = await db.query<{ sellable_on_hand: number }>(
        `SELECT sellable_on_hand FROM inventory_balances WHERE variant_id = $1;`,
        [testVariantId],
      );
      expect(balRes.rows[0].sellable_on_hand).toBe(0);
    }, 60000);

    it('conserves acquisition value when damage transfer precedes terminal dispatch (33 damaged + 67 dispatched = 100 poisha)', async () => {
      const testVariantId = randomUUID();

      const varRes = await db.query<{ product_id: string }>(
        `SELECT product_id FROM variants WHERE id = $1;`,
        ['52d55041-d69c-4928-a1d8-deff9e11077b'],
      );
      const productId = varRes.rows[0].product_id;

      // 1. Create variant conforming to 0004_catalog_domain.sql schema
      await db.query(
        `INSERT INTO variants (
          id, product_id, sku, option_signature, price_minor, compare_at_minor,
          low_stock_threshold, status, revision, updated_at, created_at
        ) VALUES (
          $1, $2, $3, $4, 5000, 5000,
          0, 'active', 1, NOW(), NOW()
        );`,
        [testVariantId, productId, `SKU-WAC-DMG-${testVariantId.substring(0, 8)}`, `sig-dmg-${testVariantId.substring(0, 8)}`],
      );

      // 2. Initial balance: 3 units acquired for 100 poisha total (initial WAC = 33.333333 poisha)
      await db.query(
        `INSERT INTO inventory_balances (
          variant_id, sellable_on_hand, reserved_quantity, quarantine_quantity, damaged_quantity,
          weighted_average_cost, revision, created_at, updated_at
        ) VALUES (
          $1, 3, 2, 0, 0,
          '33.333333', 1, NOW(), NOW()
        );`,
        [testVariantId],
      );

      // Inflow receipt: 3 units acquired for 100 poisha total
      await db.query(
        `INSERT INTO stock_movements (
          variant_id, reservation_id, shipment_item_id, actor_staff_id,
          operation_key, kind, sellable_delta, reserved_delta,
          quarantine_delta, damaged_delta, unit_cost, reason,
          occurred_at, created_at
        ) VALUES (
          $1, NULL, NULL, $2,
          $3, 'receive', 3, 0,
          0, 0, '33.333333', 'Initial batch receipt (100 poisha total)',
          NOW(), NOW()
        );`,
        [testVariantId, testStaffId, `rec-dmg-${testVariantId}`],
      );

      // 3. Transfer 1 unit from sellable to damaged (kind = 'adjust', sellable_delta = -1, damaged_delta = 1)
      await db.query(
        `INSERT INTO stock_movements (
          variant_id, reservation_id, shipment_item_id, actor_staff_id,
          operation_key, kind, sellable_delta, reserved_delta,
          quarantine_delta, damaged_delta, unit_cost, reason,
          occurred_at, created_at
        ) VALUES (
          $1, NULL, NULL, $2,
          $3, 'adjust', -1, 0,
          0, 1, '33.333333', 'Damage inspection transfer',
          NOW(), NOW()
        );`,
        [testVariantId, testStaffId, `adj-dmg-${testVariantId}`],
      );

      await db.query(
        `UPDATE inventory_balances
         SET sellable_on_hand = 2,
             damaged_quantity = 1,
             revision = revision + 1,
             updated_at = NOW()
         WHERE variant_id = $1;`,
        [testVariantId],
      );

      // 4. Dispatch the remaining 2 units in a single shipment
      const { orderId } = await createTestOrder({
        fulfillmentStatus: 'confirmed',
        paymentStatus: 'paid',
        subtotalMinor: 10000,
        deliveryMinor: 6000,
      });

      const orderItemId = randomUUID();
      await db.query(
        `INSERT INTO order_items (
          id, order_id, product_id, variant_id, category_id, line_number, name_snapshot, sku_snapshot,
          options_snapshot, quantity, unit_price_minor, line_subtotal_minor, discount_minor, tax_minor,
          line_total_minor, unit_cost, created_at
        ) VALUES (
          $1, $2, $3, $4, $5, 1, 'WAC Damaged Scenario Item', $6,
          '{}'::jsonb, 2, 5000, 10000, 0, 0,
          10000, '33.333333', NOW()
        );`,
        [orderItemId, orderId, productId, testVariantId, defaultCategoryId, `SKU-WAC-DMG-ITEM`],
      );

      const reservationId = randomUUID();
      await db.query(
        `INSERT INTO stock_reservations (
          id, order_item_id, variant_id, quantity, status, operation_key, updated_at, created_at
        ) VALUES (
          $1, $2, $3, 2, 'active', $4, NOW(), NOW()
        );`,
        [reservationId, orderItemId, testVariantId, `hold-${orderItemId}`],
      );

      const shipmentId = randomUUID();
      await db.query(
        `INSERT INTO shipments (
          id, order_id, courier, merchant_account, booking_key,
          status, delivery_cost_minor, cod_expected_minor, created_at, updated_at
        ) VALUES (
          $1, $2, 'Pathao', 'default', $3,
          'booked', 6000, 0, NOW(), NOW()
        );`,
        [shipmentId, orderId, `book-${shipmentId}`],
      );

      const shipmentItemId = randomUUID();
      await db.query(
        `INSERT INTO shipment_items (
          id, shipment_id, order_item_id, quantity, unit_cost,
          merchandise_minor, discount_minor, tax_minor, delivery_revenue_minor, created_at
        ) VALUES (
          $1, $2, $3, 2, NULL,
          10000, 0, 0, 0, NOW()
        );`,
        [shipmentItemId, shipmentId, orderItemId],
      );

      const shipmentRow = (
        await db.query<ShipmentRecord>(`SELECT * FROM shipments WHERE id = $1;`, [shipmentId])
      ).rows[0];
      const etag = bookingService.computeShipmentETag(shipmentRow);

      await eventService.recordShipmentEvent(
        shipmentId,
        etag,
        randomUUID(),
        { status: 'shipped', occurredAt: new Date().toISOString() },
        staffFullFinance,
      );

      // 5. Read back frozen unit_cost
      const updatedItemRes = await db.query<{ unit_cost: string }>(
        `SELECT unit_cost FROM shipment_items WHERE id = $1;`,
        [shipmentItemId],
      );
      const frozenUnitCostStr = updatedItemRes.rows[0].unit_cost;
      // Remaining cost = 100 inflow - 33 damage = 67 poisha across 2 units = 33.500000 each
      expect(frozenUnitCostStr).toBe('33.500000');
      const cogsDispatched = Math.round(Number(frozenUnitCostStr) * 2);
      expect(cogsDispatched).toBe(67);

      // Total recognized: 67 dispatched + 33 damaged = 100 poisha exactly!
      expect(cogsDispatched + 33).toBe(100);

      const balCheck = await db.query<{ sellable_on_hand: number; damaged_quantity: number }>(
        `SELECT sellable_on_hand, damaged_quantity FROM inventory_balances WHERE variant_id = $1;`,
        [testVariantId],
      );
      expect(balCheck.rows[0].sellable_on_hand).toBe(0);
      expect(balCheck.rows[0].damaged_quantity).toBe(1);
    }, 60000);
  });
});
