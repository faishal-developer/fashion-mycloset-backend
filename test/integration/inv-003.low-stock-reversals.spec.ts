import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest';
import { Test, type TestingModule } from '@nestjs/testing';
import {
  FastifyAdapter,
  type NestFastifyApplication,
} from '@nestjs/platform-fastify';
import { randomUUID } from 'node:crypto';
import { AppModule } from '../../src/app.module.js';
import { setupApp } from '../../src/modules/platform/setup.js';
import { PermissionEvaluatorService } from '../../src/modules/identity/permission-evaluator.service.js';
import type { EffectiveStaffAuthority } from '../../src/modules/identity/identity.types.js';
import { InventoryService } from '../../src/modules/inventory/inventory.service.js';

describe('INV-003: Low-Stock Lists, Thresholds & Guarded Reversals Integration Tests', () => {
  let app: NestFastifyApplication;
  let inventoryService: InventoryService;

  // Staff Authorities
  const staffSuperAdmin: EffectiveStaffAuthority = {
    staffId: '00000000-0000-4000-8000-000000000001',
    userId: '00000000-0000-4000-8000-000000000011',
    roleCode: 'super_admin',
    staffStatus: 'active',
    userStatus: 'active',
    permissionRevision: 1,
    isSuperAdmin: true,
    isGovernance: true,
    permissions: new Set(['*']),
    hasPermission: () => true,
    hasAllPermissions: () => true,
  };

  const staffInventoryOnly: EffectiveStaffAuthority = {
    staffId: '00000000-0000-4000-8000-000000000002',
    userId: '00000000-0000-4000-8000-000000000012',
    roleCode: 'admin',
    staffStatus: 'active',
    userStatus: 'active',
    permissionRevision: 1,
    isSuperAdmin: false,
    isGovernance: false,
    permissions: new Set(['inventory.view', 'inventory.manage']),
    hasPermission: (code: string) =>
      ['inventory.view', 'inventory.manage'].includes(code),
    hasAllPermissions: (...codes: string[]) =>
      codes.every((c) => ['inventory.view', 'inventory.manage'].includes(c)),
  };

  const staffInventoryAndFinance: EffectiveStaffAuthority = {
    staffId: '00000000-0000-4000-8000-000000000003',
    userId: '00000000-0000-4000-8000-000000000013',
    roleCode: 'admin',
    staffStatus: 'active',
    userStatus: 'active',
    permissionRevision: 1,
    isSuperAdmin: false,
    isGovernance: false,
    permissions: new Set([
      'inventory.view',
      'inventory.manage',
      'finance.view',
    ]),
    hasPermission: (code: string) =>
      ['inventory.view', 'inventory.manage', 'finance.view'].includes(code),
    hasAllPermissions: (...codes: string[]) =>
      codes.every((c) =>
        ['inventory.view', 'inventory.manage', 'finance.view'].includes(c),
      ),
  };

  const staffViewOnly: EffectiveStaffAuthority = {
    staffId: '00000000-0000-4000-8000-000000000004',
    userId: '00000000-0000-4000-8000-000000000014',
    roleCode: 'maker_agent',
    staffStatus: 'active',
    userStatus: 'active',
    permissionRevision: 1,
    isSuperAdmin: false,
    isGovernance: false,
    permissions: new Set(['inventory.view']),
    hasPermission: (code: string) => code === 'inventory.view',
    hasAllPermissions: (...codes: string[]) =>
      codes.every((c) => c === 'inventory.view'),
  };

  const staffUnauthorized: EffectiveStaffAuthority = {
    staffId: '00000000-0000-4000-8000-000000000005',
    userId: '00000000-0000-4000-8000-000000000015',
    roleCode: 'maker_agent',
    staffStatus: 'active',
    userStatus: 'active',
    permissionRevision: 1,
    isSuperAdmin: false,
    isGovernance: false,
    permissions: new Set(['content.view']),
    hasPermission: (code: string) => code === 'content.view',
    hasAllPermissions: (...codes: string[]) =>
      codes.every((c) => c === 'content.view'),
  };

  const mockPermissionEvaluator = {
    evaluateAuthority: async (
      staffId: string,
    ): Promise<EffectiveStaffAuthority> => {
      if (staffId === staffSuperAdmin.staffId) return staffSuperAdmin;
      if (staffId === staffInventoryOnly.staffId) return staffInventoryOnly;
      if (staffId === staffInventoryAndFinance.staffId)
        return staffInventoryAndFinance;
      if (staffId === staffViewOnly.staffId) return staffViewOnly;
      if (staffId === staffUnauthorized.staffId) return staffUnauthorized;
      throw new Error(`Unknown test staffId: ${staffId}`);
    },
  };

  beforeAll(async () => {
    const moduleRef: TestingModule = await Test.createTestingModule({
      imports: [AppModule],
    })
      .overrideProvider(PermissionEvaluatorService)
      .useValue(mockPermissionEvaluator)
      .compile();

    inventoryService = moduleRef.get(InventoryService);

    const adapter = new FastifyAdapter();
    app = moduleRef.createNestApplication<NestFastifyApplication>(adapter);
    setupApp(app);
    await app.init();
    await app.getHttpAdapter().getInstance().ready();
  });

  afterAll(async () => {
    await app.close();
  });

  beforeEach(() => {
    inventoryService.resetMemoryStore();
  });

  const getStaffCsrfToken = async (): Promise<string> => {
    const res = await app.inject({
      method: 'GET',
      url: '/api/v1/session/csrf?audience=staff',
      headers: { origin: 'http://localhost:3000' },
    });
    expect(res.statusCode).toBe(200);
    const body = JSON.parse(res.body);
    return body.csrfToken ?? body.data?.csrfToken;
  };

  describe('1. Access Control & Permission Gates', () => {
    it('returns 401 AUTH_REQUIRED when accessing GET /admin/inventory unauthenticated', async () => {
      const res = await app.inject({
        method: 'GET',
        url: '/api/v1/admin/inventory',
      });
      expect(res.statusCode).toBe(401);
      const body = JSON.parse(res.body);
      expect(body.error.code).toBe('AUTH_REQUIRED');
    });

    it('returns 403 PERMISSION_DENIED when staff lacks inventory.view on GET /admin/inventory', async () => {
      const res = await app.inject({
        method: 'GET',
        url: '/api/v1/admin/inventory',
        headers: {
          'x-staff-id': staffUnauthorized.staffId,
        },
      });
      expect(res.statusCode).toBe(403);
      const body = JSON.parse(res.body);
      expect(body.error.code).toBe('PERMISSION_DENIED');
    });

    it('returns 401 AUTH_REQUIRED when accessing GET /admin/inventory/low-stock unauthenticated', async () => {
      const res = await app.inject({
        method: 'GET',
        url: '/api/v1/admin/inventory/low-stock',
      });
      expect(res.statusCode).toBe(401);
      const body = JSON.parse(res.body);
      expect(body.error.code).toBe('AUTH_REQUIRED');
    });

    it('returns 403 PERMISSION_DENIED when staff lacks inventory.view on GET /admin/inventory/low-stock', async () => {
      const res = await app.inject({
        method: 'GET',
        url: '/api/v1/admin/inventory/low-stock',
        headers: {
          'x-staff-id': staffUnauthorized.staffId,
        },
      });
      expect(res.statusCode).toBe(403);
    });

    it('returns 403 PERMISSION_DENIED when staff lacks inventory.manage on PATCH /admin/inventory/:variantId/threshold', async () => {
      const csrf = await getStaffCsrfToken();
      const variantId = randomUUID();
      const res = await app.inject({
        method: 'PATCH',
        url: `/api/v1/admin/inventory/${variantId}/threshold`,
        headers: {
          'x-staff-id': staffViewOnly.staffId,
          'x-csrf-token': csrf,
          origin: 'http://localhost:3000',
          'if-match': '"any"',
        },
        payload: { lowStockThreshold: 10 },
      });
      expect(res.statusCode).toBe(403);
    });

    it('returns 403 PERMISSION_DENIED when staff lacks inventory.manage on POST /admin/stock-movements/:movementId/reversal', async () => {
      const csrf = await getStaffCsrfToken();
      const movementId = randomUUID();
      const res = await app.inject({
        method: 'POST',
        url: `/api/v1/admin/stock-movements/${movementId}/reversal`,
        headers: {
          'x-staff-id': staffViewOnly.staffId,
          'x-csrf-token': csrf,
          origin: 'http://localhost:3000',
          'idempotency-key': randomUUID(),
        },
        payload: { reason: 'Wrong stock recorded' },
      });
      expect(res.statusCode).toBe(403);
    });
  });

  describe('2. Inventory Listing & Availability Filtering (GET /admin/inventory)', () => {
    const catClothing = '00000000-0000-4000-8000-000000000010';
    const catBags = '00000000-0000-4000-8000-000000000020';

    let vidInStock: string;
    let vidLowStock: string;
    let vidStockout: string;

    beforeEach(() => {
      vidInStock = '11111111-1111-4000-8000-000000000001';
      vidLowStock = '22222222-2222-4000-8000-000000000002';
      vidStockout = '33333333-3333-4000-8000-000000000003';

      // 1. In stock: sellable 20, reserved 0 => available 20 > threshold 5
      inventoryService.seedMemoryVariant({
        variantId: vidInStock,
        productId: randomUUID(),
        sku: 'SILK-SHIRT-01',
        title: 'Silk Evening Shirt - M',
        lowStockThreshold: 5,
        categoryId: catClothing,
        sellableOnHand: 20,
        reservedQuantity: 0,
        weightedAverageCost: '250.000000',
      });

      // 2. Low stock: sellable 10, reserved 6 => available 4 <= threshold 5
      inventoryService.seedMemoryVariant({
        variantId: vidLowStock,
        productId: randomUUID(),
        sku: 'LEATHER-BAG-01',
        title: 'Leather Tote Bag - Black',
        lowStockThreshold: 5,
        categoryId: catBags,
        sellableOnHand: 10,
        reservedQuantity: 6,
        weightedAverageCost: '1200.000000',
      });

      // 3. Stockout: sellable 0, reserved 0 => available 0
      inventoryService.seedMemoryVariant({
        variantId: vidStockout,
        productId: randomUUID(),
        sku: 'SILK-SCARF-01',
        title: 'Silk Scarf - Red',
        lowStockThreshold: 3,
        categoryId: catClothing,
        sellableOnHand: 0,
        reservedQuantity: 0,
        weightedAverageCost: '100.000000',
      });
    });

    it('returns all items with availableQuantity, isLowStock, isStockout flags computed accurately', async () => {
      const res = await app.inject({
        method: 'GET',
        url: '/api/v1/admin/inventory',
        headers: { 'x-staff-id': staffViewOnly.staffId },
      });
      expect(res.statusCode).toBe(200);
      const body = JSON.parse(res.body);

      expect(body.data).toHaveLength(3);

      const inStock = body.data.find((i: any) => i.variantId === vidInStock);
      expect(inStock.availableQuantity).toBe(20);
      expect(inStock.isLowStock).toBe(false);
      expect(inStock.isStockout).toBe(false);

      const lowStock = body.data.find((i: any) => i.variantId === vidLowStock);
      expect(lowStock.availableQuantity).toBe(4);
      expect(lowStock.isLowStock).toBe(true);
      expect(lowStock.isStockout).toBe(false);

      const stockout = body.data.find((i: any) => i.variantId === vidStockout);
      expect(stockout.availableQuantity).toBe(0);
      expect(stockout.isLowStock).toBe(true);
      expect(stockout.isStockout).toBe(true);
    });

    it('redacts weightedAverageCost for staff without finance.view and reveals it for staff with finance.view', async () => {
      // 1. Without finance.view
      const resNoFinance = await app.inject({
        method: 'GET',
        url: '/api/v1/admin/inventory',
        headers: { 'x-staff-id': staffInventoryOnly.staffId },
      });
      const bodyNoFinance = JSON.parse(resNoFinance.body);
      expect(bodyNoFinance.data[0].weightedAverageCost).toBeUndefined();

      // 2. With finance.view
      const resFinance = await app.inject({
        method: 'GET',
        url: '/api/v1/admin/inventory',
        headers: { 'x-staff-id': staffInventoryAndFinance.staffId },
      });
      const bodyFinance = JSON.parse(resFinance.body);
      expect(bodyFinance.data[0].weightedAverageCost).toBeDefined();
    });

    it('filters by availability=in_stock', async () => {
      const res = await app.inject({
        method: 'GET',
        url: '/api/v1/admin/inventory?availability=in_stock',
        headers: { 'x-staff-id': staffViewOnly.staffId },
      });
      const body = JSON.parse(res.body);
      expect(body.data).toHaveLength(2); // vidInStock (20) & vidLowStock (4)
      expect(body.data.every((i: any) => i.availableQuantity > 0)).toBe(true);
    });

    it('filters by availability=low_stock', async () => {
      const res = await app.inject({
        method: 'GET',
        url: '/api/v1/admin/inventory?availability=low_stock',
        headers: { 'x-staff-id': staffViewOnly.staffId },
      });
      const body = JSON.parse(res.body);
      expect(body.data).toHaveLength(2); // vidLowStock (4 <= 5) & vidStockout (0 <= 3)
      expect(body.data.every((i: any) => i.isLowStock)).toBe(true);
    });

    it('filters by availability=out_of_stock', async () => {
      const res = await app.inject({
        method: 'GET',
        url: '/api/v1/admin/inventory?availability=out_of_stock',
        headers: { 'x-staff-id': staffViewOnly.staffId },
      });
      const body = JSON.parse(res.body);
      expect(body.data).toHaveLength(1);
      expect(body.data[0].variantId).toBe(vidStockout);
      expect(body.data[0].isStockout).toBe(true);
    });

    it('searches by q filter matching SKU and title', async () => {
      const res = await app.inject({
        method: 'GET',
        url: '/api/v1/admin/inventory?q=LEATHER',
        headers: { 'x-staff-id': staffViewOnly.staffId },
      });
      const body = JSON.parse(res.body);
      expect(body.data).toHaveLength(1);
      expect(body.data[0].variantId).toBe(vidLowStock);
    });

    it('filters by categoryId', async () => {
      const res = await app.inject({
        method: 'GET',
        url: `/api/v1/admin/inventory?categoryId=${catBags}`,
        headers: { 'x-staff-id': staffViewOnly.staffId },
      });
      const body = JSON.parse(res.body);
      expect(body.data).toHaveLength(1);
      expect(body.data[0].variantId).toBe(vidLowStock);
    });

    it('rejects unknown query parameters with 422 VALIDATION_FAILED', async () => {
      const res = await app.inject({
        method: 'GET',
        url: '/api/v1/admin/inventory?bogusParam=true',
        headers: { 'x-staff-id': staffViewOnly.staffId },
      });
      expect(res.statusCode).toBe(422);
    });
  });

  describe('3. Derived Low-Stock & Stockout Visibility (GET /admin/inventory/low-stock)', () => {
    beforeEach(() => {
      // Seed 3 items:
      // Item 1: In stock (avail 30, thresh 5)
      inventoryService.seedMemoryVariant({
        variantId: 'aaaaaaaa-aaaa-4000-8000-000000000001',
        productId: randomUUID(),
        sku: 'NORMAL-01',
        title: 'Normal Item',
        lowStockThreshold: 5,
        sellableOnHand: 30,
        reservedQuantity: 0,
      });

      // Item 2: Low stock (avail 3, thresh 5)
      inventoryService.seedMemoryVariant({
        variantId: 'bbbbbbbb-bbbb-4000-8000-000000000002',
        productId: randomUUID(),
        sku: 'LOW-01',
        title: 'Low Stock Item',
        lowStockThreshold: 5,
        sellableOnHand: 3,
        reservedQuantity: 0,
      });

      // Item 3: Stockout (avail 0, thresh 5)
      inventoryService.seedMemoryVariant({
        variantId: 'cccccccc-cccc-4000-8000-000000000003',
        productId: randomUUID(),
        sku: 'ZERO-01',
        title: 'Zero Stockout Item',
        lowStockThreshold: 5,
        sellableOnHand: 0,
        reservedQuantity: 0,
      });
    });

    it('returns only items at or below lowStockThreshold', async () => {
      const res = await app.inject({
        method: 'GET',
        url: '/api/v1/admin/inventory/low-stock',
        headers: { 'x-staff-id': staffViewOnly.staffId },
      });
      expect(res.statusCode).toBe(200);
      const body = JSON.parse(res.body);

      // Should return Item 2 (avail 3) and Item 3 (avail 0), but NOT Item 1 (avail 30)
      expect(body.data).toHaveLength(2);
      expect(body.data.every((i: any) => i.isLowStock)).toBe(true);
    });

    it('filters strictly to out-of-stock items when stockoutOnly=true', async () => {
      const res = await app.inject({
        method: 'GET',
        url: '/api/v1/admin/inventory/low-stock?stockoutOnly=true',
        headers: { 'x-staff-id': staffViewOnly.staffId },
      });
      expect(res.statusCode).toBe(200);
      const body = JSON.parse(res.body);

      // Should return strictly Item 3 (avail 0)
      expect(body.data).toHaveLength(1);
      expect(body.data[0].variantId).toBe(
        'cccccccc-cccc-4000-8000-000000000003',
      );
      expect(body.data[0].isStockout).toBe(true);
    });
  });

  describe('4. Threshold Administration (PATCH /admin/inventory/:variantId/threshold)', () => {
    let variantId: string;
    let initialETag: string;

    beforeEach(() => {
      variantId = randomUUID();
      inventoryService.seedMemoryVariant({
        variantId,
        productId: randomUUID(),
        sku: 'THRESH-01',
        title: 'Threshold Test Variant',
        lowStockThreshold: 5,
        sellableOnHand: 8,
        reservedQuantity: 0,
      });
      initialETag = inventoryService.computeBalanceETag(variantId, 1);
    });

    it('successfully updates threshold, increments revision, updates ETag, and recomputes isLowStock', async () => {
      const csrf = await getStaffCsrfToken();

      // Initially: available 8 > threshold 5 => isLowStock = false
      const initialGet = await app.inject({
        method: 'GET',
        url: `/api/v1/admin/inventory/${variantId}`,
        headers: { 'x-staff-id': staffViewOnly.staffId },
      });
      expect(JSON.parse(initialGet.body).data.isLowStock).toBe(false);

      // Update threshold to 10 (since available 8 <= 10, isLowStock should become true!)
      const res = await app.inject({
        method: 'PATCH',
        url: `/api/v1/admin/inventory/${variantId}/threshold`,
        headers: {
          'x-staff-id': staffInventoryOnly.staffId,
          'x-csrf-token': csrf,
          origin: 'http://localhost:3000',
          'if-match': initialETag,
        },
        payload: { lowStockThreshold: 10 },
      });

      expect(res.statusCode).toBe(200);
      const body = JSON.parse(res.body);
      expect(body.data.lowStockThreshold).toBe(10);
      expect(body.data.isLowStock).toBe(true); // Now flagged as low stock!
      expect(body.data.revision).toBe(2);

      const newETag = res.headers.etag as string;
      expect(newETag).not.toBe(initialETag);
    });

    it('fails with 412 EDIT_CONFLICT on stale If-Match header', async () => {
      const csrf = await getStaffCsrfToken();
      const staleETag = inventoryService.computeBalanceETag(variantId, 999);

      const res = await app.inject({
        method: 'PATCH',
        url: `/api/v1/admin/inventory/${variantId}/threshold`,
        headers: {
          'x-staff-id': staffInventoryOnly.staffId,
          'x-csrf-token': csrf,
          origin: 'http://localhost:3000',
          'if-match': staleETag,
        },
        payload: { lowStockThreshold: 10 },
      });

      expect(res.statusCode).toBe(412);
      const body = JSON.parse(res.body);
      expect(body.error.code).toBe('EDIT_CONFLICT');
    });

    it('fails with 428 PRECONDITION_REQUIRED when If-Match is omitted', async () => {
      const csrf = await getStaffCsrfToken();

      const res = await app.inject({
        method: 'PATCH',
        url: `/api/v1/admin/inventory/${variantId}/threshold`,
        headers: {
          'x-staff-id': staffInventoryOnly.staffId,
          'x-csrf-token': csrf,
          origin: 'http://localhost:3000',
        },
        payload: { lowStockThreshold: 10 },
      });

      expect(res.statusCode).toBe(428);
      const body = JSON.parse(res.body);
      expect(body.error.code).toBe('PRECONDITION_REQUIRED');
    });

    it('fails with 422 VALIDATION_FAILED when lowStockThreshold is out of bounds (< 0 or > 10000)', async () => {
      const csrf = await getStaffCsrfToken();

      const resNegative = await app.inject({
        method: 'PATCH',
        url: `/api/v1/admin/inventory/${variantId}/threshold`,
        headers: {
          'x-staff-id': staffInventoryOnly.staffId,
          'x-csrf-token': csrf,
          origin: 'http://localhost:3000',
          'if-match': initialETag,
        },
        payload: { lowStockThreshold: -1 },
      });
      expect(resNegative.statusCode).toBe(422);

      const resTooLarge = await app.inject({
        method: 'PATCH',
        url: `/api/v1/admin/inventory/${variantId}/threshold`,
        headers: {
          'x-staff-id': staffInventoryOnly.staffId,
          'x-csrf-token': csrf,
          origin: 'http://localhost:3000',
          'if-match': initialETag,
        },
        payload: { lowStockThreshold: 10001 },
      });
      expect(resTooLarge.statusCode).toBe(422);
    });

    it('fails with 422 VALIDATION_FAILED on unknown body properties', async () => {
      const csrf = await getStaffCsrfToken();

      const res = await app.inject({
        method: 'PATCH',
        url: `/api/v1/admin/inventory/${variantId}/threshold`,
        headers: {
          'x-staff-id': staffInventoryOnly.staffId,
          'x-csrf-token': csrf,
          origin: 'http://localhost:3000',
          'if-match': initialETag,
        },
        payload: { lowStockThreshold: 10, unknownProp: 'foo' },
      });
      expect(res.statusCode).toBe(422);
    });
  });

  describe('5. Guarded Stock Movement Reversal (POST /admin/stock-movements/:movementId/reversal)', () => {
    let variantId: string;
    let initialETag: string;

    beforeEach(() => {
      variantId = randomUUID();
      inventoryService.seedMemoryVariant({
        variantId,
        productId: randomUUID(),
        sku: 'REV-01',
        title: 'Reversal Test Variant',
        lowStockThreshold: 5,
        sellableOnHand: 0,
        reservedQuantity: 0,
        quarantineQuantity: 0,
        damagedQuantity: 0,
        weightedAverageCost: '0.000000',
      });
      initialETag = inventoryService.computeBalanceETag(variantId, 1);
    });

    it('successfully reverses physical receive movement and unwinds weighted average cost', async () => {
      const csrf = await getStaffCsrfToken();

      // 1. Initial receive: 20 units @ 100.000000
      const recRes1 = await app.inject({
        method: 'POST',
        url: `/api/v1/admin/inventory/${variantId}/receipts`,
        headers: {
          'x-staff-id': staffInventoryAndFinance.staffId,
          'x-csrf-token': csrf,
          origin: 'http://localhost:3000',
          'if-match': initialETag,
          'idempotency-key': randomUUID(),
        },
        payload: {
          quantity: 20,
          unitCost: '100.000000',
          reason: 'Initial lot',
        },
      });
      expect(recRes1.statusCode).toBe(201);
      const etag1 = recRes1.headers.etag as string;

      // 2. Second receive: 10 units @ 160.000000
      // Math: (20 * 100 + 10 * 160) / 30 = (2000 + 1600) / 30 = 3600 / 30 = 120.000000
      const recRes2 = await app.inject({
        method: 'POST',
        url: `/api/v1/admin/inventory/${variantId}/receipts`,
        headers: {
          'x-staff-id': staffInventoryAndFinance.staffId,
          'x-csrf-token': csrf,
          origin: 'http://localhost:3000',
          'if-match': etag1,
          'idempotency-key': randomUUID(),
        },
        payload: { quantity: 10, unitCost: '160.000000', reason: 'Second lot' },
      });
      expect(recRes2.statusCode).toBe(201);
      const mov2 = JSON.parse(recRes2.body).data;
      expect(mov2.kind).toBe('receive');

      // Verify balance before reversal: 30 sellable @ 120.000000
      const beforeInv = await app.inject({
        method: 'GET',
        url: `/api/v1/admin/inventory/${variantId}`,
        headers: { 'x-staff-id': staffInventoryAndFinance.staffId },
      });
      expect(JSON.parse(beforeInv.body).data.sellableOnHand).toBe(30);
      expect(JSON.parse(beforeInv.body).data.weightedAverageCost).toBe(
        '120.000000',
      );

      // 3. Reverse Second Receive (10 units @ 160.000000)
      // Unwind Math: Total value = 30 * 120 = 3600. Subtract received: 10 * 160 = 1600.
      // Remaining value = 2000 for 20 units => new WAC = 100.000000!
      const revRes = await app.inject({
        method: 'POST',
        url: `/api/v1/admin/stock-movements/${mov2.id}/reversal`,
        headers: {
          'x-staff-id': staffInventoryAndFinance.staffId,
          'x-csrf-token': csrf,
          origin: 'http://localhost:3000',
          'idempotency-key': randomUUID(),
        },
        payload: { reason: 'Wrong quantity entered by warehouse team' },
      });

      expect(revRes.statusCode).toBe(201);
      const revBody = JSON.parse(revRes.body);
      expect(revBody.data.kind).toBe('reverse');
      expect(revBody.data.reversalOfId).toBe(mov2.id);
      expect(revBody.data.sellableDelta).toBe(-10);

      // Verify balance after reversal: 20 sellable @ 100.000000
      const afterInv = await app.inject({
        method: 'GET',
        url: `/api/v1/admin/inventory/${variantId}`,
        headers: { 'x-staff-id': staffInventoryAndFinance.staffId },
      });
      const afterData = JSON.parse(afterInv.body).data;
      expect(afterData.sellableOnHand).toBe(20);
      expect(afterData.weightedAverageCost).toBe('100.000000');
    });

    it('successfully reverses stock adjustment movement', async () => {
      const csrf = await getStaffCsrfToken();

      // Seed variant with 10 sellable, 5 damaged
      inventoryService.seedMemoryVariant({
        variantId,
        productId: randomUUID(),
        sku: 'ADJ-REV-01',
        title: 'Adjustment Reversal',
        lowStockThreshold: 5,
        sellableOnHand: 10,
        quarantineQuantity: 0,
        damagedQuantity: 5,
        weightedAverageCost: '50.000000',
      });
      const etag = inventoryService.computeBalanceETag(variantId, 1);

      // Adjust: move 2 from damaged to sellable (sellableDelta: +2, damagedDelta: -2)
      const adjRes = await app.inject({
        method: 'POST',
        url: `/api/v1/admin/inventory/${variantId}/adjustments`,
        headers: {
          'x-staff-id': staffInventoryOnly.staffId,
          'x-csrf-token': csrf,
          origin: 'http://localhost:3000',
          'if-match': etag,
          'idempotency-key': randomUUID(),
        },
        payload: {
          sellableDelta: 2,
          quarantineDelta: 0,
          damagedDelta: -2,
          reason: 'Repaired items',
        },
      });
      expect(adjRes.statusCode).toBe(201);
      const adjMov = JSON.parse(adjRes.body).data;

      // Reverse adjustment: should deduct 2 sellable, restore 2 damaged
      const revRes = await app.inject({
        method: 'POST',
        url: `/api/v1/admin/stock-movements/${adjMov.id}/reversal`,
        headers: {
          'x-staff-id': staffInventoryOnly.staffId,
          'x-csrf-token': csrf,
          origin: 'http://localhost:3000',
          'idempotency-key': randomUUID(),
        },
        payload: { reason: 'Items were not actually repaired' },
      });
      expect(revRes.statusCode).toBe(201);
      const revMov = JSON.parse(revRes.body).data;
      expect(revMov.sellableDelta).toBe(-2);
      expect(revMov.damagedDelta).toBe(2);

      // Verify balance restored to 10 sellable, 5 damaged
      const invRes = await app.inject({
        method: 'GET',
        url: `/api/v1/admin/inventory/${variantId}`,
        headers: { 'x-staff-id': staffInventoryOnly.staffId },
      });
      const invData = JSON.parse(invRes.body).data;
      expect(invData.sellableOnHand).toBe(10);
      expect(invData.damagedQuantity).toBe(5);
    });

    it('rejects attempt to reverse a movement a second time with 409 INVALID_TRANSITION (ALREADY_REVERSED)', async () => {
      const csrf = await getStaffCsrfToken();

      const recRes = await app.inject({
        method: 'POST',
        url: `/api/v1/admin/inventory/${variantId}/receipts`,
        headers: {
          'x-staff-id': staffInventoryOnly.staffId,
          'x-csrf-token': csrf,
          origin: 'http://localhost:3000',
          'if-match': initialETag,
          'idempotency-key': randomUUID(),
        },
        payload: { quantity: 10, unitCost: '50.000000', reason: 'Lot 1' },
      });
      const mov = JSON.parse(recRes.body).data;

      // First reversal
      const rev1 = await app.inject({
        method: 'POST',
        url: `/api/v1/admin/stock-movements/${mov.id}/reversal`,
        headers: {
          'x-staff-id': staffInventoryOnly.staffId,
          'x-csrf-token': csrf,
          origin: 'http://localhost:3000',
          'idempotency-key': randomUUID(),
        },
        payload: { reason: 'First reversal' },
      });
      expect(rev1.statusCode).toBe(201);

      // Second reversal attempt with different idempotency key
      const rev2 = await app.inject({
        method: 'POST',
        url: `/api/v1/admin/stock-movements/${mov.id}/reversal`,
        headers: {
          'x-staff-id': staffInventoryOnly.staffId,
          'x-csrf-token': csrf,
          origin: 'http://localhost:3000',
          'idempotency-key': randomUUID(),
        },
        payload: { reason: 'Second reversal attempt' },
      });
      expect(rev2.statusCode).toBe(409);
      expect(JSON.parse(rev2.body).error.code).toBe('INVALID_TRANSITION');
    });

    it('returns saved reversal movement on idempotent replay with identical Idempotency-Key', async () => {
      const csrf = await getStaffCsrfToken();

      const recRes = await app.inject({
        method: 'POST',
        url: `/api/v1/admin/inventory/${variantId}/receipts`,
        headers: {
          'x-staff-id': staffInventoryOnly.staffId,
          'x-csrf-token': csrf,
          origin: 'http://localhost:3000',
          'if-match': initialETag,
          'idempotency-key': randomUUID(),
        },
        payload: { quantity: 15, unitCost: '50.000000', reason: 'Lot 1' },
      });
      const mov = JSON.parse(recRes.body).data;

      const idempotencyKey = randomUUID();

      // First call
      const rev1 = await app.inject({
        method: 'POST',
        url: `/api/v1/admin/stock-movements/${mov.id}/reversal`,
        headers: {
          'x-staff-id': staffInventoryOnly.staffId,
          'x-csrf-token': csrf,
          origin: 'http://localhost:3000',
          'idempotency-key': idempotencyKey,
        },
        payload: { reason: 'Reversal' },
      });
      expect(rev1.statusCode).toBe(201);
      const revMov1 = JSON.parse(rev1.body).data;

      // Second call with same idempotency key
      const rev2 = await app.inject({
        method: 'POST',
        url: `/api/v1/admin/stock-movements/${mov.id}/reversal`,
        headers: {
          'x-staff-id': staffInventoryOnly.staffId,
          'x-csrf-token': csrf,
          origin: 'http://localhost:3000',
          'idempotency-key': idempotencyKey,
        },
        payload: { reason: 'Reversal' },
      });
      expect(rev2.statusCode).toBe(201);
      const revMov2 = JSON.parse(rev2.body).data;
      expect(revMov2.id).toBe(revMov1.id);

      // Verify stock was only deducted ONCE (15 - 15 = 0, NOT -15)
      const invRes = await app.inject({
        method: 'GET',
        url: `/api/v1/admin/inventory/${variantId}`,
        headers: { 'x-staff-id': staffInventoryOnly.staffId },
      });
      expect(JSON.parse(invRes.body).data.sellableOnHand).toBe(0);
    });

    it('rejects reversal with 409 STOCK_UNAVAILABLE when resulting sellable would fall below active reserved floor', async () => {
      const csrf = await getStaffCsrfToken();

      // Received 10 units
      const recRes = await app.inject({
        method: 'POST',
        url: `/api/v1/admin/inventory/${variantId}/receipts`,
        headers: {
          'x-staff-id': staffInventoryOnly.staffId,
          'x-csrf-token': csrf,
          origin: 'http://localhost:3000',
          'if-match': initialETag,
          'idempotency-key': randomUUID(),
        },
        payload: { quantity: 10, unitCost: '50.000000', reason: 'Lot 1' },
      });
      const mov = JSON.parse(recRes.body).data;

      // An order places a hold reserving 6 of those 10 units
      const bal = (inventoryService as any).memoryBalances.get(variantId);
      bal.reserved_quantity = 6;

      // Attempting to reverse the 10-unit receipt would leave 0 sellable < 6 reserved!
      const revRes = await app.inject({
        method: 'POST',
        url: `/api/v1/admin/stock-movements/${mov.id}/reversal`,
        headers: {
          'x-staff-id': staffInventoryOnly.staffId,
          'x-csrf-token': csrf,
          origin: 'http://localhost:3000',
          'idempotency-key': randomUUID(),
        },
        payload: { reason: 'Attempt reverse under reservation floor' },
      });

      expect(revRes.statusCode).toBe(409);
      expect(JSON.parse(revRes.body).error.code).toBe('STOCK_UNAVAILABLE');
    });

    it('rejects attempt to reverse non-reversible movement kind (ship, reserve, release) with 422 VALIDATION_FAILED', async () => {
      const csrf = await getStaffCsrfToken();

      // Add a fake 'ship' movement in memory
      const fakeShipId = randomUUID();
      const movList =
        (inventoryService as any).memoryMovements.get(variantId) ?? [];
      movList.push({
        id: fakeShipId,
        variant_id: variantId,
        reservation_id: null,
        shipment_item_id: randomUUID(),
        return_item_id: null,
        reversal_of_id: null,
        actor_staff_id: null,
        operation_key: 'ship:test',
        kind: 'ship',
        sellable_delta: -5,
        reserved_delta: -5,
        quarantine_delta: 0,
        damaged_delta: 0,
        unit_cost: '50.000000',
        reason: 'Shipment',
        occurred_at: new Date(),
        created_at: new Date(),
      });
      (inventoryService as any).memoryMovements.set(variantId, movList);

      const revRes = await app.inject({
        method: 'POST',
        url: `/api/v1/admin/stock-movements/${fakeShipId}/reversal`,
        headers: {
          'x-staff-id': staffInventoryOnly.staffId,
          'x-csrf-token': csrf,
          origin: 'http://localhost:3000',
          'idempotency-key': randomUUID(),
        },
        payload: { reason: 'Cannot reverse shipment generically' },
      });

      expect(revRes.statusCode).toBe(422);
      expect(JSON.parse(revRes.body).error.details[0].code).toBe(
        'UNSUPPORTED_MOVEMENT_KIND',
      );
    });

    it('rejects reversal with 422 VALIDATION_FAILED when Idempotency-Key header is missing', async () => {
      const csrf = await getStaffCsrfToken();
      const dummyId = randomUUID();

      const revRes = await app.inject({
        method: 'POST',
        url: `/api/v1/admin/stock-movements/${dummyId}/reversal`,
        headers: {
          'x-staff-id': staffInventoryOnly.staffId,
          'x-csrf-token': csrf,
          origin: 'http://localhost:3000',
        },
        payload: { reason: 'Missing idempotency key' },
      });

      expect(revRes.statusCode).toBe(422);
    });
  });
});
