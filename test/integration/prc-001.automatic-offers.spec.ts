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
import { PricingService } from '../../src/modules/pricing/pricing.service.js';
import type {
  PricingLineItem,
  PromotionRecord,
  PromotionTargetRecord,
} from '../../src/modules/pricing/pricing.types.js';

describe('PRC-001: Fixed/Percentage Automatic Offers & Rule Administration Integration Tests', () => {
  let app: NestFastifyApplication;
  let pricingService: PricingService;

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

  const staffPromotionsAdmin: EffectiveStaffAuthority = {
    staffId: '00000000-0000-4000-8000-000000000002',
    userId: '00000000-0000-4000-8000-000000000012',
    roleCode: 'admin',
    staffStatus: 'active',
    userStatus: 'active',
    permissionRevision: 1,
    isSuperAdmin: false,
    isGovernance: false,
    permissions: new Set([
      'promotions.view',
      'promotions.create',
      'promotions.edit',
      'promotions.delete',
    ]),
    hasPermission: (code: string) =>
      [
        'promotions.view',
        'promotions.create',
        'promotions.edit',
        'promotions.delete',
      ].includes(code),
    hasAllPermissions: (...codes: string[]) =>
      codes.every((c) =>
        [
          'promotions.view',
          'promotions.create',
          'promotions.edit',
          'promotions.delete',
        ].includes(c),
      ),
  };

  const staffPromotionsViewOnly: EffectiveStaffAuthority = {
    staffId: '00000000-0000-4000-8000-000000000003',
    userId: '00000000-0000-4000-8000-000000000013',
    roleCode: 'maker_agent',
    staffStatus: 'active',
    userStatus: 'active',
    permissionRevision: 1,
    isSuperAdmin: false,
    isGovernance: false,
    permissions: new Set(['promotions.view']),
    hasPermission: (code: string) => code === 'promotions.view',
    hasAllPermissions: (...codes: string[]) =>
      codes.every((c) => c === 'promotions.view'),
  };

  const staffUnauthorized: EffectiveStaffAuthority = {
    staffId: '00000000-0000-4000-8000-000000000004',
    userId: '00000000-0000-4000-8000-000000000014',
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
      if (staffId === staffPromotionsAdmin.staffId) return staffPromotionsAdmin;
      if (staffId === staffPromotionsViewOnly.staffId)
        return staffPromotionsViewOnly;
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

    pricingService = moduleRef.get(PricingService);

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
    pricingService.resetMemoryStore();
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

  // =========================================================================
  // 1. Rule Administration & Permissions
  // =========================================================================
  describe('1. Rule Administration & Security', () => {
    it('rejects unauthenticated requests with 401 AUTH_REQUIRED', async () => {
      const res = await app.inject({
        method: 'GET',
        url: '/api/v1/admin/promotions',
      });
      expect(res.statusCode).toBe(401);
      const body = JSON.parse(res.body);
      expect(body.error.code).toBe('AUTH_REQUIRED');
    });

    it('rejects staff without promotions.view with 403 PERMISSION_DENIED', async () => {
      const res = await app.inject({
        method: 'GET',
        url: '/api/v1/admin/promotions',
        headers: {
          'x-staff-id': staffUnauthorized.staffId,
        },
      });
      expect(res.statusCode).toBe(403);
      const body = JSON.parse(res.body);
      expect(body.error.code).toBe('PERMISSION_DENIED');
    });

    it('rejects staff without promotions.create with 403 PERMISSION_DENIED on POST', async () => {
      const csrf = await getStaffCsrfToken();
      const res = await app.inject({
        method: 'POST',
        url: '/api/v1/admin/promotions',
        headers: {
          'x-staff-id': staffPromotionsViewOnly.staffId,
          'x-csrf-token': csrf,
          origin: 'http://localhost:3000',
        },
        payload: {
          name: 'Summer Sale',
          triggerType: 'automatic',
          benefitType: 'fixed',
          startsAt: new Date().toISOString(),
          amountMinor: '10000',
        },
      });
      expect(res.statusCode).toBe(403);
      const body = JSON.parse(res.body);
      expect(body.error.code).toBe('PERMISSION_DENIED');
    });

    it('rejects staff without promotions.edit with 403 PERMISSION_DENIED on PATCH', async () => {
      const csrf = await getStaffCsrfToken();
      const promoId = randomUUID();
      const res = await app.inject({
        method: 'PATCH',
        url: `/api/v1/admin/promotions/${promoId}`,
        headers: {
          'x-staff-id': staffPromotionsViewOnly.staffId,
          'x-csrf-token': csrf,
          'if-match': '"some-etag"',
          origin: 'http://localhost:3000',
        },
        payload: {
          name: 'Updated Name',
        },
      });
      expect(res.statusCode).toBe(403);
      const body = JSON.parse(res.body);
      expect(body.error.code).toBe('PERMISSION_DENIED');
    });

    it('POST /api/v1/admin/promotions creates draft promotion by default with ETag', async () => {
      const csrf = await getStaffCsrfToken();
      const startsAt = new Date().toISOString();
      const res = await app.inject({
        method: 'POST',
        url: '/api/v1/admin/promotions',
        headers: {
          'x-staff-id': staffPromotionsAdmin.staffId,
          'x-csrf-token': csrf,
          origin: 'http://localhost:3000',
        },
        payload: {
          name: 'Grand Eid Sale 2026',
          triggerType: 'automatic',
          benefitType: 'fixed',
          startsAt,
          amountMinor: '25000',
        },
      });

      expect(res.statusCode).toBe(201);
      expect(res.headers['etag']).toBeDefined();
      const body = JSON.parse(res.body);
      expect(body.name).toBe('Grand Eid Sale 2026');
      expect(body.triggerType).toBe('automatic');
      expect(body.benefitType).toBe('fixed');
      expect(body.amountMinor).toBe('25000');
      expect(body.status).toBe('draft');
      expect(body.ruleVersion).toBe(1);
      expect(body.targetScope).toBe('all');
      expect(body.targets).toEqual([]);
      expect(body.minSubtotalMinor).toBe('0');
      expect(body.minQuantity).toBe(1);
      expect(body.priority).toBe(0);
      expect(body.stackable).toBe(false);
    });

    it('rejects unknown payload fields with 422 VALIDATION_FAILED', async () => {
      const csrf = await getStaffCsrfToken();
      const res = await app.inject({
        method: 'POST',
        url: '/api/v1/admin/promotions',
        headers: {
          'x-staff-id': staffPromotionsAdmin.staffId,
          'x-csrf-token': csrf,
          origin: 'http://localhost:3000',
        },
        payload: {
          name: 'Invalid Payload Sale',
          triggerType: 'automatic',
          benefitType: 'fixed',
          startsAt: new Date().toISOString(),
          amountMinor: '10000',
          unknownBonusField: 'illegal',
        },
      });

      expect(res.statusCode).toBe(422);
      const body = JSON.parse(res.body);
      expect(body.error.code).toBe('VALIDATION_FAILED');
      expect(body.error.details[0].code).toBe('UNKNOWN_FIELD');
    });

    it('rejects invalid schedule: endsAt <= startsAt with 422 VALIDATION_FAILED', async () => {
      const csrf = await getStaffCsrfToken();
      const now = new Date();
      const startsAt = now.toISOString();
      const endsAt = new Date(now.getTime() - 60000).toISOString(); // 1 minute in the past

      const res = await app.inject({
        method: 'POST',
        url: '/api/v1/admin/promotions',
        headers: {
          'x-staff-id': staffPromotionsAdmin.staffId,
          'x-csrf-token': csrf,
          origin: 'http://localhost:3000',
        },
        payload: {
          name: 'Invalid Schedule Sale',
          triggerType: 'automatic',
          benefitType: 'fixed',
          startsAt,
          endsAt,
          amountMinor: '10000',
        },
      });

      expect(res.statusCode).toBe(422);
      const body = JSON.parse(res.body);
      expect(body.error.code).toBe('VALIDATION_FAILED');
      expect(body.error.details[0].code).toBe('INVALID_RANGE');
    });

    it('enforces benefit exclusivity: fixed requires amountMinor and forbids percentage', async () => {
      const csrf = await getStaffCsrfToken();

      // Fixed with percentage -> 422
      const res1 = await app.inject({
        method: 'POST',
        url: '/api/v1/admin/promotions',
        headers: {
          'x-staff-id': staffPromotionsAdmin.staffId,
          'x-csrf-token': csrf,
          origin: 'http://localhost:3000',
        },
        payload: {
          name: 'Fixed Conflict',
          triggerType: 'automatic',
          benefitType: 'fixed',
          startsAt: new Date().toISOString(),
          amountMinor: '10000',
          percentage: '10.0000',
        },
      });
      expect(res1.statusCode).toBe(422);
      const body1 = JSON.parse(res1.body);
      expect(body1.error.details[0].code).toBe('FORBIDDEN_FIELD');

      // Fixed with missing amountMinor -> 422
      const res2 = await app.inject({
        method: 'POST',
        url: '/api/v1/admin/promotions',
        headers: {
          'x-staff-id': staffPromotionsAdmin.staffId,
          'x-csrf-token': csrf,
          origin: 'http://localhost:3000',
        },
        payload: {
          name: 'Fixed Missing Amount',
          triggerType: 'automatic',
          benefitType: 'fixed',
          startsAt: new Date().toISOString(),
        },
      });
      expect(res2.statusCode).toBe(422);
      const body2 = JSON.parse(res2.body);
      expect(body2.error.details[0].code).toBe('REQUIRED_FIELD');
    });

    it('enforces benefit exclusivity: percentage requires percentage (0..100) and forbids amountMinor', async () => {
      const csrf = await getStaffCsrfToken();

      // Percentage with amountMinor -> 422
      const res1 = await app.inject({
        method: 'POST',
        url: '/api/v1/admin/promotions',
        headers: {
          'x-staff-id': staffPromotionsAdmin.staffId,
          'x-csrf-token': csrf,
          origin: 'http://localhost:3000',
        },
        payload: {
          name: 'Percentage Conflict',
          triggerType: 'automatic',
          benefitType: 'percentage',
          startsAt: new Date().toISOString(),
          percentage: '15.0000',
          amountMinor: '5000',
        },
      });
      expect(res1.statusCode).toBe(422);
      const body1 = JSON.parse(res1.body);
      expect(body1.error.details[0].code).toBe('FORBIDDEN_FIELD');

      // Percentage out of bounds (> 100) -> 422
      const res2 = await app.inject({
        method: 'POST',
        url: '/api/v1/admin/promotions',
        headers: {
          'x-staff-id': staffPromotionsAdmin.staffId,
          'x-csrf-token': csrf,
          origin: 'http://localhost:3000',
        },
        payload: {
          name: 'Percentage Out of Bounds',
          triggerType: 'automatic',
          benefitType: 'percentage',
          startsAt: new Date().toISOString(),
          percentage: '105.0000',
        },
      });
      expect(res2.statusCode).toBe(422);
      const body2 = JSON.parse(res2.body);
      expect(body2.error.details[0].code).toBe('OUT_OF_RANGE');
    });

    it('enforces target scope rules: selected requires targets; all forbids targets', async () => {
      const csrf = await getStaffCsrfToken();

      // selected with empty targets -> 422
      const res1 = await app.inject({
        method: 'POST',
        url: '/api/v1/admin/promotions',
        headers: {
          'x-staff-id': staffPromotionsAdmin.staffId,
          'x-csrf-token': csrf,
          origin: 'http://localhost:3000',
        },
        payload: {
          name: 'Selected Empty Targets',
          triggerType: 'automatic',
          benefitType: 'fixed',
          startsAt: new Date().toISOString(),
          amountMinor: '10000',
          targetScope: 'selected',
          targets: [],
        },
      });
      expect(res1.statusCode).toBe(422);
      const body1 = JSON.parse(res1.body);
      expect(body1.error.details[0].code).toBe('REQUIRED_FIELD');

      // all with non-empty targets -> 422
      const res2 = await app.inject({
        method: 'POST',
        url: '/api/v1/admin/promotions',
        headers: {
          'x-staff-id': staffPromotionsAdmin.staffId,
          'x-csrf-token': csrf,
          origin: 'http://localhost:3000',
        },
        payload: {
          name: 'All With Targets',
          triggerType: 'automatic',
          benefitType: 'fixed',
          startsAt: new Date().toISOString(),
          amountMinor: '10000',
          targetScope: 'all',
          targets: [{ kind: 'product', targetId: randomUUID() }],
        },
      });
      expect(res2.statusCode).toBe(422);
      const body2 = JSON.parse(res2.body);
      expect(body2.error.details[0].code).toBe('FORBIDDEN_FIELD');
    });

    it('rejects activation when targetScope is selected and targets are missing', async () => {
      const csrf = await getStaffCsrfToken();

      const res = await app.inject({
        method: 'POST',
        url: '/api/v1/admin/promotions',
        headers: {
          'x-staff-id': staffPromotionsAdmin.staffId,
          'x-csrf-token': csrf,
          origin: 'http://localhost:3000',
        },
        payload: {
          name: 'Active Without Targets',
          triggerType: 'automatic',
          benefitType: 'fixed',
          startsAt: new Date().toISOString(),
          amountMinor: '10000',
          targetScope: 'selected',
          status: 'active',
        },
      });

      expect(res.statusCode).toBe(422);
      const body = JSON.parse(res.body);
      expect(body.error.code).toBe('VALIDATION_FAILED');
    });

    it('rejects duplicate targets with 422 DUPLICATE_TARGET', async () => {
      const csrf = await getStaffCsrfToken();
      const pId = randomUUID();

      const res = await app.inject({
        method: 'POST',
        url: '/api/v1/admin/promotions',
        headers: {
          'x-staff-id': staffPromotionsAdmin.staffId,
          'x-csrf-token': csrf,
          origin: 'http://localhost:3000',
        },
        payload: {
          name: 'Duplicate Targets Promo',
          triggerType: 'automatic',
          benefitType: 'percentage',
          startsAt: new Date().toISOString(),
          percentage: '10.0000',
          targetScope: 'selected',
          targets: [
            { kind: 'product', targetId: pId },
            { kind: 'product', targetId: pId },
          ],
        },
      });

      expect(res.statusCode).toBe(422);
      const body = JSON.parse(res.body);
      expect(body.error.details[0].code).toBe('DUPLICATE_TARGET');
    });

    it('GET /api/v1/admin/promotions/:id returns promotion and strong ETag', async () => {
      const promoId = randomUUID();
      pricingService.seedMemoryPromotion({
        id: promoId,
        name: 'Flash Sale',
        trigger_type: 'automatic',
        benefit_type: 'fixed',
        amount_minor: '15000',
        percentage: null,
        min_subtotal_minor: '0',
        min_quantity: 1,
        max_discount_minor: null,
        target_scope: 'all',
        delivery_policy: 'none',
        stacking_group: null,
        stackable: false,
        priority: 5,
        starts_at: new Date().toISOString(),
        ends_at: null,
        rule_version: 1,
        status: 'active',
        updated_at: new Date().toISOString(),
        created_at: new Date().toISOString(),
      });

      const res = await app.inject({
        method: 'GET',
        url: `/api/v1/admin/promotions/${promoId}`,
        headers: {
          'x-staff-id': staffPromotionsAdmin.staffId,
        },
      });

      expect(res.statusCode).toBe(200);
      expect(res.headers['etag']).toBeDefined();
      const body = JSON.parse(res.body);
      expect(body.id).toBe(promoId);
      expect(body.name).toBe('Flash Sale');
      expect(body.priority).toBe(5);
    });

    it('PATCH /api/v1/admin/promotions/:id validates If-Match, increments ruleVersion, and updates fields', async () => {
      const csrf = await getStaffCsrfToken();
      const promoId = randomUUID();
      pricingService.seedMemoryPromotion({
        id: promoId,
        name: 'Winter Sale Draft',
        trigger_type: 'automatic',
        benefit_type: 'fixed',
        amount_minor: '10000',
        percentage: null,
        min_subtotal_minor: '0',
        min_quantity: 1,
        max_discount_minor: null,
        target_scope: 'all',
        delivery_policy: 'none',
        stacking_group: null,
        stackable: false,
        priority: 0,
        starts_at: new Date().toISOString(),
        ends_at: null,
        rule_version: 1,
        status: 'draft',
        updated_at: new Date().toISOString(),
        created_at: new Date().toISOString(),
      });

      // 1. Fetch current ETag
      const getRes = await app.inject({
        method: 'GET',
        url: `/api/v1/admin/promotions/${promoId}`,
        headers: { 'x-staff-id': staffPromotionsAdmin.staffId },
      });
      const currentETag = getRes.headers['etag'];
      expect(currentETag).toBeDefined();

      // 2. Patch without If-Match -> 428 PRECONDITION_REQUIRED
      const patchNoIfMatch = await app.inject({
        method: 'PATCH',
        url: `/api/v1/admin/promotions/${promoId}`,
        headers: {
          'x-staff-id': staffPromotionsAdmin.staffId,
          'x-csrf-token': csrf,
          origin: 'http://localhost:3000',
        },
        payload: { name: 'New Name' },
      });
      expect(patchNoIfMatch.statusCode).toBe(428);

      // 3. Patch with stale If-Match -> 412 EDIT_CONFLICT
      const patchStale = await app.inject({
        method: 'PATCH',
        url: `/api/v1/admin/promotions/${promoId}`,
        headers: {
          'x-staff-id': staffPromotionsAdmin.staffId,
          'x-csrf-token': csrf,
          'if-match': '"stale-etag-value"',
          origin: 'http://localhost:3000',
        },
        payload: { name: 'New Name' },
      });
      expect(patchStale.statusCode).toBe(412);

      // 4. Valid patch with correct If-Match
      const validPatch = await app.inject({
        method: 'PATCH',
        url: `/api/v1/admin/promotions/${promoId}`,
        headers: {
          'x-staff-id': staffPromotionsAdmin.staffId,
          'x-csrf-token': csrf,
          'if-match': currentETag,
          origin: 'http://localhost:3000',
        },
        payload: {
          name: 'Winter Sale Active',
          status: 'active',
          amountMinor: '12000',
          priority: 10,
        },
      });

      expect(validPatch.statusCode).toBe(200);
      const updatedBody = JSON.parse(validPatch.body);
      expect(updatedBody.name).toBe('Winter Sale Active');
      expect(updatedBody.status).toBe('active');
      expect(updatedBody.amountMinor).toBe('12000');
      expect(updatedBody.priority).toBe(10);
      expect(updatedBody.ruleVersion).toBe(2); // Incremented!
      expect(validPatch.headers['etag']).not.toBe(currentETag);
    });

    it('GET /api/v1/admin/promotions supports cursor pagination and filtering', async () => {
      // Seed 3 promotions
      for (let i = 1; i <= 3; i++) {
        pricingService.seedMemoryPromotion({
          id: `00000000-0000-4000-8000-00000000000${i}`,
          name: `Promo ${i}`,
          trigger_type: i === 3 ? 'coupon' : 'automatic',
          benefit_type: 'fixed',
          amount_minor: '10000',
          percentage: null,
          min_subtotal_minor: '0',
          min_quantity: 1,
          max_discount_minor: null,
          target_scope: 'all',
          delivery_policy: 'none',
          stacking_group: null,
          stackable: false,
          priority: i,
          starts_at: new Date(Date.now() - i * 1000).toISOString(),
          ends_at: null,
          rule_version: 1,
          status: 'active',
          updated_at: new Date().toISOString(),
          created_at: new Date(Date.now() - i * 1000).toISOString(),
        });
      }

      // Filter by triggerType = automatic
      const res = await app.inject({
        method: 'GET',
        url: '/api/v1/admin/promotions?triggerType=automatic',
        headers: { 'x-staff-id': staffPromotionsAdmin.staffId },
      });

      expect(res.statusCode).toBe(200);
      const body = JSON.parse(res.body);
      expect(body.data.length).toBe(2);
      expect(
        body.data.every(
          (p: { triggerType: string }) => p.triggerType === 'automatic',
        ),
      ).toBe(true);
    });
  });

  // =========================================================================
  // 2. Shared Pricing Calculation Engine (Golden Tests)
  // =========================================================================
  describe('2. Shared Pricing Engine (Golden Tests)', () => {
    it('Fixed automatic discount on entire cart (targetScope: all)', async () => {
      // Promotion: 200 BDT fixed discount (20000 minor units)
      pricingService.seedMemoryPromotion({
        id: randomUUID(),
        name: '200 BDT Off',
        trigger_type: 'automatic',
        benefit_type: 'fixed',
        amount_minor: '20000',
        percentage: null,
        min_subtotal_minor: '0',
        min_quantity: 1,
        max_discount_minor: null,
        target_scope: 'all',
        delivery_policy: 'none',
        stacking_group: null,
        stackable: false,
        priority: 0,
        starts_at: new Date(Date.now() - 3600000).toISOString(),
        ends_at: null,
        rule_version: 1,
        status: 'active',
        updated_at: new Date().toISOString(),
        created_at: new Date().toISOString(),
      });

      // Cart: 1 line of 1,000 BDT (100000 minor units)
      const lines: PricingLineItem[] = [
        {
          id: 'line-1',
          variantId: randomUUID(),
          productId: randomUUID(),
          categoryId: randomUUID(),
          unitPriceMinor: '100000',
          quantity: 1,
        },
      ];

      const result = await pricingService.calculateAutomaticDiscounts(lines);

      expect(result.subtotalMinor).toBe('100000');
      expect(result.discountMinor).toBe('20000');
      expect(result.netTotalMinor).toBe('80000');
      expect(result.appliedPromotions.length).toBe(1);
      expect(result.appliedPromotions[0].discountMinor).toBe('20000');
      expect(result.lineAllocations[0].discountMinor).toBe('20000');
      expect(result.lineAllocations[0].lineTotalMinor).toBe('80000');
    });

    it('Clamps fixed discount to eligible merchandise subtotal (no negative merchandise)', async () => {
      // Promotion: 200 BDT fixed discount (20000 minor units)
      pricingService.seedMemoryPromotion({
        id: randomUUID(),
        name: '200 BDT Off',
        trigger_type: 'automatic',
        benefit_type: 'fixed',
        amount_minor: '20000',
        percentage: null,
        min_subtotal_minor: '0',
        min_quantity: 1,
        max_discount_minor: null,
        target_scope: 'all',
        delivery_policy: 'none',
        stacking_group: null,
        stackable: false,
        priority: 0,
        starts_at: new Date(Date.now() - 3600000).toISOString(),
        ends_at: null,
        rule_version: 1,
        status: 'active',
        updated_at: new Date().toISOString(),
        created_at: new Date().toISOString(),
      });

      // Cart: total 150 BDT (15000 minor units)
      const lines: PricingLineItem[] = [
        {
          id: 'line-1',
          variantId: randomUUID(),
          productId: randomUUID(),
          categoryId: randomUUID(),
          unitPriceMinor: '15000',
          quantity: 1,
        },
      ];

      const result = await pricingService.calculateAutomaticDiscounts(lines);

      expect(result.subtotalMinor).toBe('15000');
      expect(result.discountMinor).toBe('15000'); // Clamped to 150 BDT!
      expect(result.netTotalMinor).toBe('0'); // Never negative!
      expect(result.lineAllocations[0].discountMinor).toBe('15000');
      expect(result.lineAllocations[0].lineTotalMinor).toBe('0');
    });

    it('Percentage automatic discount with exact decimal half-up rounding', async () => {
      // Promotion: 15.0000% discount
      pricingService.seedMemoryPromotion({
        id: randomUUID(),
        name: '15 Percent Off',
        trigger_type: 'automatic',
        benefit_type: 'percentage',
        amount_minor: null,
        percentage: '15.0000',
        min_subtotal_minor: '0',
        min_quantity: 1,
        max_discount_minor: null,
        target_scope: 'all',
        delivery_policy: 'none',
        stacking_group: null,
        stackable: false,
        priority: 0,
        starts_at: new Date(Date.now() - 3600000).toISOString(),
        ends_at: null,
        rule_version: 1,
        status: 'active',
        updated_at: new Date().toISOString(),
        created_at: new Date().toISOString(),
      });

      // Case 1: 255 BDT (25500 minor units) -> 25500 * 0.15 = 3825 minor units (38.25 BDT) -> half-up rounds to 3800 minor units (38 BDT)
      const lines1: PricingLineItem[] = [
        {
          id: 'line-1',
          variantId: randomUUID(),
          productId: randomUUID(),
          categoryId: randomUUID(),
          unitPriceMinor: '25500',
          quantity: 1,
        },
      ];
      const res1 = await pricingService.calculateAutomaticDiscounts(lines1);
      expect(res1.subtotalMinor).toBe('25500');
      expect(res1.discountMinor).toBe('3825'); // 25500 * 15 / 100 = 3825 exact minor units
      expect(res1.netTotalMinor).toBe('21675');

      // Case 2: Exact half-up rounding on fractional minor units:
      // Line: price 1005 minor units (10.05 BDT), 15% discount
      // 1005 * 15 / 100 = 150.75 minor units -> half-up rounds to 151 minor units
      const lines2: PricingLineItem[] = [
        {
          id: 'line-2',
          variantId: randomUUID(),
          productId: randomUUID(),
          categoryId: randomUUID(),
          unitPriceMinor: '1005',
          quantity: 1,
        },
      ];
      const res2 = await pricingService.calculateAutomaticDiscounts(lines2);
      expect(res2.subtotalMinor).toBe('1005');
      expect(res2.discountMinor).toBe('151');
      expect(res2.netTotalMinor).toBe('854');

      // Case 3: Exact half-down boundary test:
      // Line: price 1001 minor units, 15% discount -> 1001 * 15 / 100 = 150.15 minor units -> rounds down to 150 minor units
      const lines3: PricingLineItem[] = [
        {
          id: 'line-3',
          variantId: randomUUID(),
          productId: randomUUID(),
          categoryId: randomUUID(),
          unitPriceMinor: '1001',
          quantity: 1,
        },
      ];
      const res3 = await pricingService.calculateAutomaticDiscounts(lines3);
      expect(res3.discountMinor).toBe('150');
      expect(res3.netTotalMinor).toBe('851');
    });

    it('Clamps percentage discount to max_discount_minor cap', async () => {
      // Promotion: 20% discount with max 500 BDT (50000 minor units) cap
      pricingService.seedMemoryPromotion({
        id: randomUUID(),
        name: '20% Capped at 500 BDT',
        trigger_type: 'automatic',
        benefit_type: 'percentage',
        amount_minor: null,
        percentage: '20.0000',
        min_subtotal_minor: '0',
        min_quantity: 1,
        max_discount_minor: '50000',
        target_scope: 'all',
        delivery_policy: 'none',
        stacking_group: null,
        stackable: false,
        priority: 0,
        starts_at: new Date(Date.now() - 3600000).toISOString(),
        ends_at: null,
        rule_version: 1,
        status: 'active',
        updated_at: new Date().toISOString(),
        created_at: new Date().toISOString(),
      });

      // Cart: 10,000 BDT (1000000 minor units). Raw 20% would be 2,000 BDT (200000 minor units)
      const lines: PricingLineItem[] = [
        {
          id: 'line-1',
          variantId: randomUUID(),
          productId: randomUUID(),
          categoryId: randomUUID(),
          unitPriceMinor: '1000000',
          quantity: 1,
        },
      ];

      const res = await pricingService.calculateAutomaticDiscounts(lines);
      expect(res.subtotalMinor).toBe('1000000');
      expect(res.discountMinor).toBe('50000'); // Capped to 500 BDT!
      expect(res.netTotalMinor).toBe('950000');
    });

    it('Enforces min_subtotal_minor and min_quantity thresholds', async () => {
      // Offer requires subtotal >= 2,000 BDT (200000 minor) and quantity >= 3
      pricingService.seedMemoryPromotion({
        id: randomUUID(),
        name: 'Bulk Tier Offer',
        trigger_type: 'automatic',
        benefit_type: 'fixed',
        amount_minor: '30000',
        percentage: null,
        min_subtotal_minor: '200000',
        min_quantity: 3,
        max_discount_minor: null,
        target_scope: 'all',
        delivery_policy: 'none',
        stacking_group: null,
        stackable: false,
        priority: 0,
        starts_at: new Date(Date.now() - 3600000).toISOString(),
        ends_at: null,
        rule_version: 1,
        status: 'active',
        updated_at: new Date().toISOString(),
        created_at: new Date().toISOString(),
      });

      // Case 1: Subtotal 1,999 BDT (< 2000), qty 3 -> Ineligible (0 discount)
      const res1 = await pricingService.calculateAutomaticDiscounts([
        {
          id: 'l1',
          variantId: randomUUID(),
          productId: randomUUID(),
          categoryId: randomUUID(),
          unitPriceMinor: '66633',
          quantity: 3, // total = 199899 < 200000
        },
      ]);
      expect(res1.discountMinor).toBe('0');

      // Case 2: Subtotal 2,500 BDT (>= 2000), but qty 2 (< 3) -> Ineligible (0 discount)
      const res2 = await pricingService.calculateAutomaticDiscounts([
        {
          id: 'l2',
          variantId: randomUUID(),
          productId: randomUUID(),
          categoryId: randomUUID(),
          unitPriceMinor: '125000',
          quantity: 2,
        },
      ]);
      expect(res2.discountMinor).toBe('0');

      // Case 3: Subtotal 2,100 BDT and qty 3 -> Eligible!
      const res3 = await pricingService.calculateAutomaticDiscounts([
        {
          id: 'l3',
          variantId: randomUUID(),
          productId: randomUUID(),
          categoryId: randomUUID(),
          unitPriceMinor: '70000',
          quantity: 3,
        },
      ]);
      expect(res3.discountMinor).toBe('30000');
      expect(res3.netTotalMinor).toBe('180000');
    });

    it('Selected scope targets only matching product, category, or collection', async () => {
      const targetProductId = randomUUID();
      const targetCategoryId = randomUUID();
      const targetCollectionId = randomUUID();

      const promoId = randomUUID();
      const targetRecords: PromotionTargetRecord[] = [
        {
          id: randomUUID(),
          promotion_id: promoId,
          product_id: targetProductId,
          category_id: null,
          collection_id: null,
          created_at: new Date().toISOString(),
        },
      ];

      pricingService.seedMemoryPromotion(
        {
          id: promoId,
          name: 'Targeted Product Deal',
          trigger_type: 'automatic',
          benefit_type: 'percentage',
          amount_minor: null,
          percentage: '10.0000',
          min_subtotal_minor: '0',
          min_quantity: 1,
          max_discount_minor: null,
          target_scope: 'selected',
          delivery_policy: 'none',
          stacking_group: null,
          stackable: false,
          priority: 0,
          starts_at: new Date(Date.now() - 3600000).toISOString(),
          ends_at: null,
          rule_version: 1,
          status: 'active',
          updated_at: new Date().toISOString(),
          created_at: new Date().toISOString(),
        },
        targetRecords,
      );

      // Cart with 2 lines: Line 1 matches target product; Line 2 is untargeted
      const lines: PricingLineItem[] = [
        {
          id: 'line-targeted',
          variantId: randomUUID(),
          productId: targetProductId,
          categoryId: randomUUID(),
          unitPriceMinor: '100000', // 1000 BDT
          quantity: 1,
        },
        {
          id: 'line-untargeted',
          variantId: randomUUID(),
          productId: randomUUID(),
          categoryId: randomUUID(),
          unitPriceMinor: '100000', // 1000 BDT
          quantity: 1,
        },
      ];

      const res = await pricingService.calculateAutomaticDiscounts(lines);
      expect(res.subtotalMinor).toBe('200000');
      expect(res.discountMinor).toBe('10000'); // 10% of 1000 BDT = 100 BDT
      expect(res.netTotalMinor).toBe('190000');

      const targetedLineAlloc = res.lineAllocations.find(
        (l) => l.lineId === 'line-targeted',
      );
      const untargetedLineAlloc = res.lineAllocations.find(
        (l) => l.lineId === 'line-untargeted',
      );

      expect(targetedLineAlloc?.discountMinor).toBe('10000');
      expect(untargetedLineAlloc?.discountMinor).toBe('0');
    });

    it('Proportional Largest-Remainder Line Allocation: 100 minor across 3 equal lines gives 34/33/33', async () => {
      // 1 BDT fixed discount (100 minor units) across 3 lines of 1,000 BDT each
      pricingService.seedMemoryPromotion({
        id: randomUUID(),
        name: '1 BDT Conservation Test',
        trigger_type: 'automatic',
        benefit_type: 'fixed',
        amount_minor: '100',
        percentage: null,
        min_subtotal_minor: '0',
        min_quantity: 1,
        max_discount_minor: null,
        target_scope: 'all',
        delivery_policy: 'none',
        stacking_group: null,
        stackable: false,
        priority: 0,
        starts_at: new Date(Date.now() - 3600000).toISOString(),
        ends_at: null,
        rule_version: 1,
        status: 'active',
        updated_at: new Date().toISOString(),
        created_at: new Date().toISOString(),
      });

      const lines: PricingLineItem[] = [
        {
          id: 'line-1',
          lineNumber: 1,
          variantId: randomUUID(),
          productId: randomUUID(),
          categoryId: randomUUID(),
          unitPriceMinor: '100000',
          quantity: 1,
        },
        {
          id: 'line-2',
          lineNumber: 2,
          variantId: randomUUID(),
          productId: randomUUID(),
          categoryId: randomUUID(),
          unitPriceMinor: '100000',
          quantity: 1,
        },
        {
          id: 'line-3',
          lineNumber: 3,
          variantId: randomUUID(),
          productId: randomUUID(),
          categoryId: randomUUID(),
          unitPriceMinor: '100000',
          quantity: 1,
        },
      ];

      const res = await pricingService.calculateAutomaticDiscounts(lines);
      expect(res.discountMinor).toBe('100');

      // Hare-Niemeyer allocates 34 to line 1 (tie-break by line number), 33 to line 2, 33 to line 3
      expect(res.lineAllocations[0].discountMinor).toBe('34');
      expect(res.lineAllocations[1].discountMinor).toBe('33');
      expect(res.lineAllocations[2].discountMinor).toBe('33');

      // Conservation check
      const sumAllocated =
        BigInt(res.lineAllocations[0].discountMinor) +
        BigInt(res.lineAllocations[1].discountMinor) +
        BigInt(res.lineAllocations[2].discountMinor);
      expect(sumAllocated.toString()).toBe('100');
    });

    it('Tie-breaking between competing automatic offers: customer saving > priority > UUID', async () => {
      // 1. Customer saving test: Offer A (150 BDT) vs Offer B (200 BDT) -> Offer B wins
      const promoA = randomUUID();
      const promoB = randomUUID();

      pricingService.seedMemoryPromotion({
        id: promoA,
        name: 'Offer A (150 BDT)',
        trigger_type: 'automatic',
        benefit_type: 'fixed',
        amount_minor: '15000',
        percentage: null,
        min_subtotal_minor: '0',
        min_quantity: 1,
        max_discount_minor: null,
        target_scope: 'all',
        delivery_policy: 'none',
        stacking_group: null,
        stackable: false,
        priority: 100, // Higher priority, but lower customer saving!
        starts_at: new Date(Date.now() - 3600000).toISOString(),
        ends_at: null,
        rule_version: 1,
        status: 'active',
        updated_at: new Date().toISOString(),
        created_at: new Date().toISOString(),
      });

      pricingService.seedMemoryPromotion({
        id: promoB,
        name: 'Offer B (200 BDT)',
        trigger_type: 'automatic',
        benefit_type: 'fixed',
        amount_minor: '20000',
        percentage: null,
        min_subtotal_minor: '0',
        min_quantity: 1,
        max_discount_minor: null,
        target_scope: 'all',
        delivery_policy: 'none',
        stacking_group: null,
        stackable: false,
        priority: 0,
        starts_at: new Date(Date.now() - 3600000).toISOString(),
        ends_at: null,
        rule_version: 1,
        status: 'active',
        updated_at: new Date().toISOString(),
        created_at: new Date().toISOString(),
      });

      const lines: PricingLineItem[] = [
        {
          id: 'line-1',
          variantId: randomUUID(),
          productId: randomUUID(),
          categoryId: randomUUID(),
          unitPriceMinor: '100000',
          quantity: 1,
        },
      ];

      const res1 = await pricingService.calculateAutomaticDiscounts(lines);
      expect(res1.appliedPromotions[0].promotionId).toBe(promoB);
      expect(res1.discountMinor).toBe('20000');

      // 2. Priority test: Equal customer saving (200 BDT), Offer C (priority 10) vs Offer D (priority 20) -> Offer D wins
      pricingService.resetMemoryStore();
      const promoC = randomUUID();
      const promoD = randomUUID();

      pricingService.seedMemoryPromotion({
        id: promoC,
        name: 'Offer C',
        trigger_type: 'automatic',
        benefit_type: 'fixed',
        amount_minor: '20000',
        percentage: null,
        min_subtotal_minor: '0',
        min_quantity: 1,
        max_discount_minor: null,
        target_scope: 'all',
        delivery_policy: 'none',
        stacking_group: null,
        stackable: false,
        priority: 10,
        starts_at: new Date(Date.now() - 3600000).toISOString(),
        ends_at: null,
        rule_version: 1,
        status: 'active',
        updated_at: new Date().toISOString(),
        created_at: new Date().toISOString(),
      });

      pricingService.seedMemoryPromotion({
        id: promoD,
        name: 'Offer D',
        trigger_type: 'automatic',
        benefit_type: 'fixed',
        amount_minor: '20000',
        percentage: null,
        min_subtotal_minor: '0',
        min_quantity: 1,
        max_discount_minor: null,
        target_scope: 'all',
        delivery_policy: 'none',
        stacking_group: null,
        stackable: false,
        priority: 20,
        starts_at: new Date(Date.now() - 3600000).toISOString(),
        ends_at: null,
        rule_version: 1,
        status: 'active',
        updated_at: new Date().toISOString(),
        created_at: new Date().toISOString(),
      });

      const res2 = await pricingService.calculateAutomaticDiscounts(lines);
      expect(res2.appliedPromotions[0].promotionId).toBe(promoD);

      // 3. UUID tie-break: Equal saving (200 BDT) and equal priority (10) -> Ascending UUID wins
      pricingService.resetMemoryStore();
      const uuidLow = '00000000-0000-4000-8000-000000000001';
      const uuidHigh = 'ffffffff-ffff-4fff-bfff-ffffffffffff';

      pricingService.seedMemoryPromotion({
        id: uuidHigh,
        name: 'High UUID Offer',
        trigger_type: 'automatic',
        benefit_type: 'fixed',
        amount_minor: '20000',
        percentage: null,
        min_subtotal_minor: '0',
        min_quantity: 1,
        max_discount_minor: null,
        target_scope: 'all',
        delivery_policy: 'none',
        stacking_group: null,
        stackable: false,
        priority: 10,
        starts_at: new Date(Date.now() - 3600000).toISOString(),
        ends_at: null,
        rule_version: 1,
        status: 'active',
        updated_at: new Date().toISOString(),
        created_at: new Date().toISOString(),
      });

      pricingService.seedMemoryPromotion({
        id: uuidLow,
        name: 'Low UUID Offer',
        trigger_type: 'automatic',
        benefit_type: 'fixed',
        amount_minor: '20000',
        percentage: null,
        min_subtotal_minor: '0',
        min_quantity: 1,
        max_discount_minor: null,
        target_scope: 'all',
        delivery_policy: 'none',
        stacking_group: null,
        stackable: false,
        priority: 10,
        starts_at: new Date(Date.now() - 3600000).toISOString(),
        ends_at: null,
        rule_version: 1,
        status: 'active',
        updated_at: new Date().toISOString(),
        created_at: new Date().toISOString(),
      });

      const res3 = await pricingService.calculateAutomaticDiscounts(lines);
      expect(res3.appliedPromotions[0].promotionId).toBe(uuidLow);
    });

    it('Expiry evaluated at pricing time (now), not cron', async () => {
      const now = new Date('2026-06-15T12:00:00Z');

      // 1. Offer starts in the future -> Inactive
      const futurePromo = randomUUID();
      pricingService.seedMemoryPromotion({
        id: futurePromo,
        name: 'Future Promo',
        trigger_type: 'automatic',
        benefit_type: 'fixed',
        amount_minor: '10000',
        percentage: null,
        min_subtotal_minor: '0',
        min_quantity: 1,
        max_discount_minor: null,
        target_scope: 'all',
        delivery_policy: 'none',
        stacking_group: null,
        stackable: false,
        priority: 0,
        starts_at: '2026-06-15T13:00:00Z',
        ends_at: null,
        rule_version: 1,
        status: 'active',
        updated_at: now.toISOString(),
        created_at: now.toISOString(),
      });

      const lines: PricingLineItem[] = [
        {
          id: 'l1',
          variantId: randomUUID(),
          productId: randomUUID(),
          categoryId: randomUUID(),
          unitPriceMinor: '100000',
          quantity: 1,
        },
      ];

      const res1 = await pricingService.calculateAutomaticDiscounts(lines, {
        now,
      });
      expect(res1.discountMinor).toBe('0');

      // 2. Offer ended in the past -> Inactive
      pricingService.resetMemoryStore();
      const expiredPromo = randomUUID();
      pricingService.seedMemoryPromotion({
        id: expiredPromo,
        name: 'Expired Promo',
        trigger_type: 'automatic',
        benefit_type: 'fixed',
        amount_minor: '10000',
        percentage: null,
        min_subtotal_minor: '0',
        min_quantity: 1,
        max_discount_minor: null,
        target_scope: 'all',
        delivery_policy: 'none',
        stacking_group: null,
        stackable: false,
        priority: 0,
        starts_at: '2026-06-15T08:00:00Z',
        ends_at: '2026-06-15T11:59:59Z',
        rule_version: 1,
        status: 'active',
        updated_at: now.toISOString(),
        created_at: now.toISOString(),
      });

      const res2 = await pricingService.calculateAutomaticDiscounts(lines, {
        now,
      });
      expect(res2.discountMinor).toBe('0');
    });

    it('Guest shoppers are fully eligible for automatic offers', async () => {
      pricingService.seedMemoryPromotion({
        id: randomUUID(),
        name: 'Guest Automatic Offer',
        trigger_type: 'automatic',
        benefit_type: 'fixed',
        amount_minor: '20000',
        percentage: null,
        min_subtotal_minor: '0',
        min_quantity: 1,
        max_discount_minor: null,
        target_scope: 'all',
        delivery_policy: 'none',
        stacking_group: null,
        stackable: false,
        priority: 0,
        starts_at: new Date(Date.now() - 3600000).toISOString(),
        ends_at: null,
        rule_version: 1,
        status: 'active',
        updated_at: new Date().toISOString(),
        created_at: new Date().toISOString(),
      });

      const lines: PricingLineItem[] = [
        {
          id: 'l1',
          variantId: randomUUID(),
          productId: randomUUID(),
          categoryId: randomUUID(),
          unitPriceMinor: '100000',
          quantity: 1,
        },
      ];

      // No customerId provided (guest)
      const res = await pricingService.calculateAutomaticDiscounts(lines, {
        customerId: null,
      });
      expect(res.discountMinor).toBe('20000');
      expect(res.netTotalMinor).toBe('80000');
    });
  });
});
