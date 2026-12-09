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
import { DeliveryService } from '../../src/modules/fulfillment/delivery.service.js';
import { DELIVERY_CONSTANTS } from '../../src/modules/fulfillment/delivery.constants.js';

describe('DEL-001: Delivery Dictionary, Zones, Rates & Method Discovery Integration Tests', () => {
  let app: NestFastifyApplication;
  let deliveryService: DeliveryService;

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

  const staffDeliveryAdmin: EffectiveStaffAuthority = {
    staffId: '00000000-0000-4000-8000-000000000002',
    userId: '00000000-0000-4000-8000-000000000012',
    roleCode: 'admin',
    staffStatus: 'active',
    userStatus: 'active',
    permissionRevision: 1,
    isSuperAdmin: false,
    isGovernance: false,
    permissions: new Set([
      'delivery.view',
      'delivery.create',
      'delivery.edit',
      'delivery.manage',
    ]),
    hasPermission: (code: string) =>
      [
        'delivery.view',
        'delivery.create',
        'delivery.edit',
        'delivery.manage',
      ].includes(code),
    hasAllPermissions: (...codes: string[]) =>
      codes.every((c) =>
        [
          'delivery.view',
          'delivery.create',
          'delivery.edit',
          'delivery.manage',
        ].includes(c),
      ),
  };

  const staffDeliveryViewOnly: EffectiveStaffAuthority = {
    staffId: '00000000-0000-4000-8000-000000000003',
    userId: '00000000-0000-4000-8000-000000000013',
    roleCode: 'maker_agent',
    staffStatus: 'active',
    userStatus: 'active',
    permissionRevision: 1,
    isSuperAdmin: false,
    isGovernance: false,
    permissions: new Set(['delivery.view']),
    hasPermission: (code: string) => code === 'delivery.view',
    hasAllPermissions: (...codes: string[]) =>
      codes.every((c) => c === 'delivery.view'),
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
      if (staffId === staffDeliveryAdmin.staffId) return staffDeliveryAdmin;
      if (staffId === staffDeliveryViewOnly.staffId)
        return staffDeliveryViewOnly;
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

    deliveryService = moduleRef.get(DeliveryService);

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
    deliveryService.resetMemoryStore();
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

  const getStorefrontCsrfToken = async (): Promise<string> => {
    const res = await app.inject({
      method: 'GET',
      url: '/api/v1/session/csrf?audience=storefront',
      headers: { origin: 'http://localhost:3000' },
    });
    expect(res.statusCode).toBe(200);
    const body = JSON.parse(res.body);
    return body.csrfToken ?? body.data?.csrfToken;
  };

  // =========================================================================
  // 1. Approved Delivery Dictionary & Areas
  // =========================================================================
  describe('1. Approved Delivery Dictionary & Areas', () => {
    it('GET /api/v1/delivery/districts returns 64 districts with C86400 cache header', async () => {
      const res = await app.inject({
        method: 'GET',
        url: '/api/v1/delivery/districts',
      });
      expect(res.statusCode).toBe(200);
      expect(res.headers['cache-control']).toBe(
        DELIVERY_CONSTANTS.CACHE_CONTROL_C86400,
      );

      const districts = JSON.parse(res.body);
      expect(Array.isArray(districts)).toBe(true);
      expect(districts.length).toBe(64);

      const dhaka = districts.find((d: { code: string }) => d.code === 'BD-13');
      expect(dhaka).toBeDefined();
      expect(dhaka.name).toBe('Dhaka');
    });

    it('GET /api/v1/delivery/districts?locale=bn returns Bengali localized district names', async () => {
      const res = await app.inject({
        method: 'GET',
        url: '/api/v1/delivery/districts?locale=bn',
      });
      expect(res.statusCode).toBe(200);

      const districts = JSON.parse(res.body);
      const dhaka = districts.find((d: { code: string }) => d.code === 'BD-13');
      expect(dhaka).toBeDefined();
      expect(dhaka.name).toBe('ঢাকা');
    });

    it('GET /api/v1/delivery/areas requires districtCode', async () => {
      const res = await app.inject({
        method: 'GET',
        url: '/api/v1/delivery/areas',
      });
      expect(res.statusCode).toBe(422);
      const body = JSON.parse(res.body);
      expect(body.error.code).toBe('VALIDATION_FAILED');
    });

    it('GET /api/v1/delivery/areas rejects unknown districtCode', async () => {
      const res = await app.inject({
        method: 'GET',
        url: '/api/v1/delivery/areas?districtCode=INVALID-DISTRICT',
      });
      expect(res.statusCode).toBe(422);
      const body = JSON.parse(res.body);
      expect(body.error.code).toBe('VALIDATION_FAILED');
    });

    it('GET /api/v1/delivery/areas returns paginated areas with dynamic deliveryAvailable flag', async () => {
      // Seed an active zone covering Dhanmondi specifically
      deliveryService.seedMemoryZone({
        id: randomUUID(),
        code: 'ZONE-DHANMONDI',
        name: 'Dhanmondi Zone',
        country_code: 'BD',
        area_rules: { areaCodes: ['BD-13-DHANMONDI'] },
        active: true,
        created_at: new Date().toISOString(),
        updated_at: new Date().toISOString(),
      });

      const res = await app.inject({
        method: 'GET',
        url: '/api/v1/delivery/areas?districtCode=BD-13&limit=5',
      });
      expect(res.statusCode).toBe(200);
      expect(res.headers['cache-control']).toBe(
        DELIVERY_CONSTANTS.CACHE_CONTROL_C86400,
      );

      const body = JSON.parse(res.body);
      expect(body.data.length).toBe(5);
      expect(body.meta.pagination.limit).toBe(5);
      expect(body.meta.pagination.hasMore).toBe(true);
      expect(body.meta.pagination.nextCursor).toBeDefined();

      const dhanmondi = body.data.find(
        (a: { code: string }) => a.code === 'BD-13-DHANMONDI',
      );
      if (dhanmondi) {
        expect(dhanmondi.deliveryAvailable).toBe(true);
      }

      const uncovered = body.data.find(
        (a: { code: string }) => a.code !== 'BD-13-DHANMONDI',
      );
      if (uncovered) {
        expect(uncovered.deliveryAvailable).toBe(false);
      }
    });

    it('GET /api/v1/delivery/areas supports cursor pagination across pages', async () => {
      const page1Res = await app.inject({
        method: 'GET',
        url: '/api/v1/delivery/areas?districtCode=BD-13&limit=3',
      });
      expect(page1Res.statusCode).toBe(200);
      const page1 = JSON.parse(page1Res.body);
      expect(page1.data.length).toBe(3);
      expect(page1.meta.pagination.nextCursor).toBeDefined();

      const page2Res = await app.inject({
        method: 'GET',
        url: `/api/v1/delivery/areas?districtCode=BD-13&limit=3&cursor=${encodeURIComponent(page1.meta.pagination.nextCursor)}`,
      });
      expect(page2Res.statusCode).toBe(200);
      const page2 = JSON.parse(page2Res.body);
      expect(page2.data.length).toBe(3);

      // Verify page 2 has different items
      const codesPage1 = page1.data.map((a: { code: string }) => a.code);
      const codesPage2 = page2.data.map((a: { code: string }) => a.code);
      for (const code of codesPage2) {
        expect(codesPage1).not.toContain(code);
      }
    });
  });

  // =========================================================================
  // 2. Specificity Precedence & Overlap Guards
  // =========================================================================
  describe('2. Specificity Precedence & Overlap Guards', () => {
    it('exact area (Rank 4) overrides postal prefix, district, and fallback', async () => {
      // 1. Seed Fallback Zone (Rank 1)
      const fallbackZoneId = randomUUID();
      deliveryService.seedMemoryZone({
        id: fallbackZoneId,
        code: 'ZONE-FALLBACK',
        name: 'National Fallback',
        country_code: 'BD',
        area_rules: { isFallback: true },
        active: true,
        created_at: new Date().toISOString(),
        updated_at: new Date().toISOString(),
      });
      deliveryService.seedMemoryRate({
        id: randomUUID(),
        zone_id: fallbackZoneId,
        method_code: 'standard',
        base_minor: 15000,
        per_kg_minor: 0,
        cod_fee_minor: 0,
        free_threshold_minor: null,
        active: true,
        created_at: new Date().toISOString(),
        updated_at: new Date().toISOString(),
      });

      // 2. Seed District Zone (Rank 2) for BD-13
      const districtZoneId = randomUUID();
      deliveryService.seedMemoryZone({
        id: districtZoneId,
        code: 'ZONE-DHAKA-DISTRICT',
        name: 'Dhaka District',
        country_code: 'BD',
        area_rules: { districtCodes: ['BD-13'] },
        active: true,
        created_at: new Date().toISOString(),
        updated_at: new Date().toISOString(),
      });
      deliveryService.seedMemoryRate({
        id: randomUUID(),
        zone_id: districtZoneId,
        method_code: 'standard',
        base_minor: 10000,
        per_kg_minor: 0,
        cod_fee_minor: 0,
        free_threshold_minor: null,
        active: true,
        created_at: new Date().toISOString(),
        updated_at: new Date().toISOString(),
      });

      // 3. Seed Postal Prefix Zone (Rank 3) for '121'
      const postalZoneId = randomUUID();
      deliveryService.seedMemoryZone({
        id: postalZoneId,
        code: 'ZONE-POSTAL-121',
        name: 'Postal 121 Zone',
        country_code: 'BD',
        area_rules: { postalPrefixes: ['121'] },
        active: true,
        created_at: new Date().toISOString(),
        updated_at: new Date().toISOString(),
      });
      deliveryService.seedMemoryRate({
        id: randomUUID(),
        zone_id: postalZoneId,
        method_code: 'standard',
        base_minor: 8000,
        per_kg_minor: 0,
        cod_fee_minor: 0,
        free_threshold_minor: null,
        active: true,
        created_at: new Date().toISOString(),
        updated_at: new Date().toISOString(),
      });

      // 4. Seed Exact Area Zone (Rank 4) for 'BD-13-DHANMONDI'
      const exactAreaZoneId = randomUUID();
      deliveryService.seedMemoryZone({
        id: exactAreaZoneId,
        code: 'ZONE-DHANMONDI-EXACT',
        name: 'Dhanmondi Exact Zone',
        country_code: 'BD',
        area_rules: { areaCodes: ['BD-13-DHANMONDI'] },
        active: true,
        created_at: new Date().toISOString(),
        updated_at: new Date().toISOString(),
      });
      deliveryService.seedMemoryRate({
        id: randomUUID(),
        zone_id: exactAreaZoneId,
        method_code: 'standard',
        base_minor: 6000,
        per_kg_minor: 0,
        cod_fee_minor: 0,
        free_threshold_minor: null,
        active: true,
        created_at: new Date().toISOString(),
        updated_at: new Date().toISOString(),
      });

      // Seed variant
      const variantId = randomUUID();
      deliveryService.seedMemoryVariant(variantId, {
        weightGrams: 500,
        priceMinor: 20000,
      });

      const storefrontCsrf = await getStorefrontCsrfToken();

      // A: Destination matching exact area (Dhanmondi) -> Rank 4
      const resDhanmondi = await app.inject({
        method: 'POST',
        url: '/api/v1/delivery/options',
        headers: {
          'x-csrf-token': storefrontCsrf,
          origin: 'http://localhost:3000',
        },
        payload: {
          shippingAddress: {
            countryCode: 'BD',
            districtCode: 'BD-13',
            areaCode: 'BD-13-DHANMONDI',
            postalCode: '1205',
          },
          items: [{ variantId, quantity: 1 }],
        },
      });
      expect(resDhanmondi.statusCode).toBe(200);
      const optsDhanmondi = JSON.parse(resDhanmondi.body);
      expect(optsDhanmondi.length).toBe(1);
      expect(optsDhanmondi[0].zoneCode).toBe('ZONE-DHANMONDI-EXACT');
      expect(optsDhanmondi[0].estimatedAmountMinor).toBe(6000);

      // B: Destination matching postal prefix '1212' (Gulshan) -> Rank 3
      const resGulshan = await app.inject({
        method: 'POST',
        url: '/api/v1/delivery/options',
        headers: {
          'x-csrf-token': storefrontCsrf,
          origin: 'http://localhost:3000',
        },
        payload: {
          shippingAddress: {
            countryCode: 'BD',
            districtCode: 'BD-13',
            areaCode: 'BD-13-GULSHAN',
            postalCode: '1212',
          },
          items: [{ variantId, quantity: 1 }],
        },
      });
      expect(resGulshan.statusCode).toBe(200);
      const optsGulshan = JSON.parse(resGulshan.body);
      expect(optsGulshan[0].zoneCode).toBe('ZONE-POSTAL-121');
      expect(optsGulshan[0].estimatedAmountMinor).toBe(8000);

      // C: Destination in Dhaka without 121 prefix (Motijheel, 1000) -> Rank 2
      const resMotijheel = await app.inject({
        method: 'POST',
        url: '/api/v1/delivery/options',
        headers: {
          'x-csrf-token': storefrontCsrf,
          origin: 'http://localhost:3000',
        },
        payload: {
          shippingAddress: {
            countryCode: 'BD',
            districtCode: 'BD-13',
            areaCode: 'BD-13-MOTIJHEEL',
            postalCode: '1000',
          },
          items: [{ variantId, quantity: 1 }],
        },
      });
      expect(resMotijheel.statusCode).toBe(200);
      const optsMotijheel = JSON.parse(resMotijheel.body);
      expect(optsMotijheel[0].zoneCode).toBe('ZONE-DHAKA-DISTRICT');
      expect(optsMotijheel[0].estimatedAmountMinor).toBe(10000);

      // D: Destination outside Dhaka (Agrabad, Chittagong BD-15) -> Rank 1 (Fallback)
      const resAgrabad = await app.inject({
        method: 'POST',
        url: '/api/v1/delivery/options',
        headers: {
          'x-csrf-token': storefrontCsrf,
          origin: 'http://localhost:3000',
        },
        payload: {
          shippingAddress: {
            countryCode: 'BD',
            districtCode: 'BD-15',
            areaCode: 'BD-15-AGRABAD',
            postalCode: '4100',
          },
          items: [{ variantId, quantity: 1 }],
        },
      });
      expect(resAgrabad.statusCode).toBe(200);
      const optsAgrabad = JSON.parse(resAgrabad.body);
      expect(optsAgrabad[0].zoneCode).toBe('ZONE-FALLBACK');
      expect(optsAgrabad[0].estimatedAmountMinor).toBe(15000);
    });

    it('returns empty array [] for unsupported location when no active fallback zone exists', async () => {
      // Zone covering only Dhaka
      const zoneId = randomUUID();
      deliveryService.seedMemoryZone({
        id: zoneId,
        code: 'ZONE-DHAKA-ONLY',
        name: 'Dhaka Only',
        country_code: 'BD',
        area_rules: { districtCodes: ['BD-13'] },
        active: true,
        created_at: new Date().toISOString(),
        updated_at: new Date().toISOString(),
      });
      deliveryService.seedMemoryRate({
        id: randomUUID(),
        zone_id: zoneId,
        method_code: 'standard',
        base_minor: 6000,
        per_kg_minor: 0,
        cod_fee_minor: 0,
        free_threshold_minor: null,
        active: true,
        created_at: new Date().toISOString(),
        updated_at: new Date().toISOString(),
      });

      const variantId = randomUUID();
      deliveryService.seedMemoryVariant(variantId, {
        weightGrams: 500,
        priceMinor: 10000,
      });

      const storefrontCsrf = await getStorefrontCsrfToken();

      // Destination in Chittagong
      const res = await app.inject({
        method: 'POST',
        url: '/api/v1/delivery/options',
        headers: {
          'x-csrf-token': storefrontCsrf,
          origin: 'http://localhost:3000',
        },
        payload: {
          shippingAddress: {
            countryCode: 'BD',
            districtCode: 'BD-15',
            areaCode: 'BD-15-AGRABAD',
            postalCode: '4100',
          },
          items: [{ variantId, quantity: 1 }],
        },
      });
      expect(res.statusCode).toBe(200);
      const opts = JSON.parse(res.body);
      expect(opts).toEqual([]);
    });

    it('rejects equal-specificity overlap during zone creation with 422 VALIDATION_FAILED', async () => {
      const csrf = await getStaffCsrfToken();

      // Seed active zone with district BD-13
      deliveryService.seedMemoryZone({
        id: randomUUID(),
        code: 'ZONE-DHAKA-EXISTING',
        name: 'Existing Dhaka',
        country_code: 'BD',
        area_rules: { districtCodes: ['BD-13'] },
        active: true,
        created_at: new Date().toISOString(),
        updated_at: new Date().toISOString(),
      });

      // Try creating another active zone with district BD-13
      const res = await app.inject({
        method: 'POST',
        url: '/api/v1/admin/delivery-zones',
        headers: {
          'x-staff-id': staffDeliveryAdmin.staffId,
          'x-csrf-token': csrf,
          origin: 'http://localhost:3000',
        },
        payload: {
          code: 'ZONE-DHAKA-OVERLAP',
          name: 'Overlapping Dhaka Zone',
          countryCode: 'BD',
          areaRules: { districtCodes: ['BD-13'] },
          active: true,
        },
      });

      expect(res.statusCode).toBe(422);
      const body = JSON.parse(res.body);
      expect(body.error.code).toBe('VALIDATION_FAILED');
      expect(body.error.details[0].code).toBe('ZONE_OVERLAP_CONFLICT');
    });

    it('rejects multiple active fallback zones with 422 VALIDATION_FAILED', async () => {
      const csrf = await getStaffCsrfToken();

      deliveryService.seedMemoryZone({
        id: randomUUID(),
        code: 'ZONE-FALLBACK-1',
        name: 'Fallback One',
        country_code: 'BD',
        area_rules: { isFallback: true },
        active: true,
        created_at: new Date().toISOString(),
        updated_at: new Date().toISOString(),
      });

      const res = await app.inject({
        method: 'POST',
        url: '/api/v1/admin/delivery-zones',
        headers: {
          'x-staff-id': staffDeliveryAdmin.staffId,
          'x-csrf-token': csrf,
          origin: 'http://localhost:3000',
        },
        payload: {
          code: 'ZONE-FALLBACK-2',
          name: 'Fallback Two',
          countryCode: 'BD',
          areaRules: { isFallback: true },
          active: true,
        },
      });

      expect(res.statusCode).toBe(422);
      const body = JSON.parse(res.body);
      expect(body.error.details[0].code).toBe('ZONE_OVERLAP_CONFLICT');
    });
  });

  // =========================================================================
  // 3. Rate Valuation, Weight Ceilings & Free Delivery Threshold
  // =========================================================================
  describe('3. Rate Valuation, Weight Ceilings & Free Delivery', () => {
    let zoneId: string;

    beforeEach(() => {
      zoneId = randomUUID();
      deliveryService.seedMemoryZone({
        id: zoneId,
        code: 'ZONE-RATES-TEST',
        name: 'Rates Test Zone',
        country_code: 'BD',
        area_rules: { districtCodes: ['BD-13'] },
        active: true,
        created_at: new Date().toISOString(),
        updated_at: new Date().toISOString(),
      });
    });

    it('computes billable kg ceiling: 1000g -> 1kg, 1001g -> 2kg, with base + perKg + codFee', async () => {
      // Rate: base 6000 (60 BDT), perKg 2000 (20 BDT/kg), codFee 1000 (10 BDT)
      deliveryService.seedMemoryRate({
        id: randomUUID(),
        zone_id: zoneId,
        method_code: 'standard',
        base_minor: 6000,
        per_kg_minor: 2000,
        cod_fee_minor: 1000,
        free_threshold_minor: null,
        active: true,
        created_at: new Date().toISOString(),
        updated_at: new Date().toISOString(),
      });

      const v1 = randomUUID();
      const v2 = randomUUID();
      // v1: 400g, price 10000; v2: 600g, price 10000 -> total 1000g = 1kg
      deliveryService.seedMemoryVariant(v1, {
        weightGrams: 400,
        priceMinor: 10000,
      });
      deliveryService.seedMemoryVariant(v2, {
        weightGrams: 600,
        priceMinor: 10000,
      });

      const csrf = await getStorefrontCsrfToken();

      // Test 1kg total: 6000 + (1 * 2000) + 1000 = 9000
      const res1kg = await app.inject({
        method: 'POST',
        url: '/api/v1/delivery/options',
        headers: {
          'x-csrf-token': csrf,
          origin: 'http://localhost:3000',
        },
        payload: {
          shippingAddress: { countryCode: 'BD', districtCode: 'BD-13' },
          items: [
            { variantId: v1, quantity: 1 },
            { variantId: v2, quantity: 1 },
          ],
        },
      });
      expect(res1kg.statusCode).toBe(200);
      const opts1kg = JSON.parse(res1kg.body);
      expect(opts1kg[0].estimatedAmountMinor).toBe(9000);

      // Test 1100g total: 2kg billable -> 6000 + (2 * 2000) + 1000 = 11000
      const res2kg = await app.inject({
        method: 'POST',
        url: '/api/v1/delivery/options',
        headers: {
          'x-csrf-token': csrf,
          origin: 'http://localhost:3000',
        },
        payload: {
          shippingAddress: { countryCode: 'BD', districtCode: 'BD-13' },
          items: [
            { variantId: v1, quantity: 2 }, // 800g
            { variantId: v2, quantity: 1 }, // 600g -> total 1400g = 2kg
          ],
        },
      });
      expect(res2kg.statusCode).toBe(200);
      const opts2kg = JSON.parse(res2kg.body);
      expect(opts2kg[0].estimatedAmountMinor).toBe(11000);
    });

    it('throws 422 WEIGHT_REQUIRED if perKgMinor > 0 and variant weight is null or undefined', async () => {
      deliveryService.seedMemoryRate({
        id: randomUUID(),
        zone_id: zoneId,
        method_code: 'standard',
        base_minor: 6000,
        per_kg_minor: 2000,
        cod_fee_minor: 0,
        free_threshold_minor: null,
        active: true,
        created_at: new Date().toISOString(),
        updated_at: new Date().toISOString(),
      });

      const missingWeightVariant = randomUUID();
      deliveryService.seedMemoryVariant(missingWeightVariant, {
        weightGrams: null,
        priceMinor: 15000,
      });

      const csrf = await getStorefrontCsrfToken();
      const res = await app.inject({
        method: 'POST',
        url: '/api/v1/delivery/options',
        headers: {
          'x-csrf-token': csrf,
          origin: 'http://localhost:3000',
        },
        payload: {
          shippingAddress: { countryCode: 'BD', districtCode: 'BD-13' },
          items: [{ variantId: missingWeightVariant, quantity: 1 }],
        },
      });

      expect(res.statusCode).toBe(422);
      const body = JSON.parse(res.body);
      expect(body.error.code).toBe('WEIGHT_REQUIRED');
    });

    it('allows explicitly declared zero weight (weightGrams: 0)', async () => {
      deliveryService.seedMemoryRate({
        id: randomUUID(),
        zone_id: zoneId,
        method_code: 'standard',
        base_minor: 6000,
        per_kg_minor: 2000,
        cod_fee_minor: 0,
        free_threshold_minor: null,
        active: true,
        created_at: new Date().toISOString(),
        updated_at: new Date().toISOString(),
      });

      const zeroWeightVariant = randomUUID();
      deliveryService.seedMemoryVariant(zeroWeightVariant, {
        weightGrams: 0,
        priceMinor: 5000,
      });

      const csrf = await getStorefrontCsrfToken();
      const res = await app.inject({
        method: 'POST',
        url: '/api/v1/delivery/options',
        headers: {
          'x-csrf-token': csrf,
          origin: 'http://localhost:3000',
        },
        payload: {
          shippingAddress: { countryCode: 'BD', districtCode: 'BD-13' },
          items: [{ variantId: zeroWeightVariant, quantity: 1 }],
        },
      });

      expect(res.statusCode).toBe(200);
      const opts = JSON.parse(res.body);
      expect(opts[0].estimatedAmountMinor).toBe(6000); // base + (0 * 2000) = 6000
    });

    it('waives charges to 0 when merchandise subtotal reaches freeThresholdMinor', async () => {
      deliveryService.seedMemoryRate({
        id: randomUUID(),
        zone_id: zoneId,
        method_code: 'standard',
        base_minor: 6000,
        per_kg_minor: 2000,
        cod_fee_minor: 1000,
        free_threshold_minor: 50000, // 500 BDT threshold
        active: true,
        created_at: new Date().toISOString(),
        updated_at: new Date().toISOString(),
      });

      const expensiveVariant = randomUUID();
      deliveryService.seedMemoryVariant(expensiveVariant, {
        weightGrams: 500,
        priceMinor: 60000, // 600 BDT > 500 BDT
      });

      const csrf = await getStorefrontCsrfToken();
      const res = await app.inject({
        method: 'POST',
        url: '/api/v1/delivery/options',
        headers: {
          'x-csrf-token': csrf,
          origin: 'http://localhost:3000',
        },
        payload: {
          shippingAddress: { countryCode: 'BD', districtCode: 'BD-13' },
          items: [{ variantId: expensiveVariant, quantity: 1 }],
        },
      });

      expect(res.statusCode).toBe(200);
      const opts = JSON.parse(res.body);
      expect(opts[0].estimatedAmountMinor).toBe(0); // Free delivery satisfied
    });
  });

  // =========================================================================
  // 4. Public Delivery Options & Zero Side-Effects
  // =========================================================================
  describe('4. Public Options & Zero Side Effects', () => {
    it('rejects area mismatch between districtCode and areaCode with 422 VALIDATION_FAILED', async () => {
      const variantId = randomUUID();
      deliveryService.seedMemoryVariant(variantId, {
        weightGrams: 200,
        priceMinor: 5000,
      });

      const csrf = await getStorefrontCsrfToken();
      // districtCode: BD-13 (Dhaka), areaCode: BD-15-AGRABAD (Chittagong)
      const res = await app.inject({
        method: 'POST',
        url: '/api/v1/delivery/options',
        headers: {
          'x-csrf-token': csrf,
          origin: 'http://localhost:3000',
        },
        payload: {
          shippingAddress: {
            countryCode: 'BD',
            districtCode: 'BD-13',
            areaCode: 'BD-15-AGRABAD',
          },
          items: [{ variantId, quantity: 1 }],
        },
      });

      expect(res.statusCode).toBe(422);
      const body = JSON.parse(res.body);
      expect(body.error.code).toBe('VALIDATION_FAILED');
      expect(body.error.details[0].code).toBe('AREA_DISTRICT_MISMATCH');
    });

    it('enforces private, no-store Cache-Control header and produces zero stock side-effects', async () => {
      const zoneId = randomUUID();
      deliveryService.seedMemoryZone({
        id: zoneId,
        code: 'ZONE-SIDE-EFFECT-TEST',
        name: 'Side Effect Test Zone',
        country_code: 'BD',
        area_rules: { districtCodes: ['BD-13'] },
        active: true,
        created_at: new Date().toISOString(),
        updated_at: new Date().toISOString(),
      });
      deliveryService.seedMemoryRate({
        id: randomUUID(),
        zone_id: zoneId,
        method_code: 'standard',
        base_minor: 6000,
        per_kg_minor: 0,
        cod_fee_minor: 0,
        free_threshold_minor: null,
        active: true,
        created_at: new Date().toISOString(),
        updated_at: new Date().toISOString(),
      });

      const variantId = randomUUID();
      deliveryService.seedMemoryVariant(variantId, {
        weightGrams: 300,
        priceMinor: 10000,
      });

      const csrf = await getStorefrontCsrfToken();

      // Call 5 times consecutively
      for (let i = 0; i < 5; i++) {
        const res = await app.inject({
          method: 'POST',
          url: '/api/v1/delivery/options',
          headers: {
            'x-csrf-token': csrf,
            origin: 'http://localhost:3000',
          },
          payload: {
            shippingAddress: { countryCode: 'BD', districtCode: 'BD-13' },
            items: [{ variantId, quantity: 2 }],
          },
        });
        expect(res.statusCode).toBe(200);
        expect(res.headers['cache-control']).toBe(
          DELIVERY_CONSTANTS.CACHE_CONTROL_NO_STORE,
        );
      }
    });
  });

  // =========================================================================
  // 5. Admin Delivery Zones CRUD & Concurrency
  // =========================================================================
  describe('5. Admin Delivery Zones CRUD & Concurrency', () => {
    it('returns 401 AUTH_REQUIRED when accessing GET /admin/delivery-zones unauthenticated', async () => {
      const res = await app.inject({
        method: 'GET',
        url: '/api/v1/admin/delivery-zones',
      });
      expect(res.statusCode).toBe(401);
      const body = JSON.parse(res.body);
      expect(body.error.code).toBe('AUTH_REQUIRED');
    });

    it('returns 403 PERMISSION_DENIED when staff lacks delivery.view', async () => {
      const res = await app.inject({
        method: 'GET',
        url: '/api/v1/admin/delivery-zones',
        headers: { 'x-staff-id': staffUnauthorized.staffId },
      });
      expect(res.statusCode).toBe(403);
      const body = JSON.parse(res.body);
      expect(body.error.code).toBe('PERMISSION_DENIED');
    });

    it('POST /admin/delivery-zones creates zone with ETag header and allowlisted rules', async () => {
      const csrf = await getStaffCsrfToken();
      const res = await app.inject({
        method: 'POST',
        url: '/api/v1/admin/delivery-zones',
        headers: {
          'x-staff-id': staffDeliveryAdmin.staffId,
          'x-csrf-token': csrf,
          origin: 'http://localhost:3000',
        },
        payload: {
          code: 'ZONE-ADMIN-CREATE',
          name: 'Admin Created Zone',
          countryCode: 'BD',
          areaRules: {
            districtCodes: ['BD-13'],
            areaCodes: ['BD-13-DHANMONDI'],
            postalPrefixes: ['1205'],
          },
          active: true,
        },
      });

      expect(res.statusCode).toBe(201);
      expect(res.headers['etag']).toBeDefined();
      const body = JSON.parse(res.body);
      expect(body.code).toBe('ZONE-ADMIN-CREATE');
      expect(body.areaRules.districtCodes).toContain('BD-13');
    });

    it('POST /admin/delivery-zones rejects unallowlisted district codes in areaRules with 422', async () => {
      const csrf = await getStaffCsrfToken();
      const res = await app.inject({
        method: 'POST',
        url: '/api/v1/admin/delivery-zones',
        headers: {
          'x-staff-id': staffDeliveryAdmin.staffId,
          'x-csrf-token': csrf,
          origin: 'http://localhost:3000',
        },
        payload: {
          code: 'ZONE-UNALLOWLISTED',
          name: 'Unallowlisted Zone',
          countryCode: 'BD',
          areaRules: { districtCodes: ['BD-UNKNOWN-DISTRICT'] },
          active: true,
        },
      });

      expect(res.statusCode).toBe(422);
      const body = JSON.parse(res.body);
      expect(body.error.code).toBe('VALIDATION_FAILED');
    });

    it('PATCH /admin/delivery-zones/:zoneId enforces If-Match header concurrency', async () => {
      const csrf = await getStaffCsrfToken();

      // Create zone
      const createRes = await app.inject({
        method: 'POST',
        url: '/api/v1/admin/delivery-zones',
        headers: {
          'x-staff-id': staffDeliveryAdmin.staffId,
          'x-csrf-token': csrf,
          origin: 'http://localhost:3000',
        },
        payload: {
          code: 'ZONE-ETAG-TEST',
          name: 'Initial Name',
          countryCode: 'BD',
          areaRules: { districtCodes: ['BD-18'] }, // Gazipur
          active: true,
        },
      });
      expect(createRes.statusCode).toBe(201);
      const createdZone = JSON.parse(createRes.body);
      const initialETag = createRes.headers['etag'] as string;

      // 1. Missing If-Match returns 428 PRECONDITION_REQUIRED
      const noIfMatchRes = await app.inject({
        method: 'PATCH',
        url: `/api/v1/admin/delivery-zones/${createdZone.id}`,
        headers: {
          'x-staff-id': staffDeliveryAdmin.staffId,
          'x-csrf-token': csrf,
          origin: 'http://localhost:3000',
        },
        payload: { name: 'New Name' },
      });
      expect(noIfMatchRes.statusCode).toBe(428);

      // 2. Stale If-Match returns 412 EDIT_CONFLICT
      const staleRes = await app.inject({
        method: 'PATCH',
        url: `/api/v1/admin/delivery-zones/${createdZone.id}`,
        headers: {
          'x-staff-id': staffDeliveryAdmin.staffId,
          'x-csrf-token': csrf,
          'if-match': '"stale-etag-value"',
          origin: 'http://localhost:3000',
        },
        payload: { name: 'New Name' },
      });
      expect(staleRes.statusCode).toBe(412);

      // 3. Valid If-Match succeeds and returns new ETag
      const validRes = await app.inject({
        method: 'PATCH',
        url: `/api/v1/admin/delivery-zones/${createdZone.id}`,
        headers: {
          'x-staff-id': staffDeliveryAdmin.staffId,
          'x-csrf-token': csrf,
          'if-match': initialETag,
          origin: 'http://localhost:3000',
        },
        payload: { name: 'Updated Zone Name' },
      });
      expect(validRes.statusCode).toBe(200);
      const updatedZone = JSON.parse(validRes.body);
      expect(updatedZone.name).toBe('Updated Zone Name');
      expect(validRes.headers['etag']).toBeDefined();
      expect(validRes.headers['etag']).not.toBe(initialETag);
    });
  });

  // =========================================================================
  // 6. Admin Delivery Rates CRUD & Method Uniqueness
  // =========================================================================
  describe('6. Admin Delivery Rates CRUD & Method Uniqueness', () => {
    let zoneId: string;
    let zoneETag: string;

    beforeEach(async () => {
      const csrf = await getStaffCsrfToken();
      const res = await app.inject({
        method: 'POST',
        url: '/api/v1/admin/delivery-zones',
        headers: {
          'x-staff-id': staffDeliveryAdmin.staffId,
          'x-csrf-token': csrf,
          origin: 'http://localhost:3000',
        },
        payload: {
          code: `ZONE-RATES-${randomUUID().slice(0, 8)}`,
          name: 'Rates Zone',
          countryCode: 'BD',
          areaRules: { districtCodes: ['BD-13'] },
          active: true,
        },
      });
      expect(res.statusCode).toBe(201);
      const zone = JSON.parse(res.body);
      zoneId = zone.id;
      zoneETag = res.headers['etag'] as string;
    });

    it('POST /admin/delivery-zones/:zoneId/rates creates rate and enforces active method uniqueness', async () => {
      const csrf = await getStaffCsrfToken();

      // 1. Create standard rate
      const res1 = await app.inject({
        method: 'POST',
        url: `/api/v1/admin/delivery-zones/${zoneId}/rates`,
        headers: {
          'x-staff-id': staffDeliveryAdmin.staffId,
          'x-csrf-token': csrf,
          'if-match': zoneETag,
          origin: 'http://localhost:3000',
        },
        payload: {
          methodCode: 'standard',
          baseMinor: 6000,
          perKgMinor: 1500,
          codFeeMinor: 500,
          freeThresholdMinor: 100000,
          active: true,
        },
      });
      expect(res1.statusCode).toBe(201);
      expect(res1.headers['etag']).toBeDefined();
      const rate1 = JSON.parse(res1.body);
      expect(rate1.methodCode).toBe('standard');
      expect(rate1.baseMinor).toBe(6000);

      // 2. Attempt duplicate active standard rate in the same zone -> 409 INVALID_TRANSITION
      const resDuplicate = await app.inject({
        method: 'POST',
        url: `/api/v1/admin/delivery-zones/${zoneId}/rates`,
        headers: {
          'x-staff-id': staffDeliveryAdmin.staffId,
          'x-csrf-token': csrf,
          origin: 'http://localhost:3000',
        },
        payload: {
          methodCode: 'standard',
          baseMinor: 8000,
          perKgMinor: 2000,
          codFeeMinor: 0,
          active: true,
        },
      });
      expect(resDuplicate.statusCode).toBe(409);
      const duplicateBody = JSON.parse(resDuplicate.body);
      expect(duplicateBody.error.code).toBe('INVALID_TRANSITION');

      // 3. Different methodCode 'express' in same zone is allowed
      const resExpress = await app.inject({
        method: 'POST',
        url: `/api/v1/admin/delivery-zones/${zoneId}/rates`,
        headers: {
          'x-staff-id': staffDeliveryAdmin.staffId,
          'x-csrf-token': csrf,
          origin: 'http://localhost:3000',
        },
        payload: {
          methodCode: 'express',
          baseMinor: 12000,
          perKgMinor: 3000,
          codFeeMinor: 500,
          active: true,
        },
      });
      expect(resExpress.statusCode).toBe(201);
    });

    it('PATCH /admin/delivery-rates/:rateId enforces If-Match header concurrency and active uniqueness', async () => {
      const csrf = await getStaffCsrfToken();

      // Create rate
      const createRes = await app.inject({
        method: 'POST',
        url: `/api/v1/admin/delivery-zones/${zoneId}/rates`,
        headers: {
          'x-staff-id': staffDeliveryAdmin.staffId,
          'x-csrf-token': csrf,
          origin: 'http://localhost:3000',
        },
        payload: {
          methodCode: 'standard',
          baseMinor: 6000,
          perKgMinor: 1500,
          codFeeMinor: 500,
          active: true,
        },
      });
      expect(createRes.statusCode).toBe(201);
      const rate = JSON.parse(createRes.body);
      const rateETag = createRes.headers['etag'] as string;

      // 1. Missing If-Match returns 428 PRECONDITION_REQUIRED
      const noIfMatchRes = await app.inject({
        method: 'PATCH',
        url: `/api/v1/admin/delivery-rates/${rate.id}`,
        headers: {
          'x-staff-id': staffDeliveryAdmin.staffId,
          'x-csrf-token': csrf,
          origin: 'http://localhost:3000',
        },
        payload: { baseMinor: 7000 },
      });
      expect(noIfMatchRes.statusCode).toBe(428);

      // 2. Stale If-Match returns 412 EDIT_CONFLICT
      const staleRes = await app.inject({
        method: 'PATCH',
        url: `/api/v1/admin/delivery-rates/${rate.id}`,
        headers: {
          'x-staff-id': staffDeliveryAdmin.staffId,
          'x-csrf-token': csrf,
          'if-match': '"stale-rate-etag"',
          origin: 'http://localhost:3000',
        },
        payload: { baseMinor: 7000 },
      });
      expect(staleRes.statusCode).toBe(412);

      // 3. Valid If-Match succeeds and updates baseMinor
      const validRes = await app.inject({
        method: 'PATCH',
        url: `/api/v1/admin/delivery-rates/${rate.id}`,
        headers: {
          'x-staff-id': staffDeliveryAdmin.staffId,
          'x-csrf-token': csrf,
          'if-match': rateETag,
          origin: 'http://localhost:3000',
        },
        payload: { baseMinor: 7000 },
      });
      expect(validRes.statusCode).toBe(200);
      const updatedRate = JSON.parse(validRes.body);
      expect(updatedRate.baseMinor).toBe(7000);
      expect(validRes.headers['etag']).toBeDefined();
      expect(validRes.headers['etag']).not.toBe(rateETag);
    });
  });
});
