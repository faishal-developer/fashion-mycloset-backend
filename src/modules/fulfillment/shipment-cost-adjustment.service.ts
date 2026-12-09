import { Injectable, Logger } from '@nestjs/common';
import { randomUUID, createHash } from 'node:crypto';
import { DatabaseService } from '../platform/database/database.service.js';
import { UnitOfWorkService } from '../platform/command/unit-of-work.service.js';
import { ETagService } from '../platform/concurrency/etag.service.js';
import { CursorService } from '../platform/pagination/cursor.service.js';
import { DomainException } from '../platform/errors/domain-exception.js';
import { DOMAIN_ERROR_CODES } from '../platform/errors/error-catalog.js';
import { ShipmentBookingService } from './shipment-booking.service.js';
import type { EffectiveStaffAuthority } from '../identity/identity.types.js';
import type { Page } from '../platform/pagination/cursor.types.js';
import type { ShipmentRecord } from './shipment.types.js';
import type {
  ShipmentCostAdjustmentRecord,
  ShipmentCostAdjustmentInput,
  ShipmentCostAdjustmentView,
  ShipmentCostAdjustmentListQuery,
  RecordCostAdjustmentResult,
} from './shipment-cost-adjustment.types.js';

const MAX_BIGINT_64 = 9223372036854775807n;

@Injectable()
export class ShipmentCostAdjustmentService {
  private readonly logger = new Logger(ShipmentCostAdjustmentService.name);

  // In-memory fallback stores for testing & disconnected operation
  private readonly memoryAdjustments = new Map<string, ShipmentCostAdjustmentRecord[]>(); // shipmentId -> records
  private readonly memoryKeys = new Map<string, ShipmentCostAdjustmentRecord>(); // operationKey -> record

  constructor(
    private readonly db: DatabaseService,
    private readonly uow: UnitOfWorkService,
    private readonly etagService: ETagService,
    private readonly cursorService: CursorService,
    private readonly bookingService: ShipmentBookingService,
  ) { }

  /**
   * Clears in-memory stores (used in test setups).
   */
  clearMemoryStore(): void {
    this.memoryAdjustments.clear();
    this.memoryKeys.clear();
  }

  /**
   * Seeds in-memory adjustment (used in tests).
   */
  seedMemoryAdjustment(record: ShipmentCostAdjustmentRecord): void {
    const list = this.memoryAdjustments.get(record.shipment_id) ?? [];
    list.push({ ...record });
    this.memoryAdjustments.set(record.shipment_id, list);
    this.memoryKeys.set(record.operation_key, { ...record });
    this.bookingService.recordMemoryAdjustment(record.shipment_id, record.delta_minor);
  }

  /**
   * Gets in-memory adjustments for a shipment.
   */
  getMemoryAdjustments(shipmentId: string): ShipmentCostAdjustmentRecord[] {
    return this.memoryAdjustments.get(shipmentId) ?? [];
  }

  /**
   * Computes the cumulative effective delivery cost minor string for a shipment.
   */
  async computeEffectiveDeliveryCostMinor(
    shipmentId: string,
    baseDeliveryCostMinor: string,
    client?: any,
  ): Promise<string> {
    const baseCost = BigInt(baseDeliveryCostMinor);
    if (this.db.isConfigured()) {
      const queryRunner = client ?? this.db;
      const res = await queryRunner.query(
        `SELECT COALESCE(SUM(delta_minor), 0) AS total_delta
         FROM shipment_cost_adjustments
         WHERE shipment_id = $1;`,
        [shipmentId],
      );
      const totalDelta = BigInt(res.rows[0]?.total_delta ?? '0');
      return (baseCost + totalDelta).toString(10);
    }

    const adjustments = this.memoryAdjustments.get(shipmentId) ?? [];
    let totalDelta = 0n;
    for (const adj of adjustments) {
      totalDelta += BigInt(adj.delta_minor);
    }
    return (baseCost + totalDelta).toString(10);
  }

