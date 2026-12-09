import { Injectable, Logger } from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import { DatabaseService } from '../platform/database/database.service.js';
import { UnitOfWorkService } from '../platform/command/unit-of-work.service.js';
import { ETagService } from '../platform/concurrency/etag.service.js';
import { CursorService } from '../platform/pagination/cursor.service.js';
import type { Page } from '../platform/pagination/cursor.types.js';
import type { EffectiveStaffAuthority } from '../identity/identity.types.js';
import { DomainException } from '../platform/errors/domain-exception.js';
import { DOMAIN_ERROR_CODES } from '../platform/errors/error-catalog.js';
import {
  computeBillableKg,
  computeDeliveryCharge,
  type WeightItem,
} from '../platform/finance/delivery-pricing.util.js';
import { DELIVERY_CONSTANTS } from './delivery.constants.js';
import { DeliveryDictionaryService } from './delivery-dictionary.service.js';
import { DeliveryValidatorService } from './delivery-validator.service.js';
import type {
  District,
  Area,
  DeliveryZoneRecord,
  DeliveryRateRecord,
  DeliveryZoneView,
  DeliveryRateView,
  DeliveryOption,
  DeliveryOptionsInput,
  DeliveryZoneInput,
  DeliveryZonePatchInput,
  DeliveryRateInput,
  DeliveryRatePatchInput,
  DeliveryZoneQuery,
  DeliveryAreaQuery,
  CheckoutAddress,
} from './delivery.types.js';

@Injectable()
export class DeliveryService {
  private readonly logger = new Logger(DeliveryService.name);

  // In-memory fallback stores for test isolation and environments without active DB
  private readonly memoryZones = new Map<string, DeliveryZoneRecord>();
  private readonly memoryRates = new Map<string, DeliveryRateRecord>();
  private readonly memoryVariants = new Map<
    string,
    { weightGrams: number | null; priceMinor: number }
  >();

  constructor(
    private readonly db: DatabaseService,
    private readonly uow: UnitOfWorkService,
    private readonly etagService: ETagService,
    private readonly cursorService: CursorService,
    private readonly dictionaryService: DeliveryDictionaryService,
    private readonly validator: DeliveryValidatorService,
  ) {}

  /**
   * Resets in-memory stores for isolated unit/integration tests.
   */
  resetMemoryStore(): void {
    this.memoryZones.clear();
    this.memoryRates.clear();
    this.memoryVariants.clear();
  }

  /**
   * Seeds an in-memory delivery zone for testing.
   */
  seedMemoryZone(zone: DeliveryZoneRecord): void {
    this.memoryZones.set(zone.id, {
      ...zone,
      updated_at:
        typeof zone.updated_at === 'string'
          ? zone.updated_at
          : new Date(zone.updated_at).toISOString(),
      created_at:
        typeof zone.created_at === 'string'
          ? zone.created_at
          : new Date(zone.created_at).toISOString(),
    });
  }

  /**
   * Seeds an in-memory delivery rate for testing.
   */
  seedMemoryRate(rate: DeliveryRateRecord): void {
    this.memoryRates.set(rate.id, {
      ...rate,
      updated_at:
        typeof rate.updated_at === 'string'
          ? rate.updated_at
          : new Date(rate.updated_at).toISOString(),
      created_at:
        typeof rate.created_at === 'string'
          ? rate.created_at
          : new Date(rate.created_at).toISOString(),
    });
  }

  /**
   * Seeds an in-memory variant for delivery options calculation.
   */
  seedMemoryVariant(
    variantId: string,
    data: { weightGrams: number | null; priceMinor: number },
  ): void {
    this.memoryVariants.set(variantId, data);
  }

  // =========================================================================
  // ETags & View Mappers
  // =========================================================================

  /**
   * Computes state ETag for a delivery zone.
   */
  computeZoneETag(zone: DeliveryZoneRecord): string {
    return this.etagService.computeStateETag('delivery_zone', zone.id, {
      code: zone.code,
      name: zone.name,
      country_code: zone.country_code,
      area_rules: zone.area_rules,
      active: zone.active,
      updated_at: zone.updated_at,
    });
  }

  /**
   * Computes state ETag for a delivery rate.
   */
  computeRateETag(rate: DeliveryRateRecord): string {
    return this.etagService.computeStateETag('delivery_rate', rate.id, {
      zone_id: rate.zone_id,
      method_code: rate.method_code,
      base_minor: String(rate.base_minor),
      per_kg_minor: String(rate.per_kg_minor),
      cod_fee_minor: String(rate.cod_fee_minor),
      free_threshold_minor:
        rate.free_threshold_minor !== null
          ? String(rate.free_threshold_minor)
          : null,
      active: rate.active,
      updated_at: rate.updated_at,
    });
  }

  private mapZoneView(
    zone: DeliveryZoneRecord,
    rates?: DeliveryRateView[],
  ): DeliveryZoneView {
    return {
      id: zone.id,
      code: zone.code,
      name: zone.name,
      countryCode: zone.country_code,
      areaRules: zone.area_rules,
      active: zone.active,
      rates,
      createdAt:
        typeof zone.created_at === 'string'
          ? zone.created_at
          : new Date(zone.created_at).toISOString(),
      updatedAt:
        typeof zone.updated_at === 'string'
          ? zone.updated_at
          : new Date(zone.updated_at).toISOString(),
    };
  }

