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

describe('INV-001: Atomic Stock Receipts, Adjustments & Valuation Integration Tests', () => {
  let app: NestFastifyApplication;
  let inventoryService: InventoryService;

  // Staff Authorities for Test Cases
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

  // Has inventory.manage & inventory.view, but NO finance permissions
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

  // Has inventory.manage, inventory.view, AND finance.view permissions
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

  // View-only inventory staff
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

  // Completely unauthorized staff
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
    if (app) {
      await app.close();
    }
  });

  async function getStaffCsrfToken(): Promise<string> {
    const res = await app.inject({
      method: 'GET',
      url: '/api/v1/session/csrf?audience=staff',
      headers: { origin: 'http://localhost:3000' },
    });
    expect(res.statusCode).toBe(200);
    const body = JSON.parse(res.body);
    return body.csrfToken ?? body.data?.csrfToken;
  }

  describe('1. Access Control, Authentication & CSRF Invariants', () => {
    const dummyVariantId = randomUUID();

    it('rejects unauthenticated GET /admin/inventory/:variantId with 401 AUTH_REQUIRED', async () => {
      const res = await app.inject({
        method: 'GET',
        url: `/api/v1/admin/inventory/${dummyVariantId}`,
      });
      expect(res.statusCode).toBe(401);
      const body = JSON.parse(res.body);
      expect(body.error.code).toBe('AUTH_REQUIRED');
    });

    it('rejects unauthenticated POST receipts with valid CSRF with 401 AUTH_REQUIRED', async () => {
      const csrf = await getStaffCsrfToken();
      const res = await app.inject({
        method: 'POST',
        url: `/api/v1/admin/inventory/${dummyVariantId}/receipts`,
        headers: {
          'x-csrf-token': csrf,
          origin: 'http://localhost:3000',
        },
      });
      expect(res.statusCode).toBe(401);
      const body = JSON.parse(res.body);
      expect(body.error.code).toBe('AUTH_REQUIRED');
    });

    it('rejects unauthenticated POST adjustments with valid CSRF with 401 AUTH_REQUIRED', async () => {
      const csrf = await getStaffCsrfToken();
      const res = await app.inject({
        method: 'POST',
        url: `/api/v1/admin/inventory/${dummyVariantId}/adjustments`,
        headers: {
          'x-csrf-token': csrf,
          origin: 'http://localhost:3000',
        },
      });
      expect(res.statusCode).toBe(401);
      const body = JSON.parse(res.body);
      expect(body.error.code).toBe('AUTH_REQUIRED');
    });

    it('rejects POST receipts without CSRF token with 403 CSRF_INVALID', async () => {
      const res = await app.inject({
        method: 'POST',
        url: `/api/v1/admin/inventory/${dummyVariantId}/receipts`,
        headers: {
          'x-staff-id': staffInventoryOnly.staffId,
          origin: 'http://localhost:3000',
        },
        payload: {
          quantity: 10,
          unitCost: '100.000000',
          reason: 'Initial stock',
        },
      });
      expect(res.statusCode).toBe(403);
      const body = JSON.parse(res.body);
      expect(body.error.code).toBe('CSRF_INVALID');
    });

    it('denies staff without inventory.manage with 403 PERMISSION_DENIED on POST receipts', async () => {
      const csrf = await getStaffCsrfToken();
      const res = await app.inject({
        method: 'POST',
        url: `/api/v1/admin/inventory/${dummyVariantId}/receipts`,
        headers: {
          'x-staff-id': staffViewOnly.staffId,
          'x-csrf-token': csrf,
          origin: 'http://localhost:3000',
          'if-match': '"some-etag"',
          'idempotency-key': randomUUID(),
        },
        payload: {
          quantity: 10,
          unitCost: '100.000000',
          reason: 'Initial stock',
        },
      });
      expect(res.statusCode).toBe(403);
      const body = JSON.parse(res.body);
      expect(body.error.code).toBe('PERMISSION_DENIED');
    });

    it('denies staff without inventory.manage with 403 PERMISSION_DENIED on POST adjustments', async () => {
      const csrf = await getStaffCsrfToken();
      const res = await app.inject({
        method: 'POST',
        url: `/api/v1/admin/inventory/${dummyVariantId}/adjustments`,
        headers: {
          'x-staff-id': staffViewOnly.staffId,
          'x-csrf-token': csrf,
          origin: 'http://localhost:3000',
          'if-match': '"some-etag"',
          'idempotency-key': randomUUID(),
        },
        payload: {
          sellableDelta: 5,
          quarantineDelta: 0,
          damagedDelta: 0,
          reason: 'Manual adjustment',
        },
      });
      expect(res.statusCode).toBe(403);
      const body = JSON.parse(res.body);
      expect(body.error.code).toBe('PERMISSION_DENIED');
    });

    it('denies staff without inventory.view with 403 PERMISSION_DENIED on GET inventory', async () => {
      const res = await app.inject({
        method: 'GET',
        url: `/api/v1/admin/inventory/${dummyVariantId}`,
        headers: {
          'x-staff-id': staffUnauthorized.staffId,
        },
      });
      expect(res.statusCode).toBe(403);
      const body = JSON.parse(res.body);
      expect(body.error.code).toBe('PERMISSION_DENIED');
    });

    it('denies staff without inventory.view with 403 PERMISSION_DENIED on GET movements', async () => {
      const res = await app.inject({
        method: 'GET',
        url: `/api/v1/admin/inventory/${dummyVariantId}/movements`,
        headers: {
          'x-staff-id': staffUnauthorized.staffId,
        },
      });
      expect(res.statusCode).toBe(403);
      const body = JSON.parse(res.body);
      expect(body.error.code).toBe('PERMISSION_DENIED');
    });
  });

  describe('2. Physical Stock Receipts & Moving Weighted Average Valuation', () => {
    let variantId: string;
    let initialETag: string;

    beforeEach(() => {
      variantId = randomUUID();
      inventoryService.seedMemoryVariant({
        variantId,
        productId: randomUUID(),
        sku: `SKU-${Date.now()}`,
        title: 'Premium Panjabi',
        lowStockThreshold: 10,
        sellableOnHand: 0,
        reservedQuantity: 0,
        quarantineQuantity: 0,
        damagedQuantity: 0,
        weightedAverageCost: '0.000000',
      });
      initialETag = inventoryService.computeBalanceETag(variantId, 1);
    });

    it('executes initial stock receipt for zero-stock variant, setting exact moving WAC and returning ETag header', async () => {
      const csrf = await getStaffCsrfToken();
      const idempotencyKey = randomUUID();

      const res = await app.inject({
        method: 'POST',
        url: `/api/v1/admin/inventory/${variantId}/receipts`,
        headers: {
          'x-staff-id': staffInventoryAndFinance.staffId,
          'x-csrf-token': csrf,
          origin: 'http://localhost:3000',
          'if-match': initialETag,
          'idempotency-key': idempotencyKey,
        },
        payload: {
          quantity: 50,
          unitCost: '120.500000',
          reason: 'Initial shipment arrival',
        },
      });

      expect(res.statusCode).toBe(201);
      expect(res.headers['cache-control']).toBe('private, no-store');
      expect(res.headers.etag).toBeDefined();

      const body = JSON.parse(res.body);
      expect(body.data).toBeDefined();
      expect(body.data.variantId).toBe(variantId);
      expect(body.data.kind).toBe('receive');
      expect(body.data.sellableDelta).toBe(50);
      expect(body.data.reservedDelta).toBe(0);
      expect(body.data.quarantineDelta).toBe(0);
      expect(body.data.damagedDelta).toBe(0);
      expect(body.data.unitCost).toBe('120.500000');
      expect(body.data.reason).toBe('Initial shipment arrival');
      expect(body.data.reversalOfId).toBeNull();

      // Verify inventory view reflects updated sellableOnHand and weightedAverageCost
      const getRes = await app.inject({
        method: 'GET',
        url: `/api/v1/admin/inventory/${variantId}`,
        headers: {
          'x-staff-id': staffInventoryAndFinance.staffId,
        },
      });
      expect(getRes.statusCode).toBe(200);
      const invBody = JSON.parse(getRes.body);
      expect(invBody.data.sellableOnHand).toBe(50);
      expect(invBody.data.availableQuantity).toBe(50);
      expect(invBody.data.weightedAverageCost).toBe('120.500000');
      expect(invBody.data.revision).toBe(2);
      expect(invBody.data.isStockout).toBe(false);
      expect(invBody.data.isLowStock).toBe(false);
    });

    it('calculates exact moving weighted average cost with half-up 6th decimal rounding upon subsequent receive', async () => {
      const csrf = await getStaffCsrfToken();

      // Step 1: Initial receive of 50 units @ 120.500000
      const res1 = await app.inject({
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
          quantity: 50,
          unitCost: '120.500000',
          reason: 'Batch 1',
        },
      });
      expect(res1.statusCode).toBe(201);
      const etag1 = res1.headers.etag as string;

      // Step 2: Second receive of 25 units @ 150.000000
      // Math: (50 * 120.500000 + 25 * 150.000000) / 75 = (6025 + 3750) / 75 = 9775 / 75 = 130.333333333... -> 130.333333
      const res2 = await app.inject({
        method: 'POST',
        url: `/api/v1/admin/inventory/${variantId}/receipts`,
        headers: {
          'x-staff-id': staffInventoryAndFinance.staffId,
          'x-csrf-token': csrf,
          origin: 'http://localhost:3000',
          'if-match': etag1,
          'idempotency-key': randomUUID(),
        },
        payload: {
          quantity: 25,
          unitCost: '150.000000',
          reason: 'Batch 2 with price increase',
        },
      });
      expect(res2.statusCode).toBe(201);

      // Verify updated inventory view
      const getRes = await app.inject({
        method: 'GET',
        url: `/api/v1/admin/inventory/${variantId}`,
        headers: {
          'x-staff-id': staffInventoryAndFinance.staffId,
        },
      });
      const invBody = JSON.parse(getRes.body);
      expect(invBody.data.sellableOnHand).toBe(75);
      expect(invBody.data.availableQuantity).toBe(75);
      expect(invBody.data.weightedAverageCost).toBe('130.333333');
      expect(invBody.data.revision).toBe(3);
    });
  });

  describe('3. Idempotency & Replay Protocol (Flag K)', () => {
    let variantId: string;
    let initialETag: string;

    beforeEach(() => {
      variantId = randomUUID();
      inventoryService.seedMemoryVariant({
        variantId,
        productId: randomUUID(),
        sku: `SKU-${Date.now()}`,
        title: 'Silk Scarf',
        lowStockThreshold: 5,
        sellableOnHand: 0,
        reservedQuantity: 0,
        quarantineQuantity: 0,
        damagedQuantity: 0,
        weightedAverageCost: '0.000000',
      });
      initialETag = inventoryService.computeBalanceETag(variantId, 1);
    });

    it('returns identical movement without modifying stock when same Idempotency-Key is repeated with identical payload', async () => {
      const csrf = await getStaffCsrfToken();
      const idempotencyKey = randomUUID();

      // First request
      const res1 = await app.inject({
        method: 'POST',
        url: `/api/v1/admin/inventory/${variantId}/receipts`,
        headers: {
          'x-staff-id': staffInventoryAndFinance.staffId,
          'x-csrf-token': csrf,
          origin: 'http://localhost:3000',
          'if-match': initialETag,
          'idempotency-key': idempotencyKey,
        },
        payload: {
          quantity: 40,
          unitCost: '80.000000',
          reason: 'Initial load',
        },
      });
      expect(res1.statusCode).toBe(201);
      const body1 = JSON.parse(res1.body);

      // Idempotent retry with exact same key and body
      const res2 = await app.inject({
        method: 'POST',
        url: `/api/v1/admin/inventory/${variantId}/receipts`,
        headers: {
          'x-staff-id': staffInventoryAndFinance.staffId,
          'x-csrf-token': csrf,
          origin: 'http://localhost:3000',
          'if-match': initialETag,
          'idempotency-key': idempotencyKey,
        },
        payload: {
          quantity: 40,
          unitCost: '80.000000',
          reason: 'Initial load',
        },
      });
      expect(res2.statusCode).toBe(201);
      const body2 = JSON.parse(res2.body);
      expect(body2.data.id).toBe(body1.data.id);

      // Crucial invariant: stock balance must NOT have incremented a second time
      const getRes = await app.inject({
        method: 'GET',
        url: `/api/v1/admin/inventory/${variantId}`,
        headers: {
          'x-staff-id': staffInventoryAndFinance.staffId,
        },
      });
      const invBody = JSON.parse(getRes.body);
      expect(invBody.data.sellableOnHand).toBe(40); // 40, not 80!
      expect(invBody.data.revision).toBe(2);
    });

    it('throws 409 IDEMPOTENCY_CONFLICT when Idempotency-Key is reused with different parameters', async () => {
      const csrf = await getStaffCsrfToken();
      const idempotencyKey = randomUUID();

      // First request
      await app.inject({
        method: 'POST',
        url: `/api/v1/admin/inventory/${variantId}/receipts`,
        headers: {
          'x-staff-id': staffInventoryAndFinance.staffId,
          'x-csrf-token': csrf,
          origin: 'http://localhost:3000',
          'if-match': initialETag,
          'idempotency-key': idempotencyKey,
        },
        payload: {
          quantity: 40,
          unitCost: '80.000000',
          reason: 'Initial load',
        },
      });

      // Divergent request with reused key (different quantity)
      const resConflict = await app.inject({
        method: 'POST',
        url: `/api/v1/admin/inventory/${variantId}/receipts`,
        headers: {
          'x-staff-id': staffInventoryAndFinance.staffId,
          'x-csrf-token': csrf,
          origin: 'http://localhost:3000',
          'if-match': initialETag,
          'idempotency-key': idempotencyKey,
        },
        payload: {
          quantity: 99, // Divergent!
          unitCost: '80.000000',
          reason: 'Initial load',
        },
      });

      expect(resConflict.statusCode).toBe(409);
      const conflictBody = JSON.parse(resConflict.body);
      expect(conflictBody.error.code).toBe('IDEMPOTENCY_CONFLICT');
    });

    it('throws 422 VALIDATION_FAILED when Idempotency-Key header is missing', async () => {
      const csrf = await getStaffCsrfToken();
      const res = await app.inject({
        method: 'POST',
        url: `/api/v1/admin/inventory/${variantId}/receipts`,
        headers: {
          'x-staff-id': staffInventoryAndFinance.staffId,
          'x-csrf-token': csrf,
          origin: 'http://localhost:3000',
          'if-match': initialETag,
        },
        payload: {
          quantity: 10,
          unitCost: '50.000000',
          reason: 'Missing key test',
        },
      });

      expect(res.statusCode).toBe(422);
      const body = JSON.parse(res.body);
      expect(body.error.code).toBe('VALIDATION_FAILED');
    });
  });

  describe('4. Optimistic Concurrency Invariants (Flag M)', () => {
    let variantId: string;
    let initialETag: string;

    beforeEach(() => {
      variantId = randomUUID();
      inventoryService.seedMemoryVariant({
        variantId,
        productId: randomUUID(),
        sku: `SKU-${Date.now()}`,
        title: 'Linen Kurti',
        lowStockThreshold: 10,
        sellableOnHand: 20,
        reservedQuantity: 0,
        quarantineQuantity: 0,
        damagedQuantity: 0,
        weightedAverageCost: '100.000000',
      });
      initialETag = inventoryService.computeBalanceETag(variantId, 1);
    });

    it('rejects mutation with 412 EDIT_CONFLICT when If-Match does not match current balance revision', async () => {
      const csrf = await getStaffCsrfToken();
      const staleETag = inventoryService.computeBalanceETag(variantId, 999);

      const res = await app.inject({
        method: 'POST',
        url: `/api/v1/admin/inventory/${variantId}/receipts`,
        headers: {
          'x-staff-id': staffInventoryAndFinance.staffId,
          'x-csrf-token': csrf,
          origin: 'http://localhost:3000',
          'if-match': staleETag,
          'idempotency-key': randomUUID(),
        },
        payload: {
          quantity: 10,
          unitCost: '100.000000',
          reason: 'Stale update attempt',
        },
      });

      expect(res.statusCode).toBe(412);
      const body = JSON.parse(res.body);
      expect(body.error.code).toBe('EDIT_CONFLICT');
    });

    it('rejects mutation with 428 PRECONDITION_REQUIRED when If-Match header is omitted', async () => {
      const csrf = await getStaffCsrfToken();

      const res = await app.inject({
        method: 'POST',
        url: `/api/v1/admin/inventory/${variantId}/receipts`,
        headers: {
          'x-staff-id': staffInventoryAndFinance.staffId,
          'x-csrf-token': csrf,
          origin: 'http://localhost:3000',
          'idempotency-key': randomUUID(),
        },
        payload: {
          quantity: 10,
          unitCost: '100.000000',
          reason: 'Omitted If-Match test',
        },
      });

      expect(res.statusCode).toBe(428);
      const body = JSON.parse(res.body);
      expect(body.error.code).toBe('PRECONDITION_REQUIRED');
    });
  });

  describe('5. Stock Adjustments (POST /admin/inventory/:variantId/adjustments)', () => {
    let variantId: string;
    let initialETag: string;

    beforeEach(() => {
      variantId = randomUUID();
      inventoryService.seedMemoryVariant({
        variantId,
        productId: randomUUID(),
        sku: `SKU-${Date.now()}`,
        title: 'Embroidered Salwar',
        lowStockThreshold: 15,
        sellableOnHand: 50,
        reservedQuantity: 20,
        quarantineQuantity: 5,
        damagedQuantity: 2,
        weightedAverageCost: '200.000000',
      });
      initialETag = inventoryService.computeBalanceETag(variantId, 1);
    });

    it('reduces sellable stock while maintaining weighted average cost', async () => {
      const csrf = await getStaffCsrfToken();
      const res = await app.inject({
        method: 'POST',
        url: `/api/v1/admin/inventory/${variantId}/adjustments`,
        headers: {
          'x-staff-id': staffInventoryAndFinance.staffId,
          'x-csrf-token': csrf,
          origin: 'http://localhost:3000',
          'if-match': initialETag,
          'idempotency-key': randomUUID(),
        },
        payload: {
          sellableDelta: -10,
          quarantineDelta: 0,
          damagedDelta: 0,
          reason: 'Shrinkage loss detected',
        },
      });

      expect(res.statusCode).toBe(201);
      const body = JSON.parse(res.body);
      expect(body.data.kind).toBe('adjust');
      expect(body.data.sellableDelta).toBe(-10);

      const getRes = await app.inject({
        method: 'GET',
        url: `/api/v1/admin/inventory/${variantId}`,
        headers: { 'x-staff-id': staffInventoryAndFinance.staffId },
      });
      const invBody = JSON.parse(getRes.body);
      expect(invBody.data.sellableOnHand).toBe(40);
      expect(invBody.data.reservedQuantity).toBe(20);
      expect(invBody.data.availableQuantity).toBe(20);
      expect(invBody.data.weightedAverageCost).toBe('200.000000'); // Cost unchanged
    });

    it('rejects adjustment that reduces sellable stock below live reserved quantity with 409 STOCK_UNAVAILABLE', async () => {
      const csrf = await getStaffCsrfToken();
      // Current sellable: 50, reserved: 20. Max reduction allowed is -30.
      // Attempting -35 would leave 15 sellable, which is < 20 reserved!
      const res = await app.inject({
        method: 'POST',
        url: `/api/v1/admin/inventory/${variantId}/adjustments`,
        headers: {
          'x-staff-id': staffInventoryAndFinance.staffId,
          'x-csrf-token': csrf,
          origin: 'http://localhost:3000',
          'if-match': initialETag,
          'idempotency-key': randomUUID(),
        },
        payload: {
          sellableDelta: -35,
          quarantineDelta: 0,
          damagedDelta: 0,
          reason: 'Over-reduction attempt',
        },
      });

      expect(res.statusCode).toBe(409);
      const body = JSON.parse(res.body);
      expect(body.error.code).toBe('STOCK_UNAVAILABLE');
    });

    it('rejects adjustment that results in negative sellable stock with 422 VALIDATION_FAILED', async () => {
      const csrf = await getStaffCsrfToken();
      const res = await app.inject({
        method: 'POST',
        url: `/api/v1/admin/inventory/${variantId}/adjustments`,
        headers: {
          'x-staff-id': staffInventoryAndFinance.staffId,
          'x-csrf-token': csrf,
          origin: 'http://localhost:3000',
          'if-match': initialETag,
          'idempotency-key': randomUUID(),
        },
        payload: {
          sellableDelta: -100, // Current is 50
          quarantineDelta: 0,
          damagedDelta: 0,
          reason: 'Massive reduction',
        },
      });

      expect(res.statusCode).toBe(422);
      const body = JSON.parse(res.body);
      expect(body.error.code).toBe('VALIDATION_FAILED');
    });

    it('allows multi-bucket transfer (damaged to sellable) and updates bucket balances accurately', async () => {
      const csrf = await getStaffCsrfToken();
      // Current damaged: 2, sellable: 50
      const res = await app.inject({
        method: 'POST',
        url: `/api/v1/admin/inventory/${variantId}/adjustments`,
        headers: {
          'x-staff-id': staffInventoryAndFinance.staffId,
          'x-csrf-token': csrf,
          origin: 'http://localhost:3000',
          'if-match': initialETag,
          'idempotency-key': randomUUID(),
        },
        payload: {
          sellableDelta: 2,
          quarantineDelta: 0,
          damagedDelta: -2,
          reason: 'Repaired goods restored to sellable pool',
        },
      });

      expect(res.statusCode).toBe(201);
      const getRes = await app.inject({
        method: 'GET',
        url: `/api/v1/admin/inventory/${variantId}`,
        headers: { 'x-staff-id': staffInventoryAndFinance.staffId },
      });
      const invBody = JSON.parse(getRes.body);
      expect(invBody.data.sellableOnHand).toBe(52);
      expect(invBody.data.damagedQuantity).toBe(0);
    });

    it('rejects adjustment reducing damaged quantity below zero with 422 VALIDATION_FAILED', async () => {
      const csrf = await getStaffCsrfToken();
      // Current damaged: 2. Attempting -5
      const res = await app.inject({
        method: 'POST',
        url: `/api/v1/admin/inventory/${variantId}/adjustments`,
        headers: {
          'x-staff-id': staffInventoryAndFinance.staffId,
          'x-csrf-token': csrf,
          origin: 'http://localhost:3000',
          'if-match': initialETag,
          'idempotency-key': randomUUID(),
        },
        payload: {
          sellableDelta: 0,
          quarantineDelta: 0,
          damagedDelta: -5,
          reason: 'Excess damaged reduction',
        },
      });

      expect(res.statusCode).toBe(422);
      const body = JSON.parse(res.body);
      expect(body.error.code).toBe('VALIDATION_FAILED');
    });

    it('rejects adjustment when all deltas are zero with 422 VALIDATION_FAILED', async () => {
      const csrf = await getStaffCsrfToken();
      const res = await app.inject({
        method: 'POST',
        url: `/api/v1/admin/inventory/${variantId}/adjustments`,
        headers: {
          'x-staff-id': staffInventoryAndFinance.staffId,
          'x-csrf-token': csrf,
          origin: 'http://localhost:3000',
          'if-match': initialETag,
          'idempotency-key': randomUUID(),
        },
        payload: {
          sellableDelta: 0,
          quarantineDelta: 0,
          damagedDelta: 0,
          reason: 'No change attempt',
        },
      });

      expect(res.statusCode).toBe(422);
      const body = JSON.parse(res.body);
      expect(body.error.code).toBe('VALIDATION_FAILED');
    });

    it('rejects positive sellable adjustment on zero-stock variant without unitCost with 422 VALIDATION_FAILED', async () => {
      const zeroVariantId = randomUUID();
      inventoryService.seedMemoryVariant({
        variantId: zeroVariantId,
        productId: randomUUID(),
        sku: `SKU-ZERO-${Date.now()}`,
        title: 'Zero Stock Item',
        lowStockThreshold: 5,
        sellableOnHand: 0,
        reservedQuantity: 0,
        quarantineQuantity: 0,
        damagedQuantity: 0,
        weightedAverageCost: '0.000000',
      });
      const zeroETag = inventoryService.computeBalanceETag(zeroVariantId, 1);
      const csrf = await getStaffCsrfToken();

      const res = await app.inject({
        method: 'POST',
        url: `/api/v1/admin/inventory/${zeroVariantId}/adjustments`,
        headers: {
          'x-staff-id': staffInventoryAndFinance.staffId,
          'x-csrf-token': csrf,
          origin: 'http://localhost:3000',
          'if-match': zeroETag,
          'idempotency-key': randomUUID(),
        },
        payload: {
          sellableDelta: 10,
          quarantineDelta: 0,
          damagedDelta: 0,
          reason: 'Found stock without valuation',
          // unitCost is missing!
        },
      });

      expect(res.statusCode).toBe(422);
      const body = JSON.parse(res.body);
      expect(body.error.code).toBe('VALIDATION_FAILED');
    });
  });

  describe('6. Security, Permission Filtering & Cost Redaction', () => {
    let variantId: string;
    let initialETag: string;

    beforeEach(() => {
      variantId = randomUUID();
      inventoryService.seedMemoryVariant({
        variantId,
        productId: randomUUID(),
        sku: `SKU-COST-${Date.now()}`,
        title: 'Cost Protected Variant',
        lowStockThreshold: 10,
        sellableOnHand: 20,
        reservedQuantity: 0,
        quarantineQuantity: 0,
        damagedQuantity: 0,
        weightedAverageCost: '350.000000',
      });
      initialETag = inventoryService.computeBalanceETag(variantId, 1);
    });

    it('redacts unitCost and weightedAverageCost for staff without finance.view permission', async () => {
      const csrf = await getStaffCsrfToken();

      // 1. POST receipt with staffInventoryOnly (no finance.view)
      const res = await app.inject({
        method: 'POST',
        url: `/api/v1/admin/inventory/${variantId}/receipts`,
        headers: {
          'x-staff-id': staffInventoryOnly.staffId,
          'x-csrf-token': csrf,
          origin: 'http://localhost:3000',
          'if-match': initialETag,
          'idempotency-key': randomUUID(),
        },
        payload: {
          quantity: 10,
          unitCost: '300.000000',
          reason: 'Staff without finance view receive',
        },
      });
      expect(res.statusCode).toBe(201);
      const body = JSON.parse(res.body);
      expect(body.data.unitCost).toBeUndefined(); // REDACTED!

      // 2. GET inventory with staffInventoryOnly (no finance.view)
      const getRes = await app.inject({
        method: 'GET',
        url: `/api/v1/admin/inventory/${variantId}`,
        headers: {
          'x-staff-id': staffInventoryOnly.staffId,
        },
      });
      expect(getRes.statusCode).toBe(200);
      const invBody = JSON.parse(getRes.body);
      expect(invBody.data.weightedAverageCost).toBeUndefined(); // REDACTED!

      // 3. GET movements with staffInventoryOnly (no finance.view)
      const movRes = await app.inject({
        method: 'GET',
        url: `/api/v1/admin/inventory/${variantId}/movements`,
        headers: {
          'x-staff-id': staffInventoryOnly.staffId,
        },
      });
      expect(movRes.statusCode).toBe(200);
      const movBody = JSON.parse(movRes.body);
      expect(movBody.data[0].unitCost).toBeUndefined(); // REDACTED!
    });

    it('exposes unitCost and weightedAverageCost for staff with finance.view permission', async () => {
      const getRes = await app.inject({
        method: 'GET',
        url: `/api/v1/admin/inventory/${variantId}`,
        headers: {
          'x-staff-id': staffInventoryAndFinance.staffId,
        },
      });
      expect(getRes.statusCode).toBe(200);
      const invBody = JSON.parse(getRes.body);
      expect(invBody.data.weightedAverageCost).toBe('350.000000'); // EXPOSED!
    });
  });

  describe('7. Input Boundaries, Unknown Properties & Error Edges (422)', () => {
    let variantId: string;
    let initialETag: string;

    beforeEach(() => {
      variantId = randomUUID();
      inventoryService.seedMemoryVariant({
        variantId,
        productId: randomUUID(),
        sku: `SKU-VAL-${Date.now()}`,
        title: 'Validation Edge Variant',
        lowStockThreshold: 5,
        sellableOnHand: 10,
        reservedQuantity: 0,
        quarantineQuantity: 0,
        damagedQuantity: 0,
        weightedAverageCost: '100.000000',
      });
      initialETag = inventoryService.computeBalanceETag(variantId, 1);
    });

    it('rejects unknown fields in receipt payload with 422 VALIDATION_FAILED', async () => {
      const csrf = await getStaffCsrfToken();
      const res = await app.inject({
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
          quantity: 10,
          unitCost: '100.000000',
          reason: 'Extra fields test',
          supplierId: 'UNKNOWN_SUPPLIER', // Forbidden unknown property!
        },
      });

      expect(res.statusCode).toBe(422);
      const body = JSON.parse(res.body);
      expect(body.error.code).toBe('VALIDATION_FAILED');
    });

    it('rejects out-of-range quantity (> 100000) with 422 VALIDATION_FAILED', async () => {
      const csrf = await getStaffCsrfToken();
      const res = await app.inject({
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
          quantity: 100001,
          unitCost: '100.000000',
          reason: 'Excessive quantity',
        },
      });

      expect(res.statusCode).toBe(422);
      const body = JSON.parse(res.body);
      expect(body.error.code).toBe('VALIDATION_FAILED');
    });

    it('rejects negative or malformed unitCost with 422 VALIDATION_FAILED', async () => {
      const csrf = await getStaffCsrfToken();
      const res = await app.inject({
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
          quantity: 10,
          unitCost: '-50.000000',
          reason: 'Negative cost test',
        },
      });

      expect(res.statusCode).toBe(422);
      const body = JSON.parse(res.body);
      expect(body.error.code).toBe('VALIDATION_FAILED');
    });

    it('rejects non-existent variantId with 404 NOT_FOUND', async () => {
      const nonExistentId = randomUUID();
      const csrf = await getStaffCsrfToken();
      const res = await app.inject({
        method: 'POST',
        url: `/api/v1/admin/inventory/${nonExistentId}/receipts`,
        headers: {
          'x-staff-id': staffInventoryAndFinance.staffId,
          'x-csrf-token': csrf,
          origin: 'http://localhost:3000',
          'if-match': initialETag,
          'idempotency-key': randomUUID(),
        },
        payload: {
          quantity: 10,
          unitCost: '100.000000',
          reason: 'Not found test',
        },
      });

      expect(res.statusCode).toBe(404);
      const body = JSON.parse(res.body);
      expect(body.error.code).toBe('NOT_FOUND');
    });
  });

  describe('8. Catalog Variant PATCH Isolation', () => {
    it('prohibits updating inventory balances through catalog variant PATCH', async () => {
      const variantId = randomUUID();
      inventoryService.seedMemoryVariant({
        variantId,
        productId: randomUUID(),
        sku: `SKU-ISOLATE-${Date.now()}`,
        title: 'Catalog Isolation Variant',
        lowStockThreshold: 10,
        sellableOnHand: 42,
        reservedQuantity: 0,
        quarantineQuantity: 0,
        damagedQuantity: 0,
        weightedAverageCost: '150.000000',
      });

      const csrf = await getStaffCsrfToken();
      // Attempting to inject stock values into catalog variant PATCH
      const patchRes = await app.inject({
        method: 'PATCH',
        url: `/api/v1/admin/variants/${variantId}`,
        headers: {
          'x-staff-id': staffSuperAdmin.staffId,
          'x-csrf-token': csrf,
          origin: 'http://localhost:3000',
          'if-match': '"some-etag"',
        },
        payload: {
          priceMinor: 50000,
          sellableOnHand: 9999, // Should be rejected as unknown field!
        },
      });

      // Catalog variant validator strictly rejects unknown fields with 422
      expect(patchRes.statusCode).toBe(422);

      // Verify inventory balance remains completely unmutated
      const invRes = await app.inject({
        method: 'GET',
        url: `/api/v1/admin/inventory/${variantId}`,
        headers: { 'x-staff-id': staffSuperAdmin.staffId },
      });
      const invBody = JSON.parse(invRes.body);
      expect(invBody.data.sellableOnHand).toBe(42);
    });
  });
});