  /**
   * POST /api/v1/admin/shipments/:shipmentId/cost-adjustments
   * Appends an immutable signed cost adjustment to an already posted shipment.
   * Enforces ADR-007 idempotency, ETag validation, and effective cost conservation (>= 0).
   */
  async recordCostAdjustment(
    shipmentId: string,
    ifMatch: string,
    idempotencyKey: string,
    input: ShipmentCostAdjustmentInput,
    staffAuthority: EffectiveStaffAuthority,
  ): Promise<RecordCostAdjustmentResult> {
    if (this.db.isConfigured()) {
      return this.recordCostAdjustmentInDatabase(
        shipmentId,
        ifMatch,
        idempotencyKey,
        input,
        staffAuthority,
      );
    }

    return this.recordCostAdjustmentInMemory(
      shipmentId,
      ifMatch,
      idempotencyKey,
      input,
      staffAuthority,
    );
  }

  /**
   * GET /api/v1/admin/shipments/:shipmentId/cost-adjustments
   * Keyset paginated history of shipment cost adjustments.
   */
  async listCostAdjustments(
    shipmentId: string,
    query: ShipmentCostAdjustmentListQuery,
    staffAuthority: EffectiveStaffAuthority,
  ): Promise<Page<ShipmentCostAdjustmentView>> {
    if (this.db.isConfigured()) {
      return this.listCostAdjustmentsFromDatabase(
        shipmentId,
        query,
        staffAuthority,
      );
    }

    return this.listCostAdjustmentsFromMemory(
      shipmentId,
      query,
      staffAuthority,
    );
  }

  // =========================================================================
  // Database Implementation
  // =========================================================================