  private mapRateView(rate: DeliveryRateRecord): DeliveryRateView {
    return {
      id: rate.id,
      zoneId: rate.zone_id,
      methodCode: rate.method_code,
      baseMinor: Number(rate.base_minor),
      perKgMinor: Number(rate.per_kg_minor),
      codFeeMinor: Number(rate.cod_fee_minor),
      freeThresholdMinor:
        rate.free_threshold_minor !== null
          ? Number(rate.free_threshold_minor)
          : null,
      active: rate.active,
      createdAt:
        typeof rate.created_at === 'string'
          ? rate.created_at
          : new Date(rate.created_at).toISOString(),
      updatedAt:
        typeof rate.updated_at === 'string'
          ? rate.updated_at
          : new Date(rate.updated_at).toISOString(),
    };
  }

  // =========================================================================
  // Public Delivery Dictionary & Area Endpoints
  // =========================================================================

  /**
   * GET /delivery/districts
   * Retrieves all 64 approved Bangladesh districts.
   * Conforms to API SPECIFICATION.md § 4.1.
   */
  getDistricts(locale: 'en' | 'bn' = 'en'): District[] {
    return this.dictionaryService.getAllDistricts(locale);
  }

  /**
   * GET /delivery/areas?districtCode=...
   * Retrieves paginated delivery areas with dynamic deliveryAvailable indicator.
   */
  async getAreas(query: DeliveryAreaQuery): Promise<Page<Area>> {
    const rawAreas = this.dictionaryService.getAreasForDistrict(
      query.districtCode,
    );
    const activeZones = await this.getAllActiveZones();

    const allItems: Area[] = rawAreas.map((a) => {
      const isAvailable = this.isAreaCoveredByActiveZones(a, activeZones);
      return {
        code: a.code,
        name: this.dictionaryService.resolveAreaName(a, query.locale),
        districtCode: a.districtCode,
        deliveryAvailable: isAvailable,
      };
    });

    const limit = query.limit ?? DELIVERY_CONSTANTS.DEFAULT_PAGE_LIMIT;
    let startIndex = 0;

    if (query.cursor) {
      const decoded = this.cursorService.decodeAndValidateCursor(query.cursor, {
        sort: 'code',
      });
      const foundIdx = allItems.findIndex((it) => it.code === decoded.lastId);
      if (foundIdx !== -1) {
        startIndex = foundIdx + 1;
      }
    }

    const paged = allItems.slice(startIndex, startIndex + limit);
    const hasMore = startIndex + limit < allItems.length;
    let nextCursor: string | null = null;

    if (hasMore && paged.length > 0) {
      const lastItem = paged[paged.length - 1];
      nextCursor = this.cursorService.encodeCursor({
        sort: 'code',
        lastValue: lastItem.code,
        lastId: lastItem.code,
      });
    }

    return {
      data: paged,
      meta: {
        pagination: {
          limit,
          hasMore,
          nextCursor,
        },
      },
    };
  }

  private isAreaCoveredByActiveZones(
    area: { code: string; districtCode: string; postalCode?: string },
    activeZones: DeliveryZoneRecord[],
  ): boolean {
    const matched = this.resolveZoneForAddress(
      {
        countryCode: DELIVERY_CONSTANTS.COUNTRY_CODE,
        districtCode: area.districtCode,
        areaCode: area.code,
        postalCode: area.postalCode,
      },
      activeZones,
    );
    return matched !== null;
  }

  // =========================================================================
  // Specificity Resolution Engine
  // =========================================================================

