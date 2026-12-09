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
  PromotionInput,
  PromotionRecord,
  PromotionTargetRecord,
  PromotionTierRecord,
} from '../../src/modules/pricing/pricing.types.js';

describe('PRC-002: Quantity Tiers, Stacking, Free Delivery & Preview Integration Tests', () => {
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

  // Helper to create active automatic promotion record
  const createPromoRecord = (
    overrides: Partial<PromotionRecord> = {},
  ): PromotionRecord => {
    const now = new Date();
    const id = overrides.id ?? randomUUID();
    return {
      id,
      name: overrides.name ?? 'Test Promotion',
      trigger_type: overrides.trigger_type ?? 'automatic',
      benefit_type: overrides.benefit_type ?? 'fixed',
      amount_minor: overrides.amount_minor ?? null,
      percentage: overrides.percentage ?? null,
      min_subtotal_minor: overrides.min_subtotal_minor ?? '0',
      min_quantity: overrides.min_quantity ?? 1,
      max_discount_minor: overrides.max_discount_minor ?? null,
      target_scope: overrides.target_scope ?? 'all',
      delivery_policy: overrides.delivery_policy ?? 'none',
      stacking_group: overrides.stacking_group ?? null,
      stackable: overrides.stackable ?? false,
      priority: overrides.priority ?? 0,
      starts_at: overrides.starts_at ?? new Date(now.getTime() - 3600000),
      ends_at: overrides.ends_at ?? new Date(now.getTime() + 86400000),
      rule_version: 1,
      status: overrides.status ?? 'active',
      updated_at: now,
      created_at: now,
    };
  };

  // =========================================================================
  // 1. Quantity-Tier Volume Pricing Integration
  // =========================================================================
  describe('1. Quantity-Tier Volume Pricing (benefit_type = quantity_tier)', () => {
    it('validates strictly increasing minQuantity and enforces <= 10 tiers', async () => {
      const csrf = await getStaffCsrfToken();

      // Case A: non-strictly increasing (descending)
      const resDescending = await app.inject({
        method: 'POST',
        url: '/api/v1/admin/promotions',
        headers: {
          'x-staff-id': staffPromotionsAdmin.staffId,
          'x-csrf-token': csrf,
          origin: 'http://localhost:3000',
        },
        payload: {
          name: 'Invalid Tiers Order',
          triggerType: 'automatic',
          benefitType: 'quantity_tier',
          startsAt: '2026-10-01T00:00:00Z',
          tiers: [
            { minQuantity: 5, benefitType: 'fixed', amountMinor: '5000' },
            { minQuantity: 3, benefitType: 'fixed', amountMinor: '2000' },
          ],
        },
      });
      expect(resDescending.statusCode).toBe(422);
      expect(JSON.parse(resDescending.body).error.code).toBe(
        'VALIDATION_FAILED',
      );

      // Case B: duplicate minQuantity
      const resDuplicate = await app.inject({
        method: 'POST',
        url: '/api/v1/admin/promotions',
        headers: {
          'x-staff-id': staffPromotionsAdmin.staffId,
          'x-csrf-token': csrf,
          origin: 'http://localhost:3000',
        },
        payload: {
          name: 'Duplicate Tier Quantity',
          triggerType: 'automatic',
          benefitType: 'quantity_tier',
          startsAt: '2026-10-01T00:00:00Z',
          tiers: [
            { minQuantity: 3, benefitType: 'fixed', amountMinor: '2000' },
            { minQuantity: 3, benefitType: 'percentage', percentage: '10.00' },
          ],
        },
      });
      expect(resDuplicate.statusCode).toBe(422);

      // Case C: > 10 tiers
      const elevenTiers = Array.from({ length: 11 }, (_, i) => ({
        minQuantity: i + 1,
        benefitType: 'fixed' as const,
        amountMinor: `${(i + 1) * 1000}`,
      }));
      const resExcessTiers = await app.inject({
        method: 'POST',
        url: '/api/v1/admin/promotions',
        headers: {
          'x-staff-id': staffPromotionsAdmin.staffId,
          'x-csrf-token': csrf,
          origin: 'http://localhost:3000',
        },
        payload: {
          name: 'Eleven Tiers Exceed Limit',
          triggerType: 'automatic',
          benefitType: 'quantity_tier',
          startsAt: '2026-10-01T00:00:00Z',
          tiers: elevenTiers,
        },
      });
      expect(resExcessTiers.statusCode).toBe(422);
    });

    it('creates and persists promotion tiers with strictly increasing minQuantity', async () => {
      const csrf = await getStaffCsrfToken();
      const createRes = await app.inject({
        method: 'POST',
        url: '/api/v1/admin/promotions',
        headers: {
          'x-staff-id': staffPromotionsAdmin.staffId,
          'x-csrf-token': csrf,
          origin: 'http://localhost:3000',
        },
        payload: {
          name: 'Volume Shirt Discount',
          triggerType: 'automatic',
          benefitType: 'quantity_tier',
          startsAt: '2026-10-01T00:00:00Z',
          tiers: [
            { minQuantity: 3, benefitType: 'percentage', percentage: '10.00' },
            { minQuantity: 5, benefitType: 'percentage', percentage: '20.00' },
            { minQuantity: 10, benefitType: 'fixed', amountMinor: '50000' },
          ],
        },
      });
      expect(createRes.statusCode).toBe(201);
      const created = JSON.parse(createRes.body);
      expect(created.benefitType).toBe('quantity_tier');
      expect(created.tiers).toHaveLength(3);
      expect(created.tiers[0].minQuantity).toBe(3);
      expect(created.tiers[0].percentage).toBe('10.00');
      expect(created.tiers[2].minQuantity).toBe(10);
      expect(created.tiers[2].amountMinor).toBe('50000');

      // Fetch by ID and verify tiers are returned
      const getRes = await app.inject({
        method: 'GET',
        url: `/api/v1/admin/promotions/${created.id}`,
        headers: { 'x-staff-id': staffPromotionsAdmin.staffId },
      });
      expect(getRes.statusCode).toBe(200);
      const fetched = JSON.parse(getRes.body);
      expect(fetched.tiers).toHaveLength(3);
    });

    it('evaluates highest eligible quantity tier correctly (below tier, intermediate tier, highest tier)', async () => {
      const promoId = randomUUID();
      const promo = createPromoRecord({
        id: promoId,
        name: 'Tiered Volume Sale',
        benefit_type: 'quantity_tier',
      });
      const tiers: PromotionTierRecord[] = [
        {
          id: randomUUID(),
          promotion_id: promoId,
          min_quantity: 3,
          benefit_type: 'fixed',
          amount_minor: '10000', // 100 BDT
          percentage: null,
          created_at: new Date(),
        },
        {
          id: randomUUID(),
          promotion_id: promoId,
          min_quantity: 5,
          benefit_type: 'fixed',
          amount_minor: '30000', // 300 BDT
          percentage: null,
          created_at: new Date(),
        },
        {
          id: randomUUID(),
          promotion_id: promoId,
          min_quantity: 10,
          benefit_type: 'percentage',
          amount_minor: null,
          percentage: '25.00', // 25%
          created_at: new Date(),
        },
      ];
      pricingService.seedMemoryPromotion(promo, [], tiers);

      // Scenario A: Qty = 2 (Below lowest tier 3) -> 0 discount
      const linesQty2: PricingLineItem[] = [
        {
          id: randomUUID(),
          variantId: randomUUID(),
          productId: randomUUID(),
          categoryId: randomUUID(),
          unitPriceMinor: '100000', // 1000 BDT
          quantity: 2,
        },
      ];
      const resA = await pricingService.calculateAutomaticDiscounts(linesQty2);
      expect(resA.discountMinor).toBe('0');
      expect(resA.appliedPromotions).toHaveLength(0);

      // Scenario B: Qty = 4 (Qualifies for tier 1: qty >= 3, saving 100 BDT)
      const linesQty4: PricingLineItem[] = [
        {
          id: randomUUID(),
          variantId: randomUUID(),
          productId: randomUUID(),
          categoryId: randomUUID(),
          unitPriceMinor: '100000',
          quantity: 4,
        },
      ];
      const resB = await pricingService.calculateAutomaticDiscounts(linesQty4);
      expect(resB.discountMinor).toBe('10000'); // 100 BDT
      expect(resB.appliedPromotions).toHaveLength(1);
      expect(resB.appliedPromotions[0].tierApplied).toEqual({
        minQuantity: 3,
        benefitType: 'fixed',
      });

      // Scenario C: Qty = 6 (Qualifies for tier 2: qty >= 5, saving 300 BDT)
      const linesQty6: PricingLineItem[] = [
        {
          id: randomUUID(),
          variantId: randomUUID(),
          productId: randomUUID(),
          categoryId: randomUUID(),
          unitPriceMinor: '100000',
          quantity: 6,
        },
      ];
      const resC = await pricingService.calculateAutomaticDiscounts(linesQty6);
      expect(resC.discountMinor).toBe('30000'); // 300 BDT
      expect(resC.appliedPromotions[0].tierApplied).toEqual({
        minQuantity: 5,
        benefitType: 'fixed',
      });

      // Scenario D: Qty = 12 (Qualifies for highest tier 3: qty >= 10, 25% off 12,000 BDT = 3,000 BDT)
      const linesQty12: PricingLineItem[] = [
        {
          id: randomUUID(),
          variantId: randomUUID(),
          productId: randomUUID(),
          categoryId: randomUUID(),
          unitPriceMinor: '100000',
          quantity: 12,
        },
      ];
      const resD = await pricingService.calculateAutomaticDiscounts(linesQty12);
      expect(resD.subtotalMinor).toBe('1200000'); // 12,000 BDT
      expect(resD.discountMinor).toBe('300000'); // 3,000 BDT (25%)
      expect(resD.netTotalMinor).toBe('900000'); // 9,000 BDT
      expect(resD.appliedPromotions[0].tierApplied).toEqual({
        minQuantity: 10,
        benefitType: 'percentage',
      });
    });

    it('enforces root max_discount_minor cap on percentage quantity tier', async () => {
      const promoId = randomUUID();
      const promo = createPromoRecord({
        id: promoId,
        name: 'Capped Tiered Offer',
        benefit_type: 'quantity_tier',
        max_discount_minor: '150000', // Capped at 1,500 BDT
      });
      const tiers: PromotionTierRecord[] = [
        {
          id: randomUUID(),
          promotion_id: promoId,
          min_quantity: 5,
          benefit_type: 'percentage',
          amount_minor: null,
          percentage: '50.00', // 50%
          created_at: new Date(),
        },
      ];
      pricingService.seedMemoryPromotion(promo, [], tiers);

      // Cart with 10 items @ 1,000 BDT = 10,000 BDT subtotal.
      // 50% would be 5,000 BDT, but capped at 1,500 BDT.
      const lines: PricingLineItem[] = [
        {
          id: randomUUID(),
          variantId: randomUUID(),
          productId: randomUUID(),
          categoryId: randomUUID(),
          unitPriceMinor: '100000',
          quantity: 10,
        },
      ];
      const res = await pricingService.calculateAutomaticDiscounts(lines);
      expect(res.subtotalMinor).toBe('1000000');
      expect(res.discountMinor).toBe('150000'); // Capped to 1,500 BDT
      expect(res.netTotalMinor).toBe('850000');
    });
  });

  // =========================================================================
  // 2. Stacking Groups & Remaining-Base Sequencing
  // =========================================================================
  describe('2. Stacking Groups & Stackable Remaining-Base Sequence', () => {
    it('selects best customer saving offer within competing non-stackable group', async () => {
      // Offer 1: 100 BDT off
      const p1 = createPromoRecord({
        name: 'Offer 100 Off',
        benefit_type: 'fixed',
        amount_minor: '10000',
        stackable: false,
        priority: 10,
      });
      // Offer 2: 250 BDT off (Better customer saving)
      const p2 = createPromoRecord({
        name: 'Offer 250 Off',
        benefit_type: 'fixed',
        amount_minor: '25000',
        stackable: false,
        priority: 5, // Lower priority, but higher saving!
      });
      pricingService.seedMemoryPromotion(p1);
      pricingService.seedMemoryPromotion(p2);

      const lines: PricingLineItem[] = [
        {
          id: randomUUID(),
          variantId: randomUUID(),
          productId: randomUUID(),
          categoryId: randomUUID(),
          unitPriceMinor: '100000',
          quantity: 1,
        },
      ];
      const res = await pricingService.calculateAutomaticDiscounts(lines);
      expect(res.discountMinor).toBe('25000');
      expect(res.appliedPromotions).toHaveLength(1);
      expect(res.appliedPromotions[0].promotionId).toBe(p2.id);
    });

    it('breaks ties between equal saving non-stackable offers by priority then UUID', async () => {
      const pLow = createPromoRecord({
        name: 'Tied Low Priority',
        benefit_type: 'fixed',
        amount_minor: '15000',
        stackable: false,
        priority: 10,
      });
      const pHigh = createPromoRecord({
        name: 'Tied High Priority',
        benefit_type: 'fixed',
        amount_minor: '15000',
        stackable: false,
        priority: 50,
      });
      pricingService.seedMemoryPromotion(pLow);
      pricingService.seedMemoryPromotion(pHigh);

      const lines: PricingLineItem[] = [
        {
          id: randomUUID(),
          variantId: randomUUID(),
          productId: randomUUID(),
          categoryId: randomUUID(),
          unitPriceMinor: '100000',
          quantity: 1,
        },
      ];
      const res = await pricingService.calculateAutomaticDiscounts(lines);
      expect(res.discountMinor).toBe('15000');
      expect(res.appliedPromotions[0].promotionId).toBe(pHigh.id);
    });

    it('allows 1 winner per distinct stackingGroup to apply sequentially on remaining base', async () => {
      // Group "ORDER_LEVEL": Offer A (100 BDT) vs Offer B (200 BDT) -> Offer B wins (200 BDT)
      const pOrderA = createPromoRecord({
        name: 'Order Level A',
        stacking_group: 'ORDER_LEVEL',
        benefit_type: 'fixed',
        amount_minor: '10000',
        stackable: false,
        priority: 20,
      });
      const pOrderB = createPromoRecord({
        name: 'Order Level B',
        stacking_group: 'ORDER_LEVEL',
        benefit_type: 'fixed',
        amount_minor: '20000',
        stackable: false,
        priority: 10,
      });

      // Group "CATEGORY_LEVEL": Offer C (50 BDT)
      const pCat = createPromoRecord({
        name: 'Category Level C',
        stacking_group: 'CATEGORY_LEVEL',
        benefit_type: 'fixed',
        amount_minor: '5000',
        stackable: false,
        priority: 15,
      });

      pricingService.seedMemoryPromotion(pOrderA);
      pricingService.seedMemoryPromotion(pOrderB);
      pricingService.seedMemoryPromotion(pCat);

      const lines: PricingLineItem[] = [
        {
          id: randomUUID(),
          variantId: randomUUID(),
          productId: randomUUID(),
          categoryId: randomUUID(),
          unitPriceMinor: '100000', // 1,000 BDT
          quantity: 1,
        },
      ];
      const res = await pricingService.calculateAutomaticDiscounts(lines);
      // Both groups' winners apply: 200 BDT (Order B) + 50 BDT (Category C) = 250 BDT
      expect(res.discountMinor).toBe('25000');
      expect(res.appliedPromotions).toHaveLength(2);
      const appliedIds = res.appliedPromotions.map((p) => p.promotionId);
      expect(appliedIds).toContain(pOrderB.id);
      expect(appliedIds).toContain(pCat.id);
    });

    it('applies stackable offers sequentially against the remaining line base', async () => {
      // Base: 2,000 BDT
      // 1. Non-stackable winner: 500 BDT off -> Remaining base = 1,500 BDT
      const pNonStack = createPromoRecord({
        name: '500 Flat Off',
        benefit_type: 'fixed',
        amount_minor: '50000', // 500 BDT
        stackable: false,
        priority: 100,
      });

      // 2. Stackable Offer A (priority 50): 10% off remaining base (10% of 1,500 = 150 BDT)
      //    Remaining base becomes 1,350 BDT
      const pStack10Pct = createPromoRecord({
        name: '10 Percent Off Stackable',
        benefit_type: 'percentage',
        percentage: '10.00',
        stackable: true,
        priority: 50,
      });

      // 3. Stackable Offer B (priority 20): 200 BDT off remaining base
      //    Remaining base becomes 1,150 BDT
      const pStack200Flat = createPromoRecord({
        name: '200 Flat Off Stackable',
        benefit_type: 'fixed',
        amount_minor: '20000',
        stackable: true,
        priority: 20,
      });

      pricingService.seedMemoryPromotion(pNonStack);
      pricingService.seedMemoryPromotion(pStack10Pct);
      pricingService.seedMemoryPromotion(pStack200Flat);

      const lineId1 = randomUUID();
      const lineId2 = randomUUID();
      const lines: PricingLineItem[] = [
        {
          id: lineId1,
          variantId: randomUUID(),
          productId: randomUUID(),
          categoryId: randomUUID(),
          unitPriceMinor: '100000', // 1,000 BDT
          quantity: 1,
        },
        {
          id: lineId2,
          variantId: randomUUID(),
          productId: randomUUID(),
          categoryId: randomUUID(),
          unitPriceMinor: '100000', // 1,000 BDT
          quantity: 1,
        },
      ];

      const res = await pricingService.calculateAutomaticDiscounts(lines);
      // Subtotal = 2,000 BDT (200000)
      // Offer 1 (500 BDT) -> Remaining = 1,500 BDT
      // Offer 2 (10% of 1,500 = 150 BDT) -> Remaining = 1,350 BDT
      // Offer 3 (200 BDT) -> Remaining = 1,150 BDT
      // Total discount = 500 + 150 + 200 = 850 BDT (85000)
      expect(res.subtotalMinor).toBe('200000');
      expect(res.discountMinor).toBe('85000');
      expect(res.netTotalMinor).toBe('115000');

      expect(res.appliedPromotions).toHaveLength(3);
      expect(res.appliedPromotions[0].discountMinor).toBe('50000');
      expect(res.appliedPromotions[1].discountMinor).toBe('15000');
      expect(res.appliedPromotions[2].discountMinor).toBe('20000');

      // Check line allocations reconcile
      const lineAllocSum = res.lineAllocations.reduce(
        (sum, l) => sum + BigInt(l.discountMinor),
        0n,
      );
      expect(lineAllocSum).toBe(85000n);
    });

    it('clamps discounts strictly to line subtotal preventing negative line total', async () => {
      // 100 BDT cart with an excessive 300 BDT discount
      const pExcessive = createPromoRecord({
        name: 'Excessive Discount',
        benefit_type: 'fixed',
        amount_minor: '30000', // 300 BDT
        stackable: false,
      });
      pricingService.seedMemoryPromotion(pExcessive);

      const lines: PricingLineItem[] = [
        {
          id: randomUUID(),
          variantId: randomUUID(),
          productId: randomUUID(),
          categoryId: randomUUID(),
          unitPriceMinor: '10000', // 100 BDT
          quantity: 1,
        },
      ];
      const res = await pricingService.calculateAutomaticDiscounts(lines);
      expect(res.subtotalMinor).toBe('10000');
      expect(res.discountMinor).toBe('10000'); // Clamped to 100 BDT
      expect(res.netTotalMinor).toBe('0');
      expect(res.lineAllocations[0].lineTotalMinor).toBe('0');
    });
  });

  // =========================================================================
  // 3. Free Delivery Policies & Weight Handling
  // =========================================================================
  describe('3. Free Delivery Policies & Weight Calculation', () => {
    const testZone = {
      id: '11111111-1111-4000-8000-111111111111',
      code: 'DHAKA',
      name: 'Dhaka City',
    };
    const testRate = {
      id: '22222222-2222-4000-8000-222222222222',
      zoneId: testZone.id,
      methodCode: 'STANDARD',
      baseMinor: '6000', // 60 BDT
      perKgMinor: '2000', // 20 BDT/kg
      codFeeMinor: '1000', // 10 BDT
      freeThresholdMinor: '500000', // 5,000 BDT
      active: true,
    };

    beforeEach(() => {
      pricingService.seedMemoryZone(testZone);
      pricingService.seedMemoryRate(testRate);
    });

    it('calculates standard delivery with billable kg ceiling and COD fee', () => {
      // 1.5 kg total weight -> ceil(1500/1000) = 2 kg
      // Charge: base 60 + (2 * 20) + cod 10 = 110 BDT (11000 minor)
      const lines = [
        {
          id: randomUUID(),
          productId: randomUUID(),
          categoryId: randomUUID(),
          quantity: 1,
          weightGrams: 1500,
          lineSubtotal: 100000n,
        },
      ];
      const res = pricingService.calculateDeliveryCharge(
        lines,
        testRate,
        100000n, // Net merchandise: 1,000 BDT (below 5,000 threshold)
        [],
      );
      expect(res.deliveryChargeMinor).toBe('11000');
      expect(res.deliveryDetails.baseMinor).toBe('6000');
      expect(res.deliveryDetails.weightChargeMinor).toBe('4000');
      expect(res.deliveryDetails.codFeeMinor).toBe('1000');
      expect(res.deliveryDetails.billableKg).toBe(2);
      expect(res.deliveryDetails.waivedByPolicy).toBe('none');
    });

    it('waives base, weight, and COD fee when rate freeThresholdMinor is satisfied', () => {
      // Net merchandise subtotal = 5,000 BDT (500000) >= threshold 5,000 BDT
      const lines = [
        {
          id: randomUUID(),
          productId: randomUUID(),
          categoryId: randomUUID(),
          quantity: 1,
          weightGrams: 2000,
          lineSubtotal: 500000n,
        },
      ];
      const res = pricingService.calculateDeliveryCharge(
        lines,
        testRate,
        500000n,
        [],
      );
      expect(res.deliveryChargeMinor).toBe('0');
      expect(res.deliveryDetails.baseMinor).toBe('0');
      expect(res.deliveryDetails.weightChargeMinor).toBe('0');
      expect(res.deliveryDetails.codFeeMinor).toBe('0');
      expect(res.deliveryDetails.waivedByPolicy).toBe('threshold');
    });

    it('waives base, weight, and COD fee under whole_order promotion delivery policy', () => {
      const promoWhole = createPromoRecord({
        delivery_policy: 'whole_order',
      });
      const lines = [
        {
          id: randomUUID(),
          productId: randomUUID(),
          categoryId: randomUUID(),
          quantity: 1,
          weightGrams: 1500,
          lineSubtotal: 100000n,
        },
      ];
      const res = pricingService.calculateDeliveryCharge(
        lines,
        testRate,
        100000n,
        [{ promotion: promoWhole, targets: [] }],
      );
      expect(res.deliveryChargeMinor).toBe('0');
      expect(res.deliveryDetails.baseMinor).toBe('0');
      expect(res.deliveryDetails.weightChargeMinor).toBe('0');
      expect(res.deliveryDetails.codFeeMinor).toBe('0');
      expect(res.deliveryDetails.waivedByPolicy).toBe('whole_order');
    });

    it('waives base and weight but retains COD fee when all cart items are eligible under eligible_items policy', () => {
      const eligibleProdId = randomUUID();
      const promoEligible = createPromoRecord({
        target_scope: 'selected',
        delivery_policy: 'eligible_items',
      });
      const target: PromotionTargetRecord = {
        id: randomUUID(),
        promotion_id: promoEligible.id,
        product_id: eligibleProdId,
        category_id: null,
        collection_id: null,
        created_at: new Date(),
      };

      const lines = [
        {
          id: randomUUID(),
          productId: eligibleProdId,
          categoryId: randomUUID(),
          quantity: 2,
          weightGrams: 1000,
          lineSubtotal: 100000n,
        },
      ];
      const res = pricingService.calculateDeliveryCharge(
        lines,
        testRate,
        100000n,
        [{ promotion: promoEligible, targets: [target] }],
      );
      // Base and weight waived, COD fee remains 10 BDT (1000 minor)
      expect(res.deliveryChargeMinor).toBe('1000');
      expect(res.deliveryDetails.baseMinor).toBe('0');
      expect(res.deliveryDetails.weightChargeMinor).toBe('0');
      expect(res.deliveryDetails.codFeeMinor).toBe('1000');
      expect(res.deliveryDetails.waivedByPolicy).toBe('eligible_items');
    });

    it('charges base + non-eligible weight + COD fee in mixed cart under eligible_items policy', () => {
      const eligibleProdId = randomUUID();
      const nonEligibleProdId = randomUUID();

      const promoEligible = createPromoRecord({
        target_scope: 'selected',
        delivery_policy: 'eligible_items',
      });
      const target: PromotionTargetRecord = {
        id: randomUUID(),
        promotion_id: promoEligible.id,
        product_id: eligibleProdId,
        category_id: null,
        collection_id: null,
        created_at: new Date(),
      };

      // Mixed cart:
      // Line 1: Eligible item (1,500g) -> weight is waived!
      // Line 2: Non-eligible item (1,200g) -> weight is charged: ceil(1200/1000) = 2 kg * 20 BDT = 40 BDT
      // Base = 60 BDT, COD = 10 BDT
      // Total = 60 + 40 + 10 = 110 BDT
      const lines = [
        {
          id: randomUUID(),
          productId: eligibleProdId,
          categoryId: randomUUID(),
          quantity: 1,
          weightGrams: 1500,
          lineSubtotal: 100000n,
        },
        {
          id: randomUUID(),
          productId: nonEligibleProdId,
          categoryId: randomUUID(),
          quantity: 1,
          weightGrams: 1200,
          lineSubtotal: 100000n,
        },
      ];

      const res = pricingService.calculateDeliveryCharge(
        lines,
        testRate,
        200000n,
        [{ promotion: promoEligible, targets: [target] }],
      );
      expect(res.deliveryChargeMinor).toBe('11000');
      expect(res.deliveryDetails.baseMinor).toBe('6000');
      expect(res.deliveryDetails.weightChargeMinor).toBe('4000'); // Charged only 2 kg for non-eligible item
      expect(res.deliveryDetails.codFeeMinor).toBe('1000');
      expect(res.deliveryDetails.billableKg).toBe(2);
      expect(res.deliveryDetails.waivedByPolicy).toBe('eligible_items');
    });

    it('throws 422 WEIGHT_REQUIRED when perKgMinor > 0 and variant weight is missing', () => {
      const lines = [
        {
          id: randomUUID(),
          productId: randomUUID(),
          categoryId: randomUUID(),
          quantity: 1,
          weightGrams: null, // Missing weight
          lineSubtotal: 100000n,
        },
      ];
      expect(() =>
        pricingService.calculateDeliveryCharge(lines, testRate, 100000n, []),
      ).toThrowError(/Variant weight is required/);
    });

    it('allows explicit 0g weight without throwing validation error', () => {
      const lines = [
        {
          id: randomUUID(),
          productId: randomUUID(),
          categoryId: randomUUID(),
          quantity: 1,
          weightGrams: 0, // Explicit 0g
          lineSubtotal: 100000n,
        },
      ];
      const res = pricingService.calculateDeliveryCharge(
        lines,
        testRate,
        100000n,
        [],
      );
      // Weight charge = 0 BDT, base = 60 BDT, cod = 10 BDT -> Total = 70 BDT
      expect(res.deliveryChargeMinor).toBe('7000');
      expect(res.deliveryDetails.weightChargeMinor).toBe('0');
    });
  });

  // =========================================================================
  // 4. Admin Promotion Preview Endpoint (POST /admin/promotions/preview)
  // =========================================================================
  describe('4. Admin Promotion Preview Route (POST /admin/promotions/preview)', () => {
    const testZoneId = '11111111-1111-4000-8000-111111111111';
    const testRateId = '22222222-2222-4000-8000-222222222222';
    const variantId1 = '33333333-3333-4000-8000-333333333331';
    const variantId2 = '33333333-3333-4000-8000-333333333332';
    const productId1 = '44444444-4444-4000-8000-444444444441';
    const productId2 = '44444444-4444-4000-8000-444444444442';
    const catId1 = '55555555-5555-4000-8000-555555555551';

    beforeEach(() => {
      pricingService.seedMemoryZone({
        id: testZoneId,
        code: 'DHAKA',
        name: 'Dhaka Division',
      });
      pricingService.seedMemoryRate({
        id: testRateId,
        zoneId: testZoneId,
        methodCode: 'STANDARD',
        baseMinor: '6000', // 60 BDT
        perKgMinor: '2000', // 20 BDT/kg
        codFeeMinor: '1000', // 10 BDT
        freeThresholdMinor: '400000', // 4,000 BDT
        active: true,
      });

      pricingService.seedMemoryVariant(variantId1, {
        priceMinor: '100000', // 1,000 BDT
        weightGrams: 500,
        productId: productId1,
        categoryId: catId1,
      });
      pricingService.seedMemoryVariant(variantId2, {
        priceMinor: '150000', // 1,500 BDT
        weightGrams: 1000,
        productId: productId2,
        categoryId: catId1,
      });
    });

    it('requires promotions.view permission to access preview', async () => {
      const csrf = await getStaffCsrfToken();
      const res = await app.inject({
        method: 'POST',
        url: '/api/v1/admin/promotions/preview',
        headers: {
          'x-staff-id': staffUnauthorized.staffId,
          'x-csrf-token': csrf,
          origin: 'http://localhost:3000',
        },
        payload: {
          items: [{ variantId: variantId1, quantity: 1 }],
          deliveryZoneId: testZoneId,
        },
      });
      expect(res.statusCode).toBe(403);
      expect(JSON.parse(res.body).error.code).toBe('PERMISSION_DENIED');
    });

    it('rejects preview with unknown fields with 422 VALIDATION_FAILED', async () => {
      const csrf = await getStaffCsrfToken();
      const res = await app.inject({
        method: 'POST',
        url: '/api/v1/admin/promotions/preview',
        headers: {
          'x-staff-id': staffPromotionsAdmin.staffId,
          'x-csrf-token': csrf,
          origin: 'http://localhost:3000',
        },
        payload: {
          items: [{ variantId: variantId1, quantity: 1 }],
          deliveryZoneId: testZoneId,
          unknownAttribute: 'illegal',
        },
      });
      expect(res.statusCode).toBe(422);
      expect(JSON.parse(res.body).error.code).toBe('VALIDATION_FAILED');
    });

    it('returns complete PricingPreview quote breakdown matching domain pricing engine', async () => {
      // Seed an active automatic 10% discount promotion
      const promo = createPromoRecord({
        name: 'Sitewide 10% Off',
        benefit_type: 'percentage',
        percentage: '10.00',
      });
      pricingService.seedMemoryPromotion(promo);

      const csrf = await getStaffCsrfToken();
      // Cart:
      // Item 1: 1 unit @ 1,000 BDT = 1,000 BDT (500g)
      // Item 2: 2 units @ 1,500 BDT = 3,000 BDT (2,000g)
      // Subtotal = 4,000 BDT (400000)
      // 10% discount = 400 BDT (40000)
      // Net merchandise = 3,600 BDT (360000)
      // Weight = 2,500g -> 3 kg billable -> weight fee = 3 * 20 = 60 BDT
      // Base = 60 BDT, COD = 10 BDT -> Total delivery = 130 BDT (13000)
      // Net payable = 3,600 + 130 = 3,730 BDT (373000)
      const res = await app.inject({
        method: 'POST',
        url: '/api/v1/admin/promotions/preview',
        headers: {
          'x-staff-id': staffPromotionsAdmin.staffId,
          'x-csrf-token': csrf,
          origin: 'http://localhost:3000',
        },
        payload: {
          items: [
            { variantId: variantId1, quantity: 1 },
            { variantId: variantId2, quantity: 2 },
          ],
          deliveryZoneId: testZoneId,
          deliveryRateId: testRateId,
        },
      });

      expect(res.statusCode).toBe(200);
      const preview = JSON.parse(res.body);
      expect(preview.previewOnly).toBe(true);
      expect(preview.subtotalMinor).toBe('400000');
      expect(preview.discountMinor).toBe('40000');
      expect(preview.merchandiseTotalMinor).toBe('360000');
      expect(preview.deliveryChargeMinor).toBe('13000');
      expect(preview.taxMinor).toBe('0');
      expect(preview.netPayableMinor).toBe('373000');

      expect(preview.deliveryDetails).toEqual({
        zoneId: testZoneId,
        rateId: testRateId,
        methodCode: 'STANDARD',
        baseMinor: '6000',
        weightChargeMinor: '6000',
        codFeeMinor: '1000',
        billableKg: 3,
        waivedByPolicy: 'none',
      });

      expect(preview.appliedPromotions).toHaveLength(1);
      expect(preview.appliedPromotions[0].name).toBe('Sitewide 10% Off');

      expect(preview.lineAllocations).toHaveLength(2);
      expect(preview.ruleWarnings).toEqual([]);
    });

    it('test-drives proposedPromotion in preview with zero persistence side effects', async () => {
      const csrf = await getStaffCsrfToken();
      const proposedPromo: PromotionInput = {
        name: 'Flash 500 BDT Off Proposed',
        triggerType: 'automatic',
        benefitType: 'fixed',
        amountMinor: '50000', // 500 BDT
        minSubtotalMinor: '100000', // Min 1,000 BDT
        startsAt: '2026-10-01T00:00:00Z',
      };

      const res = await app.inject({
        method: 'POST',
        url: '/api/v1/admin/promotions/preview',
        headers: {
          'x-staff-id': staffPromotionsAdmin.staffId,
          'x-csrf-token': csrf,
          origin: 'http://localhost:3000',
        },
        payload: {
          items: [{ variantId: variantId1, quantity: 2 }], // 2,000 BDT subtotal
          deliveryZoneId: testZoneId,
          proposedPromotion: proposedPromo,
        },
      });

      expect(res.statusCode).toBe(200);
      const preview = JSON.parse(res.body);
      expect(preview.previewOnly).toBe(true);
      expect(preview.subtotalMinor).toBe('200000');
      expect(preview.discountMinor).toBe('50000'); // Proposed 500 BDT applied
      expect(preview.merchandiseTotalMinor).toBe('150000');
      expect(preview.appliedPromotions[0].name).toBe(
        'Flash 500 BDT Off Proposed',
      );

      // Verify ZERO side effects: proposed promo was NOT saved
      const listRes = await app.inject({
        method: 'GET',
        url: '/api/v1/admin/promotions',
        headers: { 'x-staff-id': staffPromotionsAdmin.staffId },
      });
      const listBody = JSON.parse(listRes.body);
      const found = listBody.data.some(
        (p: { name: string }) => p.name === 'Flash 500 BDT Off Proposed',
      );
      expect(found).toBe(false);
    });

    it('emits rule warnings when proposed promotion thresholds or criteria are unmet', async () => {
      const csrf = await getStaffCsrfToken();
      const futureDate = new Date(Date.now() + 7 * 86400000).toISOString();
      const proposedUnmetPromo: PromotionInput = {
        name: 'Future Mega Discount',
        triggerType: 'automatic',
        benefitType: 'fixed',
        amountMinor: '20000',
        minSubtotalMinor: '500000', // 5,000 BDT threshold (cart only has 1,000 BDT)
        startsAt: futureDate, // Scheduled in future
      };

      const res = await app.inject({
        method: 'POST',
        url: '/api/v1/admin/promotions/preview',
        headers: {
          'x-staff-id': staffPromotionsAdmin.staffId,
          'x-csrf-token': csrf,
          origin: 'http://localhost:3000',
        },
        payload: {
          items: [{ variantId: variantId1, quantity: 1 }], // 1,000 BDT subtotal
          deliveryZoneId: testZoneId,
          proposedPromotion: proposedUnmetPromo,
        },
      });

      expect(res.statusCode).toBe(200);
      const preview = JSON.parse(res.body);
      expect(preview.discountMinor).toBe('0');
      expect(preview.appliedPromotions).toHaveLength(0);

      // Verify warnings are emitted
      expect(preview.ruleWarnings).toContain(
        'Proposed promotion schedule has not started yet',
      );
      expect(preview.ruleWarnings).toContain(
        'Proposed promotion minimum subtotal threshold not reached',
      );
    });
  });
});
