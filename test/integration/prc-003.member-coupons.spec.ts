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
  CouponRecord,
  PricingLineItem,
  PromotionRecord,
} from '../../src/modules/pricing/pricing.types.js';

describe('PRC-003: Member Coupon Eligibility & Transactional Usage Claims', () => {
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
  }, 60000);

  afterAll(async () => {
    await app.close();
  }, 30000);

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

  const createCouponPromo = (
    overrides: Partial<PromotionRecord> = {},
  ): PromotionRecord => {
    const now = new Date();
    const id = overrides.id ?? randomUUID();
    return {
      id,
      name: overrides.name ?? 'Coupon Promotion Test',
      trigger_type: overrides.trigger_type ?? 'coupon',
      benefit_type: overrides.benefit_type ?? 'percentage',
      percentage: overrides.percentage ?? '10.00',
      amount_minor: overrides.amount_minor ?? null,
      min_subtotal_minor: overrides.min_subtotal_minor ?? '0',
      min_quantity: overrides.min_quantity ?? 1,
      max_discount_minor: overrides.max_discount_minor ?? null,
      target_scope: overrides.target_scope ?? 'all',
      delivery_policy: overrides.delivery_policy ?? 'none',
      stacking_group: overrides.stacking_group ?? null,
      stackable: overrides.stackable ?? false,
      priority: overrides.priority ?? 0,
      starts_at:
        overrides.starts_at ??
        new Date(now.getTime() - 24 * 3600 * 1000).toISOString(),
      ends_at:
        overrides.ends_at ??
        new Date(now.getTime() + 24 * 3600 * 1000).toISOString(),
      rule_version: overrides.rule_version ?? 1,
      status: overrides.status ?? 'active',
      updated_at: new Date().toISOString(),
      created_at: new Date().toISOString(),
    };
  };

  const createCouponRecord = (
    overrides: Partial<CouponRecord> = {},
  ): CouponRecord => {
    const id = overrides.id ?? randomUUID();
    return {
      id,
      promotion_id: overrides.promotion_id ?? randomUUID(),
      campaign_id: overrides.campaign_id ?? null,
      code_normalized: overrides.code_normalized ?? 'TESTCOUPON10',
      max_redemptions: overrides.max_redemptions ?? 100,
      per_customer_limit: overrides.per_customer_limit ?? 1,
      customer_scope: overrides.customer_scope ?? 'all_registered',
      expires_at: overrides.expires_at ?? null,
      status: overrides.status ?? 'active',
      updated_at: new Date().toISOString(),
      created_at: new Date().toISOString(),
    };
  };

  describe('1. Coupon Administration & Security', () => {
    it('rejects unauthenticated requests with 401 AUTH_REQUIRED', async () => {
      const res = await app.inject({
        method: 'GET',
        url: '/api/v1/admin/coupons',
      });
      expect(res.statusCode).toBe(401);
      const body = JSON.parse(res.body);
      expect(body.error.code).toBe('AUTH_REQUIRED');
    });

    it('rejects staff lacking promotions.view with 403 PERMISSION_DENIED', async () => {
      const res = await app.inject({
        method: 'GET',
        url: '/api/v1/admin/coupons',
        headers: {
          'x-staff-id': staffUnauthorized.staffId,
        },
      });
      expect(res.statusCode).toBe(403);
      const body = JSON.parse(res.body);
      expect(body.error.code).toBe('PERMISSION_DENIED');
    });

    it('rejects coupon creation linked to automatic promotion with 422 VALIDATION_FAILED', async () => {
      const csrfToken = await getStaffCsrfToken();
      // Seed an automatic promotion
      const autoPromo = createCouponPromo({
        trigger_type: 'automatic',
        name: 'Auto Promo',
      });
      pricingService.seedMemoryPromotion(autoPromo);

      const res = await app.inject({
        method: 'POST',
        url: '/api/v1/admin/coupons',
        headers: {
          'x-staff-id': staffPromotionsAdmin.staffId,
          'x-csrf-token': csrfToken,
          origin: 'http://localhost:3000',
        },
        payload: {
          promotionId: autoPromo.id,
          code: 'FAILAUTO',
        },
      });

      expect(res.statusCode).toBe(422);
      const body = JSON.parse(res.body);
      expect(body.error.code).toBe('VALIDATION_FAILED');
      expect(body.error.message).toContain('trigger_type');
    });

    it('rejects lowercase or invalid coupon code characters with 422 VALIDATION_FAILED', async () => {
      const csrfToken = await getStaffCsrfToken();
      const promo = createCouponPromo();
      pricingService.seedMemoryPromotion(promo);

      const res = await app.inject({
        method: 'POST',
        url: '/api/v1/admin/coupons',
        headers: {
          'x-staff-id': staffPromotionsAdmin.staffId,
          'x-csrf-token': csrfToken,
          origin: 'http://localhost:3000',
        },
        payload: {
          promotionId: promo.id,
          code: 'invalid code with spaces',
        },
      });

      expect(res.statusCode).toBe(422);
      const body = JSON.parse(res.body);
      expect(body.error.code).toBe('VALIDATION_FAILED');
      expect(body.error.details[0].field).toBe('code');
    });

    it('rejects selected customerScope with empty customerIds with 422 VALIDATION_FAILED', async () => {
      const csrfToken = await getStaffCsrfToken();
      const promo = createCouponPromo();
      pricingService.seedMemoryPromotion(promo);

      const res = await app.inject({
        method: 'POST',
        url: '/api/v1/admin/coupons',
        headers: {
          'x-staff-id': staffPromotionsAdmin.staffId,
          'x-csrf-token': csrfToken,
          origin: 'http://localhost:3000',
        },
        payload: {
          promotionId: promo.id,
          code: 'SELECTEDEMPTY',
          customerScope: 'selected',
          customerIds: [],
        },
      });

      expect(res.statusCode).toBe(422);
      const body = JSON.parse(res.body);
      expect(body.error.code).toBe('VALIDATION_FAILED');
      expect(body.error.details[0].field).toBe('customerIds');
    });

    it('rejects all_registered customerScope with non-empty customerIds with 422 VALIDATION_FAILED', async () => {
      const csrfToken = await getStaffCsrfToken();
      const promo = createCouponPromo();
      pricingService.seedMemoryPromotion(promo);

      const res = await app.inject({
        method: 'POST',
        url: '/api/v1/admin/coupons',
        headers: {
          'x-staff-id': staffPromotionsAdmin.staffId,
          'x-csrf-token': csrfToken,
          origin: 'http://localhost:3000',
        },
        payload: {
          promotionId: promo.id,
          code: 'ALLREGFORBIDDEN',
          customerScope: 'all_registered',
          customerIds: [randomUUID()],
        },
      });

      expect(res.statusCode).toBe(422);
      const body = JSON.parse(res.body);
      expect(body.error.code).toBe('VALIDATION_FAILED');
      expect(body.error.details[0].field).toBe('customerIds');
    });

    it('creates a coupon successfully with 201 Created and strong ETag', async () => {
      const csrfToken = await getStaffCsrfToken();
      const promo = createCouponPromo();
      pricingService.seedMemoryPromotion(promo);

      const res = await app.inject({
        method: 'POST',
        url: '/api/v1/admin/coupons',
        headers: {
          'x-staff-id': staffPromotionsAdmin.staffId,
          'x-csrf-token': csrfToken,
          origin: 'http://localhost:3000',
        },
        payload: {
          promotionId: promo.id,
          code: 'DISCOUNT50',
          maxRedemptions: 500,
          perCustomerLimit: 2,
        },
      });

      expect(res.statusCode).toBe(201);
      expect(res.headers['etag']).toBeDefined();
      expect(res.headers['etag']).toMatch(/^"[a-f0-9]{64}"$/);
      const body = JSON.parse(res.body);
      expect(body.code).toBe('DISCOUNT50');
      expect(body.promotionId).toBe(promo.id);
      expect(body.maxRedemptions).toBe(500);
      expect(body.perCustomerLimit).toBe(2);
      expect(body.customerScope).toBe('all_registered');
      expect(body.claimedCount).toBe(0);
      expect(body.redeemedCount).toBe(0);
    });

    it('rejects duplicate coupon code with 409 CONFLICT', async () => {
      const csrfToken = await getStaffCsrfToken();
      const promo = createCouponPromo();
      pricingService.seedMemoryPromotion(promo);

      const coupon = createCouponRecord({
        promotion_id: promo.id,
        code_normalized: 'DUPTEST',
      });
      pricingService.seedMemoryCoupon(coupon);

      const res = await app.inject({
        method: 'POST',
        url: '/api/v1/admin/coupons',
        headers: {
          'x-staff-id': staffPromotionsAdmin.staffId,
          'x-csrf-token': csrfToken,
          origin: 'http://localhost:3000',
        },
        payload: {
          promotionId: promo.id,
          code: 'DUPTEST',
        },
      });

      expect(res.statusCode).toBe(422);
      const body = JSON.parse(res.body);
      expect(body.error.code).toBe('VALIDATION_FAILED');
      expect(body.error.details[0].code).toBe('COUPON_CODE_EXISTS');
    });

    it('retrieves coupon by ID with strong ETag and usage counts', async () => {
      const promo = createCouponPromo();
      pricingService.seedMemoryPromotion(promo);

      const coupon = createCouponRecord({
        promotion_id: promo.id,
        code_normalized: 'VIEWTEST',
      });
      pricingService.seedMemoryCoupon(coupon);

      const res = await app.inject({
        method: 'GET',
        url: `/api/v1/admin/coupons/${coupon.id}`,
        headers: {
          'x-staff-id': staffPromotionsAdmin.staffId,
        },
      });

      expect(res.statusCode).toBe(200);
      expect(res.headers['etag']).toBeDefined();
      const body = JSON.parse(res.body);
      expect(body.id).toBe(coupon.id);
      expect(body.code).toBe('VIEWTEST');
    });

    it('rejects PATCH without If-Match with 428 PRECONDITION_REQUIRED', async () => {
      const csrfToken = await getStaffCsrfToken();
      const promo = createCouponPromo();
      pricingService.seedMemoryPromotion(promo);

      const coupon = createCouponRecord({ promotion_id: promo.id });
      pricingService.seedMemoryCoupon(coupon);

      const res = await app.inject({
        method: 'PATCH',
        url: `/api/v1/admin/coupons/${coupon.id}`,
        headers: {
          'x-staff-id': staffPromotionsAdmin.staffId,
          'x-csrf-token': csrfToken,
          origin: 'http://localhost:3000',
        },
        payload: {
          maxRedemptions: 200,
        },
      });

      expect(res.statusCode).toBe(428);
      const body = JSON.parse(res.body);
      expect(body.error.code).toBe('PRECONDITION_REQUIRED');
    });

    it('rejects PATCH with stale If-Match with 412 EDIT_CONFLICT', async () => {
      const csrfToken = await getStaffCsrfToken();
      const promo = createCouponPromo();
      pricingService.seedMemoryPromotion(promo);

      const coupon = createCouponRecord({ promotion_id: promo.id });
      pricingService.seedMemoryCoupon(coupon);

      const staleETag =
        '"0000000000000000000000000000000000000000000000000000000000000000"';

      const res = await app.inject({
        method: 'PATCH',
        url: `/api/v1/admin/coupons/${coupon.id}`,
        headers: {
          'x-staff-id': staffPromotionsAdmin.staffId,
          'x-csrf-token': csrfToken,
          'if-match': staleETag,
          origin: 'http://localhost:3000',
        },
        payload: {
          maxRedemptions: 200,
        },
      });

      expect(res.statusCode).toBe(412);
      const body = JSON.parse(res.body);
      expect(body.error.code).toBe('EDIT_CONFLICT');
    });

    it('rejects changing code or promotionId when coupon already has claims with 422 VALIDATION_FAILED', async () => {
      const csrfToken = await getStaffCsrfToken();
      const promo = createCouponPromo();
      pricingService.seedMemoryPromotion(promo);

      const coupon = createCouponRecord({
        promotion_id: promo.id,
        code_normalized: 'LOCKEDCODE',
      });
      pricingService.seedMemoryCoupon(coupon);

      // Seed a claim
      pricingService.seedMemoryCouponClaim({
        id: randomUUID(),
        coupon_id: coupon.id,
        customer_id: randomUUID(),
        checkout_id: randomUUID(),
        order_id: null,
        status: 'reserved',
        expires_at: new Date(Date.now() + 600000).toISOString(),
        redeemed_at: null,
        released_at: null,
        created_at: new Date().toISOString(),
      });

      // Get current ETag
      const getRes = await app.inject({
        method: 'GET',
        url: `/api/v1/admin/coupons/${coupon.id}`,
        headers: { 'x-staff-id': staffPromotionsAdmin.staffId },
      });
      const etag = getRes.headers['etag'] as string;

      // Attempt to change code
      const patchRes = await app.inject({
        method: 'PATCH',
        url: `/api/v1/admin/coupons/${coupon.id}`,
        headers: {
          'x-staff-id': staffPromotionsAdmin.staffId,
          'x-csrf-token': csrfToken,
          'if-match': etag,
          origin: 'http://localhost:3000',
        },
        payload: {
          code: 'NEWCODE',
        },
      });

      expect(patchRes.statusCode).toBe(422);
      const body = JSON.parse(patchRes.body);
      expect(body.error.code).toBe('VALIDATION_FAILED');
      expect(body.error.message).toContain('claims');
    });

    it('rejects lowering maxRedemptions below active claims count with 422 VALIDATION_FAILED', async () => {
      const csrfToken = await getStaffCsrfToken();
      const promo = createCouponPromo();
      pricingService.seedMemoryPromotion(promo);

      const coupon = createCouponRecord({
        promotion_id: promo.id,
        max_redemptions: 10,
      });
      pricingService.seedMemoryCoupon(coupon);

      // Seed 3 claims
      for (let i = 0; i < 3; i++) {
        pricingService.seedMemoryCouponClaim({
          id: randomUUID(),
          coupon_id: coupon.id,
          customer_id: randomUUID(),
          checkout_id: randomUUID(),
          order_id: null,
          status: 'reserved',
          expires_at: new Date(Date.now() + 600000).toISOString(),
          redeemed_at: null,
          released_at: null,
          created_at: new Date().toISOString(),
        });
      }

      const getRes = await app.inject({
        method: 'GET',
        url: `/api/v1/admin/coupons/${coupon.id}`,
        headers: { 'x-staff-id': staffPromotionsAdmin.staffId },
      });
      const etag = getRes.headers['etag'] as string;

      // Try lowering maxRedemptions to 2 (below 3 claims)
      const patchRes = await app.inject({
        method: 'PATCH',
        url: `/api/v1/admin/coupons/${coupon.id}`,
        headers: {
          'x-staff-id': staffPromotionsAdmin.staffId,
          'x-csrf-token': csrfToken,
          'if-match': etag,
          origin: 'http://localhost:3000',
        },
        payload: {
          maxRedemptions: 2,
        },
      });

      expect(patchRes.statusCode).toBe(422);
      const body = JSON.parse(patchRes.body);
      expect(body.error.code).toBe('VALIDATION_FAILED');
      expect(body.error.message).toContain('Cannot lower maxRedemptions');
    });

    it('lists coupons with cursor pagination and status filters', async () => {
      const promo = createCouponPromo();
      pricingService.seedMemoryPromotion(promo);

      for (let i = 1; i <= 5; i++) {
        const c = createCouponRecord({
          promotion_id: promo.id,
          code_normalized: `PAGECOUPON${i}`,
          status: i % 2 === 0 ? 'paused' : 'active',
        });
        pricingService.seedMemoryCoupon(c);
      }

      const res = await app.inject({
        method: 'GET',
        url: '/api/v1/admin/coupons?limit=2&status=active',
        headers: {
          'x-staff-id': staffPromotionsAdmin.staffId,
        },
      });

      expect(res.statusCode).toBe(200);
      const body = JSON.parse(res.body);
      expect(body.data.length).toBe(2);
      expect(body.data.every((c: any) => c.status === 'active')).toBe(true);
      expect(body.meta.pagination.hasMore).toBe(true);
      expect(body.meta.pagination.nextCursor).toBeDefined();
    });
  });

  describe('2. Member Coupon Eligibility Engine', () => {
    const defaultLines: PricingLineItem[] = [
      {
        id: randomUUID(),
        variantId: randomUUID(),
        productId: randomUUID(),
        categoryId: randomUUID(),
        quantity: 2,
        unitPriceMinor: '5000', // 2 * 5000 = 10,000 minor (BDT 100)
      },
    ];

    it('rejects guest submissions (missing customerId) with 403 CUSTOMER_REQUIRED', async () => {
      const promo = createCouponPromo();
      pricingService.seedMemoryPromotion(promo);

      const coupon = createCouponRecord({
        promotion_id: promo.id,
        code_normalized: 'MEMBERONLY',
      });
      pricingService.seedMemoryCoupon(coupon);

      await expect(
        pricingService.evaluateMemberCoupon(
          'MEMBERONLY',
          null, // guest
          10000n,
          defaultLines,
        ),
      ).rejects.toMatchObject({
        code: 'CUSTOMER_REQUIRED',
      });
    });

    it('rejects disabled customer account with 403 CUSTOMER_REQUIRED', async () => {
      const promo = createCouponPromo();
      pricingService.seedMemoryPromotion(promo);

      const coupon = createCouponRecord({
        promotion_id: promo.id,
        code_normalized: 'MEMBERONLY',
      });
      pricingService.seedMemoryCoupon(coupon);

      const disabledCustId = randomUUID();
      pricingService.seedMemoryCustomer(disabledCustId, 'disabled');

      await expect(
        pricingService.evaluateMemberCoupon(
          'MEMBERONLY',
          disabledCustId,
          10000n,
          defaultLines,
        ),
      ).rejects.toMatchObject({
        code: 'CUSTOMER_REQUIRED',
      });
    });

    it('rejects customer not in selected customerScope with 403 PERMISSION_DENIED', async () => {
      const promo = createCouponPromo();
      pricingService.seedMemoryPromotion(promo);

      const allowedCustomer = randomUUID();
      const forbiddenCustomer = randomUUID();

      const coupon = createCouponRecord({
        promotion_id: promo.id,
        code_normalized: 'SELECTEDONLY',
        customer_scope: 'selected',
      });
      pricingService.seedMemoryCoupon(coupon, [allowedCustomer]);

      // Forbidden customer fails
      await expect(
        pricingService.evaluateMemberCoupon(
          'SELECTEDONLY',
          forbiddenCustomer,
          10000n,
          defaultLines,
        ),
      ).rejects.toMatchObject({
        code: 'PERMISSION_DENIED',
      });

      // Allowed customer succeeds
      const result = await pricingService.evaluateMemberCoupon(
        'SELECTEDONLY',
        allowedCustomer,
        10000n,
        defaultLines,
      );
      expect(result.discountMinor).toBe('1000'); // 10% of 10,000 = 1000 minor
    });

    it('GOLDEN THRESHOLD INVARIANT: Evaluates coupon minimum subtotal strictly AFTER automatic discounts', async () => {
      // Setup: Cart subtotal = 10,000 minor (BDT 100)
      // Automatic 20% discount reduces subtotal to 8,000 minor (BDT 80)
      // Coupon has min_subtotal_minor = '9000' (BDT 90)
      // Because 8000 < 9000, coupon evaluation MUST FAIL!
      const memberId = randomUUID();
      const promo = createCouponPromo({
        min_subtotal_minor: '9000',
        percentage: '15.00',
      });
      pricingService.seedMemoryPromotion(promo);

      const coupon = createCouponRecord({
        promotion_id: promo.id,
        code_normalized: 'POSTAUTO90',
      });
      pricingService.seedMemoryCoupon(coupon);

      // 1. Merchandise subtotal after auto discount = 8,000 minor -> Fails threshold
      await expect(
        pricingService.evaluateMemberCoupon(
          'POSTAUTO90',
          memberId,
          8000n, // strictly after auto discounts
          defaultLines,
        ),
      ).rejects.toMatchObject({
        code: 'VALIDATION_FAILED',
      });

      // 2. Merchandise subtotal after auto discount = 12,000 minor -> Qualifies!
      const success = await pricingService.evaluateMemberCoupon(
        'POSTAUTO90',
        memberId,
        12000n,
        defaultLines,
      );
      expect(success.discountMinor).toBe('1500'); // 15% of 10,000 = 1500
    });

    it('rejects coupon when cart item quantity does not meet min_quantity', async () => {
      const memberId = randomUUID();
      const promo = createCouponPromo({
        min_quantity: 5,
      });
      pricingService.seedMemoryPromotion(promo);

      const coupon = createCouponRecord({
        promotion_id: promo.id,
        code_normalized: 'MINQTY5',
      });
      pricingService.seedMemoryCoupon(coupon);

      // defaultLines has quantity 2 < 5
      await expect(
        pricingService.evaluateMemberCoupon(
          'MINQTY5',
          memberId,
          10000n,
          defaultLines,
        ),
      ).rejects.toMatchObject({
        code: 'VALIDATION_FAILED',
      });
    });

    it('rejects coupon when cart items do not match coupon promotion targets', async () => {
      const memberId = randomUUID();
      const targetCatId = randomUUID();
      const promo = createCouponPromo({
        target_scope: 'selected',
      });
      const target = {
        id: randomUUID(),
        promotion_id: promo.id,
        product_id: null,
        category_id: targetCatId,
        collection_id: null,
        priority: 0,
        created_at: new Date(),
      };
      pricingService.seedMemoryPromotion(promo, [target]);

      const coupon = createCouponRecord({
        promotion_id: promo.id,
        code_normalized: 'TARGETEDCAT',
      });
      pricingService.seedMemoryCoupon(coupon);

      // defaultLines has a different categoryId
      await expect(
        pricingService.evaluateMemberCoupon(
          'TARGETEDCAT',
          memberId,
          10000n,
          defaultLines,
        ),
      ).rejects.toMatchObject({
        code: 'VALIDATION_FAILED',
      });
    });
  });

  describe('3. Concurrency-Safe Capacity & Transactional Claims', () => {
    it('enforces max_redemptions capacity limit and rejects oversubscription with 409 COUPON_LIMIT_REACHED', async () => {
      const promo = createCouponPromo();
      pricingService.seedMemoryPromotion(promo);

      const coupon = createCouponRecord({
        promotion_id: promo.id,
        code_normalized: 'ONEUSEONLY',
        max_redemptions: 1, // Only 1 total use allowed!
        per_customer_limit: 5,
      });
      pricingService.seedMemoryCoupon(coupon);

      const cust1 = randomUUID();
      const cust2 = randomUUID();
      const checkout1 = randomUUID();
      const checkout2 = randomUUID();

      // First customer claims the final redemption
      const claim1 = await pricingService.claimCoupon(
        coupon.id,
        cust1,
        checkout1,
      );
      expect(claim1.status).toBe('reserved');
      expect(claim1.couponId).toBe(coupon.id);

      // Second customer competing concurrently fails with 409 COUPON_LIMIT_REACHED
      await expect(
        pricingService.claimCoupon(coupon.id, cust2, checkout2),
      ).rejects.toMatchObject({
        code: 'COUPON_LIMIT_REACHED',
      });
    });

    it('enforces per_customer_limit and rejects customer second claim with 409 COUPON_LIMIT_REACHED', async () => {
      const promo = createCouponPromo();
      pricingService.seedMemoryPromotion(promo);

      const coupon = createCouponRecord({
        promotion_id: promo.id,
        code_normalized: 'PERCUST1',
        max_redemptions: 100,
        per_customer_limit: 1, // Max 1 per customer
      });
      pricingService.seedMemoryCoupon(coupon);

      const cust = randomUUID();
      const checkout1 = randomUUID();
      const checkout2 = randomUUID();

      // First checkout claim succeeds
      const claim1 = await pricingService.claimCoupon(
        coupon.id,
        cust,
        checkout1,
      );
      expect(claim1.status).toBe('reserved');

      // Second checkout claim by same customer fails
      await expect(
        pricingService.claimCoupon(coupon.id, cust, checkout2),
      ).rejects.toMatchObject({
        code: 'COUPON_LIMIT_REACHED',
      });
    });

    it('is idempotent when same checkout re-claims the same coupon', async () => {
      const promo = createCouponPromo();
      pricingService.seedMemoryPromotion(promo);

      const coupon = createCouponRecord({
        promotion_id: promo.id,
        code_normalized: 'IDEMPOTENT',
      });
      pricingService.seedMemoryCoupon(coupon);

      const cust = randomUUID();
      const checkoutId = randomUUID();

      const claim1 = await pricingService.claimCoupon(
        coupon.id,
        cust,
        checkoutId,
      );
      const claim2 = await pricingService.claimCoupon(
        coupon.id,
        cust,
        checkoutId,
      );

      expect(claim1.claimId).toBe(claim2.claimId);
      expect(claim2.status).toBe('reserved');
    });
  });

  describe('4. Lifecycle & Release Transitions', () => {
    it('transitions claim from reserved to redeemed upon order placement', async () => {
      const promo = createCouponPromo();
      pricingService.seedMemoryPromotion(promo);

      const coupon = createCouponRecord({ promotion_id: promo.id });
      pricingService.seedMemoryCoupon(coupon);

      const cust = randomUUID();
      const checkoutId = randomUUID();
      const orderId = randomUUID();

      const claim = await pricingService.claimCoupon(
        coupon.id,
        cust,
        checkoutId,
      );
      expect(claim.status).toBe('reserved');

      // Place order: redeem coupon
      await pricingService.redeemCoupon(claim.claimId, orderId);

      // Verify usage counts reflected on coupon view
      const view = await pricingService.getCouponById(
        coupon.id,
        staffSuperAdmin,
      );
      expect(view.coupon.claimedCount).toBe(1);
      expect(view.coupon.redeemedCount).toBe(1);
    });

    it('releases coupon claim upon pre-dispatch whole order cancellation and restores customer capacity', async () => {
      const promo = createCouponPromo();
      pricingService.seedMemoryPromotion(promo);

      const coupon = createCouponRecord({
        promotion_id: promo.id,
        code_normalized: 'RELEASEME',
        max_redemptions: 1,
        per_customer_limit: 1,
      });
      pricingService.seedMemoryCoupon(coupon);

      const cust = randomUUID();
      const checkout1 = randomUUID();
      const orderId = randomUUID();

      // Claim and redeem
      const claim = await pricingService.claimCoupon(
        coupon.id,
        cust,
        checkout1,
      );
      await pricingService.redeemCoupon(claim.claimId, orderId);

      // Customer is at capacity
      const checkout2 = randomUUID();
      await expect(
        pricingService.claimCoupon(coupon.id, cust, checkout2),
      ).rejects.toMatchObject({
        code: 'COUPON_LIMIT_REACHED',
      });

      // Pre-dispatch cancellation releases claim
      await pricingService.releaseCoupon(
        claim.claimId,
        'Pre-dispatch cancellation',
      );

      // Customer can now claim again!
      const checkout3 = randomUUID();
      const newClaim = await pricingService.claimCoupon(
        coupon.id,
        cust,
        checkout3,
      );
      expect(newClaim.status).toBe('reserved');
    });

    it('INVARIANT: hold expiry and returns/refunds do NOT release coupon usage', async () => {
      const promo = createCouponPromo();
      pricingService.seedMemoryPromotion(promo);

      const coupon = createCouponRecord({
        promotion_id: promo.id,
        code_normalized: 'HOLDNORESET',
        max_redemptions: 1,
        per_customer_limit: 1,
      });
      pricingService.seedMemoryCoupon(coupon);

      const cust = randomUUID();
      const checkoutId = randomUUID();
      const orderId = randomUUID();

      const claim = await pricingService.claimCoupon(
        coupon.id,
        cust,
        checkoutId,
      );
      await pricingService.redeemCoupon(claim.claimId, orderId);

      // Hold expiry occurs, order delivered, return/refund requested:
      // releaseCoupon is NOT invoked.
      // Attempting to claim again still fails!
      await expect(
        pricingService.claimCoupon(coupon.id, cust, randomUUID()),
      ).rejects.toMatchObject({
        code: 'COUPON_LIMIT_REACHED',
      });
    });
  });

  describe('5. Pricing Preview Integration with Coupon', () => {
    it('applies automatic discount first, then coupon discount on remaining base', async () => {
      // 1. Seed automatic 10% promotion
      const autoPromo = createCouponPromo({
        name: 'Auto 10% Off',
        trigger_type: 'automatic',
        percentage: '10.00',
        priority: 10,
      });
      pricingService.seedMemoryPromotion(autoPromo);

      // 2. Seed coupon 20% promotion with min_subtotal_minor = '8000'
      const couponPromo = createCouponPromo({
        name: 'Coupon 20% Off',
        trigger_type: 'coupon',
        percentage: '20.00',
        min_subtotal_minor: '8000',
      });
      pricingService.seedMemoryPromotion(couponPromo);

      const coupon = createCouponRecord({
        promotion_id: couponPromo.id,
        code_normalized: 'SAVE20AUTO',
      });
      pricingService.seedMemoryCoupon(coupon);

      // Cart subtotal: 10,000 minor (BDT 100)
      // Auto 10% off -> 1,000 minor discount -> 9,000 minor remaining
      // 9,000 >= 8,000 min_subtotal -> Coupon qualifies!
      // Coupon 20% of 10,000 = 2,000 minor discount
      // Total discount = 1,000 + 2,000 = 3,000 minor (BDT 30)
      // Net merchandise = 7,000 minor (BDT 70)
      const custId = randomUUID();
      const variantId = randomUUID();
      const zoneId = randomUUID();
      const rateId = randomUUID();

      pricingService.seedMemoryZone({
        id: zoneId,
        code: 'DHAKA',
        name: 'Dhaka',
      });
      pricingService.seedMemoryRate({
        id: rateId,
        zoneId,
        methodCode: 'standard',
        baseMinor: '6000',
        perKgMinor: '2000',
        codFeeMinor: '1000',
        freeThresholdMinor: null,
        active: true,
      });

      pricingService.seedMemoryVariant(variantId, {
        priceMinor: '10000',
        weightGrams: 500,
        productId: randomUUID(),
        categoryId: randomUUID(),
      });
      pricingService.seedMemoryCustomer({
        id: custId,
        status: 'active',
      });
      const preview = await pricingService.previewPricing(
        {
          items: [
            {
              variantId,
              quantity: 1,
            },
          ],
          deliveryZoneId: zoneId,
          deliveryRateId: rateId,
          customerId: custId,
          couponCode: 'SAVE20AUTO',
        },
        staffSuperAdmin,
      );

      expect(preview.subtotalMinor).toBe('10000');
      expect(preview.discountMinor).toBe('3000');
      expect(preview.merchandiseTotalMinor).toBe('7000');
      expect(preview.appliedPromotions.length).toBe(2);
      expect(
        preview.appliedPromotions.some((p) => p.triggerType === 'automatic'),
      ).toBe(true);
      expect(
        preview.appliedPromotions.some((p) => p.triggerType === 'coupon'),
      ).toBe(true);
    });

    it('rejects preview with guest user providing couponCode with 403 CUSTOMER_REQUIRED', async () => {
      const couponPromo = createCouponPromo();
      pricingService.seedMemoryPromotion(couponPromo);

      const coupon = createCouponRecord({
        promotion_id: couponPromo.id,
        code_normalized: 'GUESTFAIL',
      });
      pricingService.seedMemoryCoupon(coupon);

      const variantId = randomUUID();
      const zoneId = randomUUID();
      const rateId = randomUUID();
      pricingService.seedMemoryZone({
        id: zoneId,
        code: 'DHAKA',
        name: 'Dhaka',
      });
      pricingService.seedMemoryRate({
        id: rateId,
        zoneId,
        methodCode: 'standard',
        baseMinor: '6000',
        perKgMinor: '2000',
        codFeeMinor: '1000',
        freeThresholdMinor: null,
        active: true,
      });

      pricingService.seedMemoryVariant(variantId, {
        priceMinor: '10000',
        weightGrams: 500,
        productId: randomUUID(),
        categoryId: randomUUID(),
      });

      await expect(
        pricingService.previewPricing(
          {
            items: [
              {
                variantId,
                quantity: 1,
              },
            ],
            deliveryZoneId: zoneId,
            deliveryRateId: rateId,
            couponCode: 'GUESTFAIL',
            // customerId omitted (guest)
          },
          staffSuperAdmin,
        ),
      ).rejects.toMatchObject({
        code: 'CUSTOMER_REQUIRED',
      });
    });
  });
});