  /**
   * Resolves the matching delivery zone according to strict 4-level specificity:
   * Rank 4 (Exact Area) > Rank 3 (Postal Prefix) > Rank 2 (District) > Rank 1 (Fallback)
   * Equal-specificity conflicts at the winning rank throw 422 VALIDATION_FAILED.
   */
  resolveZoneForAddress(
    address: CheckoutAddress,
    activeZones: DeliveryZoneRecord[],
  ): DeliveryZoneRecord | null {
    const zones = activeZones.filter((z) => z.active);

    // 1. Rank 4: Exact Area Code
    if (address.areaCode) {
      const areaMatches = zones.filter((z) =>
        z.area_rules?.areaCodes?.includes(address.areaCode!),
      );
      if (areaMatches.length > 1) {
        throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
          message: `Equal-specificity conflict: area code '${address.areaCode}' is matched by multiple active delivery zones`,
          details: [
            {
              field: 'areaCode',
              code: 'ZONE_OVERLAP_CONFLICT',
              message: 'Multiple active zones match area code',
            },
          ],
        });
      }
      if (areaMatches.length === 1) {
        return areaMatches[0];
      }
    }

    // 2. Rank 3: Postal Prefix
    if (address.postalCode) {
      const postalMatches = zones.filter((z) =>
        z.area_rules?.postalPrefixes?.some((prefix) =>
          address.postalCode!.startsWith(prefix),
        ),
      );
      if (postalMatches.length > 1) {
        throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
          message: `Equal-specificity conflict: postal code '${address.postalCode}' is matched by multiple active delivery zones`,
          details: [
            {
              field: 'postalCode',
              code: 'ZONE_OVERLAP_CONFLICT',
              message: 'Multiple active zones match postal prefix',
            },
          ],
        });
      }
      if (postalMatches.length === 1) {
        return postalMatches[0];
      }
    }

    // 3. Rank 2: District Code
    if (address.districtCode) {
      const districtMatches = zones.filter((z) =>
        z.area_rules?.districtCodes?.includes(address.districtCode!),
      );
      if (districtMatches.length > 1) {
        throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
          message: `Equal-specificity conflict: district code '${address.districtCode}' is matched by multiple active delivery zones`,
          details: [
            {
              field: 'districtCode',
              code: 'ZONE_OVERLAP_CONFLICT',
              message: 'Multiple active zones match district code',
            },
          ],
        });
      }
      if (districtMatches.length === 1) {
        return districtMatches[0];
      }
    }

    // 4. Rank 1: Configured Fallback
    const fallbackMatches = zones.filter(
      (z) => z.area_rules?.isFallback === true,
    );
    if (fallbackMatches.length > 1) {
      throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
        message:
          'Equal-specificity conflict: multiple active fallback delivery zones exist',
        details: [
          {
            field: 'isFallback',
            code: 'ZONE_OVERLAP_CONFLICT',
            message: 'Multiple active fallback zones',
          },
        ],
      });
    }
    if (fallbackMatches.length === 1) {
      return fallbackMatches[0];
    }

    return null;
  }

  // =========================================================================
  // Public Delivery Options Discovery (POST /delivery/options)
  // =========================================================================

  /**
   * POST /delivery/options
   * Discovers eligible delivery methods and computes estimated amounts.
   * Zero side effects: no reservations, holds or stock decrement.
   */
  async discoverDeliveryOptions(
    input: DeliveryOptionsInput,
  ): Promise<DeliveryOption[]> {
    // 1. Resolve all active zones
    const activeZones = await this.getAllActiveZones();

    // 2. Resolve matching delivery zone
    const matchedZone = this.resolveZoneForAddress(
      input.shippingAddress,
      activeZones,
    );
    if (!matchedZone) {
      return []; // Unsupported destination
    }

    // 3. Resolve active rates for zone
    const rates = await this.getActiveRatesForZone(matchedZone.id);
    if (rates.length === 0) {
      return []; // No active delivery methods for this zone
    }

    // 4. Fetch variants and weights
    const variantIds = input.items.map((i) => i.variantId);
    const variantMap = await this.getVariantsByIds(variantIds);

    // 5. Calculate merchandise subtotal
    let merchandiseSubtotalMinor = 0;
    for (const item of input.items) {
      const v = variantMap.get(item.variantId);
      if (!v) {
        throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
          message: `Variant with ID '${item.variantId}' not found`,
          details: [
            {
              field: 'items.variantId',
              code: 'NOT_FOUND',
              message: 'Variant not found',
            },
          ],
        });
      }
      merchandiseSubtotalMinor += item.quantity * v.priceMinor;
    }

    // 6. Calculate delivery option for each active rate
    const options: DeliveryOption[] = [];

    for (const rate of rates) {
      const perKg = Number(rate.per_kg_minor);
      const isWeighted = perKg > 0;

      // Prepare weight items
      const weightItems: WeightItem[] = input.items.map((item) => {
        const v = variantMap.get(item.variantId)!;
        return {
          quantity: item.quantity,
          weightGrams: v.weightGrams,
        };
      });

      // Compute billable kilograms (throws 422 WEIGHT_REQUIRED if isWeighted && weight is null/undefined)
      const billableKg = computeBillableKg(weightItems, isWeighted);

      let estimatedAmountMinor: number;

      // Free delivery threshold evaluation
      if (
        rate.free_threshold_minor !== null &&
        merchandiseSubtotalMinor >= Number(rate.free_threshold_minor)
      ) {
        // Waives base, weight, and cod fee (BACKEND-DECISIONS § 4)
        estimatedAmountMinor = 0;
      } else {
        const chargeStr = computeDeliveryCharge(
          String(rate.base_minor),
          String(rate.per_kg_minor),
          billableKg,
          String(rate.cod_fee_minor),
        );
        estimatedAmountMinor = Number(chargeStr);
      }

      options.push({
        methodCode: rate.method_code,
        zoneCode: matchedZone.code,
        label: `${rate.method_code.charAt(0).toUpperCase() + rate.method_code.slice(1)} Delivery`,
        estimatedAmountMinor,
        currency: DELIVERY_CONSTANTS.DEFAULT_CURRENCY,
        warnings: [],
      });
    }

    return options;
  }

  // =========================================================================
  // Admin Delivery Zones Management
  // =========================================================================

  /**
   * GET /admin/delivery-zones
   * Retrieves paginated delivery zones with rate summaries.
   */
  async listDeliveryZones(
    query: DeliveryZoneQuery,
  ): Promise<Page<DeliveryZoneView>> {
    const limit = query.limit ?? DELIVERY_CONSTANTS.DEFAULT_PAGE_LIMIT;

    if (this.db.isConfigured()) {
      let sql = `
        SELECT
          z.*,
          COALESCE(
            json_agg(
              json_build_object(
                'id', r.id,
                'zoneId', r.zone_id,
                'methodCode', r.method_code,
                'baseMinor', r.base_minor,
                'perKgMinor', r.per_kg_minor,
                'codFeeMinor', r.cod_fee_minor,
                'freeThresholdMinor', r.free_threshold_minor,
                'active', r.active,
                'createdAt', r.created_at,
                'updatedAt', r.updated_at
              )
            ) FILTER (WHERE r.id IS NOT NULL),
            '[]'
          ) AS rates
        FROM delivery_zones z
        LEFT JOIN delivery_rates r ON r.zone_id = z.id
      `;
      const params: unknown[] = [];
      const whereConditions: string[] = [];

      if (query.active !== undefined) {
        params.push(query.active);
        whereConditions.push(`z.active = $${params.length}`);
      }

      if (query.cursor) {
        const decoded = this.cursorService.decodeAndValidateCursor(
          query.cursor,
          { sort: 'id' },
        );
        params.push(decoded.lastId);
        whereConditions.push(`z.id > $${params.length}`);
      }

      if (whereConditions.length > 0) {
        sql += ` WHERE ${whereConditions.join(' AND ')}`;
      }

      sql += ` GROUP BY z.id ORDER BY z.created_at ASC, z.id ASC LIMIT ${limit + 1}`;

      const res = await this.db.query<
        DeliveryZoneRecord & { rates: DeliveryRateView[] }
      >(sql, params);
      const rows = res.rows;
      const hasMore = rows.length > limit;
      const pageRows = hasMore ? rows.slice(0, limit) : rows;

      const items: DeliveryZoneView[] = pageRows.map((r) =>
        this.mapZoneView(r, r.rates),
      );

      let nextCursor: string | null = null;
      if (hasMore && items.length > 0) {
        const last = items[items.length - 1];
        nextCursor = this.cursorService.encodeCursor({
          sort: 'id',
          lastValue: last.id,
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
    let allZones = Array.from(this.memoryZones.values());
    if (query.active !== undefined) {
      allZones = allZones.filter((z) => z.active === query.active);
    }
    allZones.sort((a, b) => a.code.localeCompare(b.code));

    let startIndex = 0;
    if (query.cursor) {
      const decoded = this.cursorService.decodeAndValidateCursor(query.cursor, {
        sort: 'id',
      });
      const foundIdx = allZones.findIndex((z) => z.id === decoded.lastId);
      if (foundIdx !== -1) {
        startIndex = foundIdx + 1;
      }
    }

    const paged = allZones.slice(startIndex, startIndex + limit);
    const hasMore = startIndex + limit < allZones.length;

    const items: DeliveryZoneView[] = paged.map((zone) => {
      const rates = Array.from(this.memoryRates.values())
        .filter((r) => r.zone_id === zone.id)
        .map((r) => this.mapRateView(r));
      return this.mapZoneView(zone, rates);
    });

    let nextCursor: string | null = null;
    if (hasMore && items.length > 0) {
      const last = items[items.length - 1];
      nextCursor = this.cursorService.encodeCursor({
        sort: 'id',
        lastValue: last.id,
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
   * GET /admin/delivery-zones/:zoneId
   * Retrieves single delivery zone with rate summaries and ETag.
   */
  async getDeliveryZoneById(
    zoneId: string,
  ): Promise<{ zone: DeliveryZoneView; etag: string }> {
    const zoneRecord = await this.findZoneRecordById(zoneId);
    if (!zoneRecord) {
      throw new DomainException(DOMAIN_ERROR_CODES.NOT_FOUND, {
        message: `Delivery zone with ID '${zoneId}' not found`,
        details: [
          {
            field: 'zoneId',
            code: 'NOT_FOUND',
            message: 'Delivery zone not found',
          },
        ],
      });
    }

    const rates = await this.getRatesForZone(zoneId);
    const rateViews = rates.map((r) => this.mapRateView(r));
    const zoneView = this.mapZoneView(zoneRecord, rateViews);
    const etag = this.computeZoneETag(zoneRecord);

    return { zone: zoneView, etag };
  }

  /**
   * POST /admin/delivery-zones
   * Creates new delivery zone with allowlisted rules and overlap validation.
   */
  async createDeliveryZone(
    input: DeliveryZoneInput,
    authority: EffectiveStaffAuthority,
  ): Promise<{ zone: DeliveryZoneView; etag: string }> {
    const activeZones = await this.getAllActiveZones();

    // Overlap validation
    this.validator.assertNoZoneOverlap(
      {
        code: input.code,
        areaRules: input.areaRules,
        active: input.active ?? true,
      },
      activeZones,
    );

    const now = new Date().toISOString();
    const zoneId = randomUUID();

    if (this.db.isConfigured()) {
      return this.uow.execute(async (ctx) => {
        // Check code uniqueness
        const codeCheck = await ctx.client.query(
          'SELECT id FROM delivery_zones WHERE code = $1',
          [input.code],
        );
        if (codeCheck.rowCount && codeCheck.rowCount > 0) {
          throw new DomainException(DOMAIN_ERROR_CODES.INVALID_TRANSITION, {
            message: `Delivery zone code '${input.code}' already exists`,
            details: [
              {
                field: 'code',
                code: 'DUPLICATE_CODE',
                message: 'Zone code must be unique',
              },
            ],
          });
        }

        const insertSql = `
          INSERT INTO delivery_zones (
            id, code, name, country_code, area_rules, active, created_at, updated_at
          ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
          RETURNING *
        `;
        const res = await ctx.client.query<DeliveryZoneRecord>(insertSql, [
          zoneId,
          input.code,
          input.name,
          input.countryCode ?? DELIVERY_CONSTANTS.COUNTRY_CODE,
          JSON.stringify(input.areaRules),
          input.active ?? true,
          now,
          now,
        ]);
        const createdRecord = res.rows[0];

        await ctx.recordAudit({
          action: 'delivery_zone.create',
          resourceType: 'delivery_zone',
          resourceIdentity: zoneId,
          actorSnapshot: {
            staffId: authority.staffId,
            roleCode: authority.roleCode,
          },
          afterRedacted: {
            code: createdRecord.code,
            name: createdRecord.name,
            active: createdRecord.active,
          },
          correlationId: `zone:${zoneId}:${Date.now()}`,
        });

        const etag = this.computeZoneETag(createdRecord);
        return {
          zone: this.mapZoneView(createdRecord, []),
          etag,
        };
      });
    }

    // In-memory fallback
    for (const existing of this.memoryZones.values()) {
      if (existing.code === input.code) {
        throw new DomainException(DOMAIN_ERROR_CODES.INVALID_TRANSITION, {
          message: `Delivery zone code '${input.code}' already exists`,
          details: [
            {
              field: 'code',
              code: 'DUPLICATE_CODE',
              message: 'Zone code must be unique',
            },
          ],
        });
      }
    }

    const createdRecord: DeliveryZoneRecord = {
      id: zoneId,
      code: input.code,
      name: input.name,
      country_code: input.countryCode ?? DELIVERY_CONSTANTS.COUNTRY_CODE,
      area_rules: input.areaRules,
      active: input.active ?? true,
      created_at: now,
      updated_at: now,
    };
    this.memoryZones.set(zoneId, createdRecord);

    const etag = this.computeZoneETag(createdRecord);
    return {
      zone: this.mapZoneView(createdRecord, []),
      etag,
    };
  }

  /**
   * PATCH /admin/delivery-zones/:zoneId
   * Updates delivery zone guarded by If-Match header.
   */
  async updateDeliveryZone(
    zoneId: string,
    input: DeliveryZonePatchInput,
    ifMatch: string | undefined,
    authority: EffectiveStaffAuthority,
  ): Promise<{ zone: DeliveryZoneView; etag: string }> {
    if (!ifMatch) {
      throw new DomainException(DOMAIN_ERROR_CODES.PRECONDITION_REQUIRED, {
        message: 'If-Match header is required for updating delivery zones',
      });
    }

    if (this.db.isConfigured()) {
      return this.uow.execute(async (ctx) => {
        const lockRes = await ctx.client.query<DeliveryZoneRecord>(
          'SELECT * FROM delivery_zones WHERE id = $1 FOR UPDATE',
          [zoneId],
        );
        if (!lockRes.rowCount || lockRes.rowCount === 0) {
          throw new DomainException(DOMAIN_ERROR_CODES.NOT_FOUND, {
            message: `Delivery zone with ID '${zoneId}' not found`,
            details: [
              {
                field: 'zoneId',
                code: 'NOT_FOUND',
                message: 'Delivery zone not found',
              },
            ],
          });
        }
        const existing = lockRes.rows[0];
        const currentETag = this.computeZoneETag(existing);
        if (ifMatch !== currentETag && ifMatch !== '*') {
          throw new DomainException(DOMAIN_ERROR_CODES.EDIT_CONFLICT, {
            message:
              'ETag precondition failed: delivery zone has been modified',
          });
        }

        const nextCode = input.code ?? existing.code;
        if (input.code && input.code !== existing.code) {
          const codeCheck = await ctx.client.query(
            'SELECT id FROM delivery_zones WHERE code = $1 AND id <> $2',
            [nextCode, zoneId],
          );
          if (codeCheck.rowCount && codeCheck.rowCount > 0) {
            throw new DomainException(DOMAIN_ERROR_CODES.INVALID_TRANSITION, {
              message: `Delivery zone code '${nextCode}' already exists`,
              details: [
                {
                  field: 'code',
                  code: 'DUPLICATE_CODE',
                  message: 'Zone code must be unique',
                },
              ],
            });
          }
        }

        const nextActive = input.active ?? existing.active;
        const nextRules = input.areaRules ?? existing.area_rules;

        // Check overlap with other active zones
        const activeZonesRes = await ctx.client.query<DeliveryZoneRecord>(
          'SELECT * FROM delivery_zones WHERE active = true AND id <> $1',
          [zoneId],
        );
        this.validator.assertNoZoneOverlap(
          {
            id: zoneId,
            code: nextCode,
            areaRules: nextRules,
            active: nextActive,
          },
          activeZonesRes.rows,
        );

        const now = new Date().toISOString();
        const updateSql = `
          UPDATE delivery_zones
          SET code = $1, name = $2, country_code = $3, area_rules = $4, active = $5, updated_at = $6
          WHERE id = $7
          RETURNING *
        `;
        const updateRes = await ctx.client.query<DeliveryZoneRecord>(
          updateSql,
          [
            nextCode,
            input.name ?? existing.name,
            input.countryCode ?? existing.country_code,
            JSON.stringify(nextRules),
            nextActive,
            now,
            zoneId,
          ],
        );
        const updated = updateRes.rows[0];

        await ctx.recordAudit({
          action: 'delivery_zone.update',
          resourceType: 'delivery_zone',
          resourceIdentity: zoneId,
          actorSnapshot: {
            staffId: authority.staffId,
            roleCode: authority.roleCode,
          },
          beforeRedacted: {
            code: existing.code,
            name: existing.name,
            active: existing.active,
          },
          afterRedacted: {
            code: updated.code,
            name: updated.name,
            active: updated.active,
          },
          correlationId: `zone:${zoneId}:${Date.now()}`,
        });

        const rateRes = await ctx.client.query<DeliveryRateRecord>(
          'SELECT * FROM delivery_rates WHERE zone_id = $1',
          [zoneId],
        );
        const rateViews = rateRes.rows.map((r) => this.mapRateView(r));
        const newETag = this.computeZoneETag(updated);

        return {
          zone: this.mapZoneView(updated, rateViews),
          etag: newETag,
        };
      });
    }

    // In-memory fallback
    const existing = this.memoryZones.get(zoneId);
    if (!existing) {
      throw new DomainException(DOMAIN_ERROR_CODES.NOT_FOUND, {
        message: `Delivery zone with ID '${zoneId}' not found`,
        details: [
          {
            field: 'zoneId',
            code: 'NOT_FOUND',
            message: 'Delivery zone not found',
          },
        ],
      });
    }

    const currentETag = this.computeZoneETag(existing);
    if (ifMatch !== currentETag && ifMatch !== '*') {
      throw new DomainException(DOMAIN_ERROR_CODES.EDIT_CONFLICT, {
        message: 'ETag precondition failed: delivery zone has been modified',
      });
    }

    const nextCode = input.code ?? existing.code;
    if (input.code && input.code !== existing.code) {
      for (const z of this.memoryZones.values()) {
        if (z.id !== zoneId && z.code === nextCode) {
          throw new DomainException(DOMAIN_ERROR_CODES.INVALID_TRANSITION, {
            message: `Delivery zone code '${nextCode}' already exists`,
            details: [
              {
                field: 'code',
                code: 'DUPLICATE_CODE',
                message: 'Zone code must be unique',
              },
            ],
          });
        }
      }
    }

    const nextActive = input.active ?? existing.active;
    const nextRules = input.areaRules ?? existing.area_rules;

    const otherActiveZones = Array.from(this.memoryZones.values()).filter(
      (z) => z.active && z.id !== zoneId,
    );
    this.validator.assertNoZoneOverlap(
      {
        id: zoneId,
        code: nextCode,
        areaRules: nextRules,
        active: nextActive,
      },
      otherActiveZones,
    );

    const now = new Date().toISOString();
    const updated: DeliveryZoneRecord = {
      ...existing,
      code: nextCode,
      name: input.name ?? existing.name,
      country_code: input.countryCode ?? existing.country_code,
      area_rules: nextRules,
      active: nextActive,
      updated_at: now,
    };
    this.memoryZones.set(zoneId, updated);

    const rates = Array.from(this.memoryRates.values())
      .filter((r) => r.zone_id === zoneId)
      .map((r) => this.mapRateView(r));
    const newETag = this.computeZoneETag(updated);

    return {
      zone: this.mapZoneView(updated, rates),
      etag: newETag,
    };
  }

  // =========================================================================
  // Admin Delivery Rates Management
  // =========================================================================

  /**
   * POST /admin/delivery-zones/:zoneId/rates
   * Creates a delivery rate for a zone, validating active method uniqueness and zone ETag.
   */
  async createDeliveryRate(
    zoneId: string,
    input: DeliveryRateInput,
    zoneIfMatch: string | undefined,
    authority: EffectiveStaffAuthority,
  ): Promise<{ rate: DeliveryRateView; etag: string }> {
    const zoneRecord = await this.findZoneRecordById(zoneId);
    if (!zoneRecord) {
      throw new DomainException(DOMAIN_ERROR_CODES.NOT_FOUND, {
        message: `Delivery zone with ID '${zoneId}' not found`,
        details: [
          {
            field: 'zoneId',
            code: 'NOT_FOUND',
            message: 'Delivery zone not found',
          },
        ],
      });
    }

    if (zoneIfMatch) {
      const zoneETag = this.computeZoneETag(zoneRecord);
      if (zoneIfMatch !== zoneETag && zoneIfMatch !== '*') {
        throw new DomainException(DOMAIN_ERROR_CODES.EDIT_CONFLICT, {
          message:
            'Zone ETag precondition failed: delivery zone has been modified',
        });
      }
    }

    const rateActive = input.active ?? true;
    const now = new Date().toISOString();
    const rateId = randomUUID();

    if (this.db.isConfigured()) {
      return this.uow.execute(async (ctx) => {
        // Active rate uniqueness per (zone_id, method_code)
        if (rateActive) {
          const duplicateCheck = await ctx.client.query(
            'SELECT id FROM delivery_rates WHERE zone_id = $1 AND method_code = $2 AND active = true',
            [zoneId, input.methodCode],
          );
          if (duplicateCheck.rowCount && duplicateCheck.rowCount > 0) {
            throw new DomainException(DOMAIN_ERROR_CODES.INVALID_TRANSITION, {
              message: `Active delivery rate for method '${input.methodCode}' already exists in zone '${zoneRecord.code}'`,
              details: [
                {
                  field: 'methodCode',
                  code: 'DUPLICATE_ACTIVE_RATE',
                  message:
                    'Only one active rate per method is allowed in a zone',
                },
              ],
            });
          }
        }

        const insertSql = `
          INSERT INTO delivery_rates (
            id, zone_id, method_code, base_minor, per_kg_minor, cod_fee_minor, free_threshold_minor, active, created_at, updated_at
          ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)
          RETURNING *
        `;
        const res = await ctx.client.query<DeliveryRateRecord>(insertSql, [
          rateId,
          zoneId,
          input.methodCode,
          input.baseMinor,
          input.perKgMinor,
          input.codFeeMinor,
          input.freeThresholdMinor ?? null,
          rateActive,
          now,
          now,
        ]);
        const createdRecord = res.rows[0];

        await ctx.recordAudit({
          action: 'delivery_rate.create',
          resourceType: 'delivery_rate',
          resourceIdentity: rateId,
          actorSnapshot: {
            staffId: authority.staffId,
            roleCode: authority.roleCode,
          },
          afterRedacted: {
            zoneId,
            methodCode: createdRecord.method_code,
            baseMinor: String(createdRecord.base_minor),
            active: createdRecord.active,
          },
          correlationId: `rate:${rateId}:${Date.now()}`,
        });

        const etag = this.computeRateETag(createdRecord);
        return {
          rate: this.mapRateView(createdRecord),
          etag,
        };
      });
    }

    // In-memory fallback
    if (rateActive) {
      for (const r of this.memoryRates.values()) {
        if (
          r.zone_id === zoneId &&
          r.method_code === input.methodCode &&
          r.active
        ) {
          throw new DomainException(DOMAIN_ERROR_CODES.INVALID_TRANSITION, {
            message: `Active delivery rate for method '${input.methodCode}' already exists in zone '${zoneRecord.code}'`,
            details: [
              {
                field: 'methodCode',
                code: 'DUPLICATE_ACTIVE_RATE',
                message: 'Only one active rate per method is allowed in a zone',
              },
            ],
          });
        }
      }
    }

    const createdRecord: DeliveryRateRecord = {
      id: rateId,
      zone_id: zoneId,
      method_code: input.methodCode,
      base_minor: input.baseMinor,
      per_kg_minor: input.perKgMinor,
      cod_fee_minor: input.codFeeMinor,
      free_threshold_minor: input.freeThresholdMinor ?? null,
      active: rateActive,
      created_at: now,
      updated_at: now,
    };
    this.memoryRates.set(rateId, createdRecord);

    const etag = this.computeRateETag(createdRecord);
    return {
      rate: this.mapRateView(createdRecord),
      etag,
    };
  }

  /**
   * PATCH /admin/delivery-rates/:rateId
   * Updates delivery rate guarded by If-Match header and active rate uniqueness.
   */
  async updateDeliveryRate(
    rateId: string,
    input: DeliveryRatePatchInput,
    ifMatch: string | undefined,
    authority: EffectiveStaffAuthority,
  ): Promise<{ rate: DeliveryRateView; etag: string }> {
    if (!ifMatch) {
      throw new DomainException(DOMAIN_ERROR_CODES.PRECONDITION_REQUIRED, {
        message: 'If-Match header is required for updating delivery rates',
      });
    }

    if (this.db.isConfigured()) {
      return this.uow.execute(async (ctx) => {
        const lockRes = await ctx.client.query<DeliveryRateRecord>(
          'SELECT * FROM delivery_rates WHERE id = $1 FOR UPDATE',
          [rateId],
        );
        if (!lockRes.rowCount || lockRes.rowCount === 0) {
          throw new DomainException(DOMAIN_ERROR_CODES.NOT_FOUND, {
            message: `Delivery rate with ID '${rateId}' not found`,
            details: [
              {
                field: 'rateId',
                code: 'NOT_FOUND',
                message: 'Delivery rate not found',
              },
            ],
          });
        }
        const existing = lockRes.rows[0];
        const currentETag = this.computeRateETag(existing);
        if (ifMatch !== currentETag && ifMatch !== '*') {
          throw new DomainException(DOMAIN_ERROR_CODES.EDIT_CONFLICT, {
            message:
              'ETag precondition failed: delivery rate has been modified',
          });
        }

        const nextMethod = input.methodCode ?? existing.method_code;
        const nextActive = input.active ?? existing.active;

        if (nextActive) {
          const duplicateCheck = await ctx.client.query(
            'SELECT id FROM delivery_rates WHERE zone_id = $1 AND method_code = $2 AND active = true AND id <> $3',
            [existing.zone_id, nextMethod, rateId],
          );
          if (duplicateCheck.rowCount && duplicateCheck.rowCount > 0) {
            throw new DomainException(DOMAIN_ERROR_CODES.INVALID_TRANSITION, {
              message: `Active delivery rate for method '${nextMethod}' already exists in this zone`,
              details: [
                {
                  field: 'methodCode',
                  code: 'DUPLICATE_ACTIVE_RATE',
                  message:
                    'Only one active rate per method is allowed in a zone',
                },
              ],
            });
          }
        }

        const nextBase = input.baseMinor ?? existing.base_minor;
        const nextPerKg = input.perKgMinor ?? existing.per_kg_minor;
        const nextCod = input.codFeeMinor ?? existing.cod_fee_minor;
        const nextFree =
          input.freeThresholdMinor !== undefined
            ? input.freeThresholdMinor
            : existing.free_threshold_minor;

        const now = new Date().toISOString();
        const updateSql = `
          UPDATE delivery_rates
          SET method_code = $1, base_minor = $2, per_kg_minor = $3, cod_fee_minor = $4, free_threshold_minor = $5, active = $6, updated_at = $7
          WHERE id = $8
          RETURNING *
        `;
        const updateRes = await ctx.client.query<DeliveryRateRecord>(
          updateSql,
          [
            nextMethod,
            nextBase,
            nextPerKg,
            nextCod,
            nextFree,
            nextActive,
            now,
            rateId,
          ],
        );
        const updated = updateRes.rows[0];

        await ctx.recordAudit({
          action: 'delivery_rate.update',
          resourceType: 'delivery_rate',
          resourceIdentity: rateId,
          actorSnapshot: {
            staffId: authority.staffId,
            roleCode: authority.roleCode,
          },
          beforeRedacted: {
            methodCode: existing.method_code,
            baseMinor: String(existing.base_minor),
            active: existing.active,
          },
          afterRedacted: {
            methodCode: updated.method_code,
            baseMinor: String(updated.base_minor),
            active: updated.active,
          },
          correlationId: `rate:${rateId}:${Date.now()}`,
        });

        const newETag = this.computeRateETag(updated);
        return {
          rate: this.mapRateView(updated),
          etag: newETag,
        };
      });
    }

    // In-memory fallback
    const existing = this.memoryRates.get(rateId);
    if (!existing) {
      throw new DomainException(DOMAIN_ERROR_CODES.NOT_FOUND, {
        message: `Delivery rate with ID '${rateId}' not found`,
        details: [
          {
            field: 'rateId',
            code: 'NOT_FOUND',
            message: 'Delivery rate not found',
          },
        ],
      });
    }

    const currentETag = this.computeRateETag(existing);
    if (ifMatch !== currentETag && ifMatch !== '*') {
      throw new DomainException(DOMAIN_ERROR_CODES.EDIT_CONFLICT, {
        message: 'ETag precondition failed: delivery rate has been modified',
      });
    }

    const nextMethod = input.methodCode ?? existing.method_code;
    const nextActive = input.active ?? existing.active;

    if (nextActive) {
      for (const r of this.memoryRates.values()) {
        if (
          r.id !== rateId &&
          r.zone_id === existing.zone_id &&
          r.method_code === nextMethod &&
          r.active
        ) {
          throw new DomainException(DOMAIN_ERROR_CODES.INVALID_TRANSITION, {
            message: `Active delivery rate for method '${nextMethod}' already exists in this zone`,
            details: [
              {
                field: 'methodCode',
                code: 'DUPLICATE_ACTIVE_RATE',
                message: 'Only one active rate per method is allowed in a zone',
              },
            ],
          });
        }
      }
    }

    const now = new Date().toISOString();
    const updated: DeliveryRateRecord = {
      ...existing,
      method_code: nextMethod,
      base_minor: input.baseMinor ?? existing.base_minor,
      per_kg_minor: input.perKgMinor ?? existing.per_kg_minor,
      cod_fee_minor: input.codFeeMinor ?? existing.cod_fee_minor,
      free_threshold_minor:
        input.freeThresholdMinor !== undefined
          ? input.freeThresholdMinor
          : existing.free_threshold_minor,
      active: nextActive,
      updated_at: now,
    };
    this.memoryRates.set(rateId, updated);

    const newETag = this.computeRateETag(updated);
    return {
      rate: this.mapRateView(updated),
      etag: newETag,
    };
  }

  // =========================================================================
  // Internal Helpers & Query Resolvers
  // =========================================================================

  private async getAllActiveZones(): Promise<DeliveryZoneRecord[]> {
    if (this.db.isConfigured()) {
      const res = await this.db.query<DeliveryZoneRecord>(
        'SELECT * FROM delivery_zones WHERE active = true ORDER BY created_at ASC',
      );
      return res.rows;
    }
    return Array.from(this.memoryZones.values()).filter((z) => z.active);
  }

  private async findZoneRecordById(
    zoneId: string,
  ): Promise<DeliveryZoneRecord | null> {
    if (this.db.isConfigured()) {
      const res = await this.db.query<DeliveryZoneRecord>(
        'SELECT * FROM delivery_zones WHERE id = $1',
        [zoneId],
      );
      return res.rowCount && res.rowCount > 0 ? res.rows[0] : null;
    }
    return this.memoryZones.get(zoneId) ?? null;
  }

  private async getRatesForZone(zoneId: string): Promise<DeliveryRateRecord[]> {
    if (this.db.isConfigured()) {
      const res = await this.db.query<DeliveryRateRecord>(
        'SELECT * FROM delivery_rates WHERE zone_id = $1 ORDER BY created_at ASC',
        [zoneId],
      );
      return res.rows;
    }
    return Array.from(this.memoryRates.values()).filter(
      (r) => r.zone_id === zoneId,
    );
  }

  private async getActiveRatesForZone(
    zoneId: string,
  ): Promise<DeliveryRateRecord[]> {
    if (this.db.isConfigured()) {
      const res = await this.db.query<DeliveryRateRecord>(
        'SELECT * FROM delivery_rates WHERE zone_id = $1 AND active = true ORDER BY created_at ASC',
        [zoneId],
      );
      return res.rows;
    }
    return Array.from(this.memoryRates.values()).filter(
      (r) => r.zone_id === zoneId && r.active,
    );
  }

  private async getVariantsByIds(
    variantIds: string[],
  ): Promise<Map<string, { weightGrams: number | null; priceMinor: number }>> {
    const map = new Map<
      string,
      { weightGrams: number | null; priceMinor: number }
    >();

    if (this.db.isConfigured()) {
      const res = await this.db.query<{
        id: string;
        weight_grams: number | null;
        price_minor: string | number;
      }>(
        'SELECT id, weight_grams, price_minor FROM variants WHERE id = ANY($1)',
        [variantIds],
      );
      for (const row of res.rows) {
        map.set(row.id, {
          weightGrams:
            row.weight_grams !== null && row.weight_grams !== undefined
              ? Number(row.weight_grams)
              : null,
          priceMinor: Number(row.price_minor),
        });
      }
      return map;
    }

    for (const id of variantIds) {
      const v = this.memoryVariants.get(id);
      if (v) {
        map.set(id, v);
      }
    }
    return map;
  }
}