  private async recordCostAdjustmentInDatabase(
    shipmentId: string,
    ifMatch: string,
    idempotencyKey: string,
    input: ShipmentCostAdjustmentInput,
    staffAuthority: EffectiveStaffAuthority,
  ): Promise<RecordCostAdjustmentResult> {
    // 1. Idempotency replay check
    const existingKeyCheck = await this.db.query(
      `SELECT * FROM shipment_cost_adjustments WHERE operation_key = $1;`,
      [idempotencyKey],
    );

    if (existingKeyCheck.rowCount && existingKeyCheck.rowCount > 0) {
      const existing = existingKeyCheck.rows[0] as ShipmentCostAdjustmentRecord;
      if (
        existing.shipment_id === shipmentId &&
        BigInt(existing.delta_minor) === BigInt(input.deltaMinor) &&
        existing.reason === input.reason
      ) {
        // Idempotent replay: return existing view and current shipment ETag
        const shipmentRes = await this.db.query(
          `SELECT * FROM shipments WHERE id = $1;`,
          [shipmentId],
        );
        const shipment = shipmentRes.rows[0] as ShipmentRecord;
        const currentEtag = this.bookingService.computeShipmentETag(shipment);
        const effectiveCost = await this.computeEffectiveDeliveryCostMinor(
          shipment.id,
          shipment.delivery_cost_minor,
        );

        return {
          isReplay: true,
          adjustment: this.toView(existing),
          etag: currentEtag,
          effectiveDeliveryCostMinor: effectiveCost,
        };
      }

      // Idempotency conflict
      throw new DomainException(DOMAIN_ERROR_CODES.IDEMPOTENCY_CONFLICT, {
        message:
          'A shipment cost adjustment already exists for this idempotency key with different parameters.',
        details: [
          {
            field: 'idempotency-key',
            code: 'IDEMPOTENCY_CONFLICT',
            message:
              'Cannot reuse idempotency key with different adjustment parameters or different shipment.',
          },
        ],
      });
    }

    // 2. Execute within transactional Unit of Work
    return this.uow.execute(async (ctx) => {
      const client = ctx.client;

      // Lock shipment row
      const shipmentRes = await client.query(
        `SELECT * FROM shipments WHERE id = $1 FOR UPDATE;`,
        [shipmentId],
      );

      if (!shipmentRes.rowCount || shipmentRes.rowCount === 0) {
        throw new DomainException(DOMAIN_ERROR_CODES.NOT_FOUND, {
          message: `Shipment not found with id: ${shipmentId}`,
          details: [{ field: 'shipmentId', code: 'NOT_FOUND', message: 'Shipment not found' }],
        });
      }

      const shipment = shipmentRes.rows[0] as ShipmentRecord;

      // Validate delivery_cost_posted_at
      if (shipment.delivery_cost_posted_at === null) {
        throw new DomainException(DOMAIN_ERROR_CODES.DELIVERY_COST_NOT_POSTED, {
          message:
            'Shipment delivery cost has not been posted yet. Cost adjustments can only be appended after first dispatch.',
          details: [
            {
              field: 'deliveryCostPostedAt',
              code: 'DELIVERY_COST_NOT_POSTED',
              message: 'Shipment delivery cost has not been posted yet.',
            },
          ],
        });
      }

      // Validate If-Match against current shipment state
      const currentShipmentETag = this.bookingService.computeShipmentETag(shipment);
      this.etagService.validateIfMatch(ifMatch, currentShipmentETag);

      // Validate cumulative effective cost conservation and overflow
      const sumRes = await client.query(
        `SELECT COALESCE(SUM(delta_minor), 0) AS total_delta
         FROM shipment_cost_adjustments
         WHERE shipment_id = $1;`,
        [shipmentId],
      );
      const existingTotalDelta = BigInt(sumRes.rows[0]?.total_delta ?? '0');
      const basePostedCost = BigInt(shipment.delivery_cost_minor);
      const newDelta = BigInt(input.deltaMinor);
      const newEffectiveCost = basePostedCost + existingTotalDelta + newDelta;

      if (newEffectiveCost < 0n) {
        throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
          message:
            'Cumulative effective delivery cost cannot be negative after applying adjustment.',
          details: [
            {
              field: 'deltaMinor',
              code: 'NEGATIVE_EFFECTIVE_COST',
              message: `Cumulative effective cost would be ${newEffectiveCost}, which is negative.`,
            },
          ],
        });
      }

      if (newEffectiveCost > MAX_BIGINT_64) {
        throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
          message: 'Cumulative effective delivery cost exceeds maximum allowed value.',
          details: [
            {
              field: 'deltaMinor',
              code: 'OVERFLOW',
              message: 'Effective cost overflows signed 64-bit bounds.',
            },
          ],
        });
      }

      const newAdjustmentId = randomUUID();
      const nowIso = new Date().toISOString();

      // Insert immutable adjustment
      const insertRes = await client.query(
        `INSERT INTO shipment_cost_adjustments (
           id, shipment_id, actor_staff_id, operation_key, delta_minor, reason, posted_at, created_at
         ) VALUES (
           $1, $2, $3, $4, $5, $6, NOW(), NOW()
         ) RETURNING *;`,
        [
          newAdjustmentId,
          shipmentId,
          staffAuthority.staffId,
          idempotencyKey,
          input.deltaMinor,
          input.reason,
        ],
      );

      const createdAdjustment = insertRes.rows[0] as ShipmentCostAdjustmentRecord;

      // Update parent shipment updated_at atomically to advance its ETag
      const updatedShipmentRes = await client.query(
        `UPDATE shipments
         SET updated_at = NOW()
         WHERE id = $1
         RETURNING *;`,
        [shipmentId],
      );

      const updatedShipment = updatedShipmentRes.rows[0] as ShipmentRecord;
      const nextShipmentETag = this.bookingService.computeShipmentETag(updatedShipment);

      // Record audit log
      const requestHash = createHash('sha256')
        .update(JSON.stringify({ shipmentId, input, idempotencyKey }))
        .digest('hex');

      ctx.recordAudit({
        correlationId: idempotencyKey || randomUUID(),
        actorSnapshot: {
          type: 'staff',
          id: staffAuthority.staffId || 'system-staff',
          role: staffAuthority.roleCode || 'admin',
        },
        action: 'shipment.cost_adjustment',
        resourceType: 'shipment',
        resourceIdentity: shipmentId,
        beforeRedacted: {
          effectiveDeliveryCostMinor: (basePostedCost + existingTotalDelta).toString(10),
          updatedAt: shipment.updated_at,
        },
        afterRedacted: {
          effectiveDeliveryCostMinor: newEffectiveCost.toString(10),
          adjustmentId: newAdjustmentId,
          deltaMinor: input.deltaMinor,
          reason: input.reason,
          operationKey: idempotencyKey,
          updatedAt: updatedShipment.updated_at,
        },
      });

      return {
        isReplay: false,
        adjustment: this.toView(createdAdjustment),
        etag: nextShipmentETag,
        effectiveDeliveryCostMinor: newEffectiveCost.toString(10),
      };
    });
  }

  private async listCostAdjustmentsFromDatabase(
    shipmentId: string,
    query: ShipmentCostAdjustmentListQuery,
    staffAuthority: EffectiveStaffAuthority,
  ): Promise<Page<ShipmentCostAdjustmentView>> {
    // 1. Verify shipment exists
    const shipmentCheck = await this.db.query(
      `SELECT id FROM shipments WHERE id = $1;`,
      [shipmentId],
    );
    if (!shipmentCheck.rowCount || shipmentCheck.rowCount === 0) {
      throw new DomainException(DOMAIN_ERROR_CODES.NOT_FOUND, {
        message: `Shipment not found with id: ${shipmentId}`,
      });
    }

    const limit = query.limit ?? 20;
    const sortOrder = query.sortOrder ?? 'asc';
    const params: any[] = [shipmentId];

    let cursorFilter = '';
    if (query.cursor) {
      const decoded = this.cursorService.decodeAndValidateCursor(query.cursor, {
        sort: `posted_at:${sortOrder}`,
      });
      const targetTime = decoded.lastValue as string;
      const targetId = decoded.lastId;

      if (sortOrder === 'desc') {
        params.push(targetTime, targetId);
        cursorFilter = ` AND (posted_at, id) < ($${params.length - 1}, $${params.length})`;
      } else {
        params.push(targetTime, targetId);
        cursorFilter = ` AND (posted_at, id) > ($${params.length - 1}, $${params.length})`;
      }
    }

    params.push(limit + 1);
    const sql = `
      SELECT *
      FROM shipment_cost_adjustments
      WHERE shipment_id = $1
      ${cursorFilter}
      ORDER BY posted_at ${sortOrder.toUpperCase()}, id ${sortOrder.toUpperCase()}
      LIMIT $${params.length};
    `;

    const res = await this.db.query<ShipmentCostAdjustmentRecord>(sql, params);
    const hasMore = res.rows.length > limit;
    const records = hasMore ? res.rows.slice(0, limit) : res.rows;
    const views = records.map((r) => this.toView(r));

    let nextCursor: string | null = null;
    if (hasMore && records.length > 0) {
      const lastRecord = records[records.length - 1];
      const lastValue = new Date(lastRecord.posted_at).toISOString();
      nextCursor = this.cursorService.encodeCursor({
        sort: `posted_at:${sortOrder}`,
        lastValue,
        lastId: lastRecord.id,
      });
    }

    return {
      data: views,
      meta: {
        pagination: {
          limit,
          hasMore,
          nextCursor,
        },
      },
    };
  }

  // =========================================================================
  // In-Memory Implementation
  // =========================================================================

  private async recordCostAdjustmentInMemory(
    shipmentId: string,
    ifMatch: string,
    idempotencyKey: string,
    input: ShipmentCostAdjustmentInput,
    staffAuthority: EffectiveStaffAuthority,
  ): Promise<RecordCostAdjustmentResult> {
    // 1. Idempotency Check
    const existing = this.memoryKeys.get(idempotencyKey);
    if (existing) {
      if (
        existing.shipment_id === shipmentId &&
        BigInt(existing.delta_minor) === BigInt(input.deltaMinor) &&
        existing.reason === input.reason
      ) {
        const shipment = this.bookingService.getMemoryShipment(shipmentId);
        if (!shipment) {
          throw new DomainException(DOMAIN_ERROR_CODES.NOT_FOUND, {
            message: `Shipment not found with id: ${shipmentId}`,
          });
        }
        const currentEtag = this.bookingService.computeShipmentETag(shipment);
        const effectiveCost = await this.computeEffectiveDeliveryCostMinor(
          shipment.id,
          shipment.delivery_cost_minor,
        );

        return {
          isReplay: true,
          adjustment: this.toView(existing),
          etag: currentEtag,
          effectiveDeliveryCostMinor: effectiveCost,
        };
      }

      // Conflict
      throw new DomainException(DOMAIN_ERROR_CODES.IDEMPOTENCY_CONFLICT, {
        message:
          'A shipment cost adjustment already exists for this idempotency key with different parameters.',
        details: [
          {
            field: 'idempotency-key',
            code: 'IDEMPOTENCY_CONFLICT',
            message:
              'Cannot reuse idempotency key with different adjustment parameters or different shipment.',
          },
        ],
      });
    }

    // 2. Fetch Shipment
    const shipment = this.bookingService.getMemoryShipment(shipmentId);
    if (!shipment) {
      throw new DomainException(DOMAIN_ERROR_CODES.NOT_FOUND, {
        message: `Shipment not found with id: ${shipmentId}`,
        details: [{ field: 'shipmentId', code: 'NOT_FOUND', message: 'Shipment not found' }],
      });
    }

    // 3. Validate delivery_cost_posted_at
    if (shipment.delivery_cost_posted_at === null) {
      throw new DomainException(DOMAIN_ERROR_CODES.DELIVERY_COST_NOT_POSTED, {
        message:
          'Shipment delivery cost has not been posted yet. Cost adjustments can only be appended after first dispatch.',
        details: [
          {
            field: 'deliveryCostPostedAt',
            code: 'DELIVERY_COST_NOT_POSTED',
            message: 'Shipment delivery cost has not been posted yet.',
          },
        ],
      });
    }

    // 4. Validate If-Match
    const currentShipmentETag = this.bookingService.computeShipmentETag(shipment);
    this.etagService.validateIfMatch(ifMatch, currentShipmentETag);

    // 5. Cumulative Conservation and Overflow Checks
    const existingAdjustments = this.memoryAdjustments.get(shipmentId) ?? [];
    let existingTotalDelta = 0n;
    for (const adj of existingAdjustments) {
      existingTotalDelta += BigInt(adj.delta_minor);
    }

    const basePostedCost = BigInt(shipment.delivery_cost_minor);
    const newDelta = BigInt(input.deltaMinor);
    const newEffectiveCost = basePostedCost + existingTotalDelta + newDelta;

    if (newEffectiveCost < 0n) {
      throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
        message:
          'Cumulative effective delivery cost cannot be negative after applying adjustment.',
        details: [
          {
            field: 'deltaMinor',
            code: 'NEGATIVE_EFFECTIVE_COST',
            message: `Cumulative effective cost would be ${newEffectiveCost}, which is negative.`,
          },
        ],
      });
    }

    if (newEffectiveCost > MAX_BIGINT_64) {
      throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
        message: 'Cumulative effective delivery cost exceeds maximum allowed value.',
        details: [
          {
            field: 'deltaMinor',
            code: 'OVERFLOW',
            message: 'Effective cost overflows signed 64-bit bounds.',
          },
        ],
      });
    }

    const nowIso = new Date().toISOString();
    const newRecord: ShipmentCostAdjustmentRecord = {
      id: randomUUID(),
      shipment_id: shipmentId,
      actor_staff_id: staffAuthority.staffId || 'system-staff',
      operation_key: idempotencyKey,
      delta_minor: input.deltaMinor,
      reason: input.reason,
      posted_at: nowIso,
      created_at: nowIso,
    };

    // Append to memory
    existingAdjustments.push(newRecord);
    this.memoryAdjustments.set(shipmentId, existingAdjustments);
    this.memoryKeys.set(idempotencyKey, newRecord);
    this.bookingService.recordMemoryAdjustment(shipmentId, input.deltaMinor);

    // Update parent shipment updated_at
    shipment.updated_at = nowIso;
    const nextShipmentETag = this.bookingService.computeShipmentETag(shipment);

    return {
      isReplay: false,
      adjustment: this.toView(newRecord),
      etag: nextShipmentETag,
      effectiveDeliveryCostMinor: newEffectiveCost.toString(10),
    };
  }

  private async listCostAdjustmentsFromMemory(
    shipmentId: string,
    query: ShipmentCostAdjustmentListQuery,
    staffAuthority: EffectiveStaffAuthority,
  ): Promise<Page<ShipmentCostAdjustmentView>> {
    const shipment = this.bookingService.getMemoryShipment(shipmentId);
    if (!shipment) {
      throw new DomainException(DOMAIN_ERROR_CODES.NOT_FOUND, {
        message: `Shipment not found with id: ${shipmentId}`,
      });
    }

    const adjustments = this.memoryAdjustments.get(shipmentId) ?? [];
    const sortOrder = query.sortOrder ?? 'asc';
    const limit = query.limit ?? 20;

    const sorted = [...adjustments].sort((a, b) => {
      const tA = new Date(a.posted_at).getTime();
      const tB = new Date(b.posted_at).getTime();
      if (tA !== tB) {
        return sortOrder === 'desc' ? tB - tA : tA - tB;
      }
      return sortOrder === 'desc'
        ? b.id.localeCompare(a.id)
        : a.id.localeCompare(b.id);
    });

    let filtered = sorted;
    if (query.cursor) {
      const decoded = this.cursorService.decodeAndValidateCursor(query.cursor, {
        sort: `posted_at:${sortOrder}`,
      });

      const targetTime = new Date(decoded.lastValue as string).getTime();
      const targetId = decoded.lastId;

      filtered = sorted.filter((e) => {
        const eTime = new Date(e.posted_at).getTime();
        if (sortOrder === 'desc') {
          if (eTime < targetTime) return true;
          if (eTime === targetTime) return e.id.localeCompare(targetId) < 0;
          return false;
        } else {
          if (eTime > targetTime) return true;
          if (eTime === targetTime) return e.id.localeCompare(targetId) > 0;
          return false;
        }
      });
    }

    const hasMore = filtered.length > limit;
    const paged = hasMore ? filtered.slice(0, limit) : filtered;
    const views = paged.map((r) => this.toView(r));

    let nextCursor: string | null = null;
    if (hasMore && paged.length > 0) {
      const lastItem = paged[paged.length - 1];
      const lastValue = new Date(lastItem.posted_at).toISOString();
      nextCursor = this.cursorService.encodeCursor({
        sort: `posted_at:${sortOrder}`,
        lastValue,
        lastId: lastItem.id,
      });
    }

    return {
      data: views,
      meta: {
        pagination: {
          limit,
          hasMore,
          nextCursor,
        },
      },
    };
  }

  // =========================================================================
  // View Mapper
  // =========================================================================

  private toView(record: ShipmentCostAdjustmentRecord): ShipmentCostAdjustmentView {
    return {
      id: record.id,
      shipmentId: record.shipment_id,
      actorStaffId: record.actor_staff_id,
      operationKey: record.operation_key,
      deltaMinor: record.delta_minor,
      reason: record.reason,
      postedAt: new Date(record.posted_at).toISOString(),
      createdAt: new Date(record.created_at).toISOString(),
    };
  }
}
