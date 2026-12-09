import { Injectable, Logger } from '@nestjs/common';
import { randomUUID, createHash } from 'node:crypto';
import type { PoolClient } from 'pg';
import { DatabaseService } from '../platform/database/database.service.js';
import { UnitOfWorkService } from '../platform/command/unit-of-work.service.js';
import { ETagService } from '../platform/concurrency/etag.service.js';
import { CursorService } from '../platform/pagination/cursor.service.js';
import { DomainException } from '../platform/errors/domain-exception.js';
import { DOMAIN_ERROR_CODES } from '../platform/errors/error-catalog.js';
import { canonicalizeJson } from '../platform/command/canonical-digest.util.js';
import { ShipmentBookingService } from '../fulfillment/shipment-booking.service.js';
import { PaymentsService } from './payments.service.js';
import type { EffectiveStaffAuthority } from '../identity/identity.types.js';
import type { Page } from '../platform/pagination/cursor.types.js';
import type {
  SettlementRecord,
  SettlementAllocationRecord,
  SettlementInput,
  SettlementAllocationInput,
  ReplaceAllocationsInput,
  SettlementListQuery,
  SettlementView,
  SettlementAllocationView,
  SettlementUnmatchedTotals,
  SettlementCreationResult,
  SettlementReplaceAllocationsResult,
} from './settlements.types.js';

interface SettlementIdempotencyEntry {
  hash: string;
  result: SettlementCreationResult;
}

@Injectable()
export class SettlementsService {
  private readonly logger = new Logger(SettlementsService.name);

  // In-Memory Simulation state for testing & fallback
  private readonly memorySettlements = new Map<string, SettlementRecord>();
  private readonly memoryAllocations = new Map<string, SettlementAllocationRecord[]>();
  private readonly idempotencyStore = new Map<string, SettlementIdempotencyEntry>();

  constructor(
    private readonly db: DatabaseService,
    private readonly uow: UnitOfWorkService,
    private readonly etagService: ETagService,
    private readonly cursorService: CursorService,
    private readonly paymentsService: PaymentsService,
    private readonly bookingService: ShipmentBookingService,
  ) { }

  clearMemoryStore(): void {
    this.memorySettlements.clear();
    this.memoryAllocations.clear();
    this.idempotencyStore.clear();
  }

  clearMemory(): void {
    this.clearMemoryStore();
  }

  getMemorySettlements(): SettlementRecord[] {
    return Array.from(this.memorySettlements.values());
  }

  getMemoryAllocations(settlementId: string): SettlementAllocationRecord[] {
    return this.memoryAllocations.get(settlementId) ?? [];
  }

  computeSettlementETag(settlement: SettlementRecord): string {
    const updatedAtIso = new Date(settlement.updated_at ?? settlement.created_at).toISOString();
    return this.etagService.computeStateETag('settlement', settlement.id, {
      id: settlement.id,
      status: settlement.status,
      netMinor: settlement.net_minor.toString(),
      updatedAt: updatedAtIso,
    });
  }

  // ---------------------------------------------------------------------------
  // PUBLIC DISPATCH METHODS
  // ---------------------------------------------------------------------------

  async createSettlement(
    input: SettlementInput,
    idempotencyKey?: string,
    staff?: EffectiveStaffAuthority,
  ): Promise<SettlementCreationResult> {
    if (this.db.isConfigured()) {
      return this.createSettlementDb(input, idempotencyKey, staff);
    }
    return this.createSettlementMemory(input, idempotencyKey, staff);
  }

  async getSettlementById(
    settlementId: string,
  ): Promise<{ settlementView: SettlementView; settlementETag: string }> {
    if (this.db.isConfigured()) {
      return this.getSettlementByIdDb(settlementId);
    }
    return this.getSettlementByIdMemory(settlementId);
  }

  async listSettlements(
    query: SettlementListQuery,
  ): Promise<Page<SettlementView>> {
    const limit = query.limit ?? 20;
    if (this.db.isConfigured()) {
      return this.listSettlementsDb(query, limit);
    }
    return this.listSettlementsMemory(query, limit);
  }

  async replaceAllocations(
    settlementId: string,
    ifMatch: string,
    input: ReplaceAllocationsInput,
    staff: EffectiveStaffAuthority,
  ): Promise<SettlementReplaceAllocationsResult> {
    if (this.db.isConfigured()) {
      return this.replaceAllocationsDb(settlementId, ifMatch, input, staff);
    }
    return this.replaceAllocationsMemory(settlementId, ifMatch, input, staff);
  }

  // ---------------------------------------------------------------------------
  // IN-MEMORY ENGINE
  // ---------------------------------------------------------------------------

  private createSettlementMemory(
    input: SettlementInput,
    idempotencyKey?: string,
    staff?: EffectiveStaffAuthority,
  ): SettlementCreationResult {
    const payloadHash = createHash('sha256')
      .update(canonicalizeJson(input))
      .digest('hex');

    // 1. Check ADR-007 Idempotency-Key
    if (idempotencyKey && staff) {
      const scopeKey = `${staff.staffId}:settlement.create:${idempotencyKey}`;
      const existingEntry = this.idempotencyStore.get(scopeKey);
      if (existingEntry) {
        if (existingEntry.hash === payloadHash) {
          return {
            ...existingEntry.result,
            isReplay: true,
          };
        }
        throw new DomainException(DOMAIN_ERROR_CODES.IDEMPOTENCY_CONFLICT, {
          message: `Idempotency-Key '${idempotencyKey}' was previously used with a different payload.`,
        });
      }
    }

    // 2. Check Natural Key: (provider, merchant_account, external_reference)
    const existingSettlement = Array.from(this.memorySettlements.values()).find(
      (s) =>
        s.provider === input.provider &&
        s.merchant_account === input.merchantAccount &&
        s.external_reference === input.externalReference,
    );

    if (existingSettlement) {
      // Check if immutable input matches identically
      const isIdentical =
        existingSettlement.gross_minor.toString() === input.grossMinor &&
        existingSettlement.fees_minor.toString() === input.feesMinor &&
        existingSettlement.adjustments_minor.toString() === input.adjustmentsMinor &&
        existingSettlement.net_minor.toString() === input.netMinor &&
        existingSettlement.currency === (input.currency ?? 'BDT');

      if (isIdentical) {
        const allocations = this.memoryAllocations.get(existingSettlement.id) ?? [];
        const view = this.mapToSettlementView(existingSettlement, allocations);
        const etag = this.computeSettlementETag(existingSettlement);
        return {
          settlementView: view,
          settlementETag: etag,
          isReplay: true,
        };
      }

      throw new DomainException(DOMAIN_ERROR_CODES.IDEMPOTENCY_CONFLICT, {
        message: `Settlement natural reference '${input.externalReference}' already exists for provider '${input.provider}' with different amounts.`,
      });
    }

    // 3. Create new settlement record
    const settlementId = randomUUID();
    const now = new Date();
    const newRecord: SettlementRecord = {
      id: settlementId,
      provider: input.provider,
      merchant_account: input.merchantAccount,
      external_reference: input.externalReference,
      currency: input.currency ?? 'BDT',
      gross_minor: BigInt(input.grossMinor),
      fees_minor: BigInt(input.feesMinor),
      adjustments_minor: BigInt(input.adjustmentsMinor),
      net_minor: BigInt(input.netMinor),
      settled_at: new Date(input.settledAt),
      status: 'imported',
      created_at: now,
      updated_at: now,
    };

    this.memorySettlements.set(settlementId, newRecord);
    this.memoryAllocations.set(settlementId, []);

    const view = this.mapToSettlementView(newRecord, []);
    const etag = this.computeSettlementETag(newRecord);

    const result: SettlementCreationResult = {
      settlementView: view,
      settlementETag: etag,
      isReplay: false,
    };

    if (idempotencyKey && staff) {
      const scopeKey = `${staff.staffId}:settlement.create:${idempotencyKey}`;
      this.idempotencyStore.set(scopeKey, {
        hash: payloadHash,
        result,
      });
    }

    return result;
  }

  private getSettlementByIdMemory(
    settlementId: string,
  ): { settlementView: SettlementView; settlementETag: string } {
    const settlement = this.memorySettlements.get(settlementId);
    if (!settlement) {
      throw new DomainException(DOMAIN_ERROR_CODES.RESOURCE_NOT_FOUND, {
        message: `Settlement '${settlementId}' not found.`,
      });
    }

    const allocations = this.memoryAllocations.get(settlementId) ?? [];
    return {
      settlementView: this.mapToSettlementView(settlement, allocations),
      settlementETag: this.computeSettlementETag(settlement),
    };
  }

  private listSettlementsMemory(
    query: SettlementListQuery,
    limit: number,
  ): Page<SettlementView> {
    let settlements = Array.from(this.memorySettlements.values());

    if (query.status) {
      settlements = settlements.filter((s) => s.status === query.status);
    }
    if (query.dateFrom) {
      const from = new Date(query.dateFrom).getTime();
      settlements = settlements.filter((s) => s.settled_at.getTime() >= from);
    }
    if (query.dateTo) {
      const to = new Date(query.dateTo).getTime();
      settlements = settlements.filter((s) => s.settled_at.getTime() <= to);
    }

    // Sort by settled_at DESC, id DESC
    settlements.sort((a, b) => {
      const diff = b.settled_at.getTime() - a.settled_at.getTime();
      if (diff !== 0) return diff;
      return b.id.localeCompare(a.id);
    });

    let startIndex = 0;
    if (query.cursor) {
      const decoded = this.cursorService.decode(query.cursor);
      if (decoded && decoded.lastId) {
        const foundIdx = settlements.findIndex((s) => s.id === decoded.lastId);
        if (foundIdx >= 0) {
          startIndex = foundIdx + 1;
        }
      }
    }

    const slice = settlements.slice(startIndex, startIndex + limit + 1);
    const hasNext = slice.length > limit;
    const items = hasNext ? slice.slice(0, limit) : slice;

    const mapped = items.map((s) => {
      const allocs = this.memoryAllocations.get(s.id) ?? [];
      return this.mapToSettlementView(s, allocs);
    });

    let nextCursor: string | null = null;
    if (hasNext && items.length > 0) {
      const last = items[items.length - 1];
      nextCursor = this.cursorService.encodeCursor({
        sort: 'settled_at:desc,id:desc',
        lastId: last.id,
        lastValue: last.settled_at.toISOString(),
      });
    }

    return {
      items: mapped,
      nextCursor,
      limit,
      data: mapped,
      meta: {
        pagination: {
          limit,
          hasMore: hasNext,
          nextCursor,
        },
      },
    };
  }

  private replaceAllocationsMemory(
      settlementId: string,
      ifMatch: string,
      input: ReplaceAllocationsInput,
      _staff: EffectiveStaffAuthority,
    ): SettlementReplaceAllocationsResult {
    const settlement = this.memorySettlements.get(settlementId);
    if (!settlement) {
      throw new DomainException(DOMAIN_ERROR_CODES.RESOURCE_NOT_FOUND, {
        message: `Settlement '${settlementId}' not found.`,
      });
    }

    // Concurrency control via ETag
    const currentETag = this.computeSettlementETag(settlement);
    this.etagService.validateIfMatch(ifMatch, currentETag);

    // Sum allocated amounts in the new replacement payload
    let totalGrossAllocated = 0n;
    let totalFeesAllocated = 0n;
    let totalAdjustmentsAllocated = 0n;
    let totalNetAllocated = 0n;

    for (const alloc of input.allocations) {
      totalGrossAllocated += BigInt(alloc.grossMinor);
      totalFeesAllocated += BigInt(alloc.feesMinor);
      totalAdjustmentsAllocated += BigInt(alloc.adjustmentsMinor);
      totalNetAllocated += BigInt(alloc.netMinor);
    }

    // 1. Settlement Header Capacity Checks
    if (totalGrossAllocated > settlement.gross_minor) {
      throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
        message: `Allocations total gross (${totalGrossAllocated.toString()}) exceeds settlement header gross (${settlement.gross_minor.toString()}).`,
      });
    }
    if (totalFeesAllocated > settlement.fees_minor) {
      throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
        message: `Allocations total fees (${totalFeesAllocated.toString()}) exceeds settlement header fees (${settlement.fees_minor.toString()}).`,
      });
    }

    // 2. Validate Payment Attempts & Remittable Balance Ceilings
    // Group allocations by paymentAttemptId
    const newGrossByPayment = new Map<string, bigint>();
    for (const alloc of input.allocations) {
      const current = newGrossByPayment.get(alloc.paymentAttemptId) ?? 0n;
      newGrossByPayment.set(alloc.paymentAttemptId, current + BigInt(alloc.grossMinor));
    }

    for (const alloc of input.allocations) {
      // Find payment attempt
      const payment = this.paymentsService.getMemoryPaymentAttempt(alloc.paymentAttemptId);
      if (!payment) {
        throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
          message: `Payment attempt '${alloc.paymentAttemptId}' not found.`,
        });
      }

      // Check captured status
      if (
        (payment.status !== 'captured' && payment.status !== 'partially_captured') ||
        payment.captured_minor <= 0n
      ) {
        throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
          message: `Payment attempt '${alloc.paymentAttemptId}' is in status '${payment.status}'. Only captured payment attempts may be remitted.`,
        });
      }

      // If shipmentId provided, verify it belongs to same order
      if (alloc.shipmentId) {
        const shipment = this.bookingService
          .getAllMemoryShipments()
          .find((s) => s.id === alloc.shipmentId);
        if (!shipment) {
          throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
            message: `Shipment '${alloc.shipmentId}' not found.`,
          });
        }
        if (shipment.order_id !== payment.order_id) {
          throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
            message: `Shipment order '${shipment.order_id}' does not match payment attempt order '${payment.order_id}'.`,
          });
        }
      }
    }

    // Check payment attempt remittable capacity across all settlements
    for (const [paymentAttemptId, attemptedGross] of newGrossByPayment.entries()) {
      const payment = this.paymentsService.getMemoryPaymentAttempt(paymentAttemptId)!;

      // Sum allocations across all OTHER settlements
      let otherSettlementsGross = 0n;
      for (const [sId, allocList] of this.memoryAllocations.entries()) {
        if (sId === settlementId) continue;
        for (const line of allocList) {
          if (line.payment_attempt_id === paymentAttemptId) {
            otherSettlementsGross += line.gross_minor;
          }
        }
      }

      const totalAttempted = otherSettlementsGross + attemptedGross;
      if (totalAttempted > payment.captured_minor) {
        throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
          message: `Total allocated gross (${totalAttempted.toString()}) exceeds payment attempt captured balance (${payment.captured_minor.toString()}).`,
        });
      }
    }

    // 3. Build new allocation records
    const now = new Date();
    const newRecords: SettlementAllocationRecord[] = input.allocations.map((alloc) => ({
      id: randomUUID(),
      settlement_id: settlementId,
      payment_attempt_id: alloc.paymentAttemptId,
      shipment_id: alloc.shipmentId ?? null,
      external_line_reference: alloc.externalLineReference,
      gross_minor: BigInt(alloc.grossMinor),
      fees_minor: BigInt(alloc.feesMinor),
      adjustments_minor: BigInt(alloc.adjustmentsMinor),
      net_minor: BigInt(alloc.netMinor),
      created_at: now,
    }));

    // Replace memory allocations
    this.memoryAllocations.set(settlementId, newRecords);

    // 4. Derive updated status
    const unmatchedGross = settlement.gross_minor - totalGrossAllocated;
    const unmatchedFees = settlement.fees_minor - totalFeesAllocated;
    const unmatchedAdjustments = settlement.adjustments_minor - totalAdjustmentsAllocated;
    const unmatchedNet = settlement.net_minor - totalNetAllocated;

    if (newRecords.length === 0) {
      settlement.status = 'imported';
    } else if (
      unmatchedGross === 0n &&
      unmatchedFees === 0n &&
      unmatchedAdjustments === 0n &&
      unmatchedNet === 0n
    ) {
      settlement.status = 'matched';
    } else {
      settlement.status = 'partially_matched';
    }
    settlement.updated_at = now;

    const updatedETag = this.computeSettlementETag(settlement);
    const view = this.mapToSettlementView(settlement, newRecords);

    return {
      settlementView: view,
      settlementETag: updatedETag,
    };
  }

  // ---------------------------------------------------------------------------
  // POSTGRESQL ENGINE
  // ---------------------------------------------------------------------------

  private async createSettlementDb(
    input: SettlementInput,
    idempotencyKey?: string,
    staff?: EffectiveStaffAuthority,
  ): Promise<SettlementCreationResult> {
    const payloadHash = createHash('sha256')
      .update(canonicalizeJson(input))
      .digest('hex');

    return this.uow.executeTransaction(async (client) => {
      // 1. Idempotency Key check
      if (idempotencyKey && staff) {
        const scopeKey = `${staff.staffId}:settlement.create:${idempotencyKey}`;
        const existingEntry = this.idempotencyStore.get(scopeKey);
        if (existingEntry) {
          if (existingEntry.hash === payloadHash) {
            return {
              ...existingEntry.result,
              isReplay: true,
            };
          }
          throw new DomainException(DOMAIN_ERROR_CODES.IDEMPOTENCY_CONFLICT, {
            message: `Idempotency-Key '${idempotencyKey}' was previously used with a different payload.`,
          });
        }
      }

      // 2. Check Natural Key: (provider, merchant_account, external_reference)
      const existingRes = await client.query<SettlementRecord>(
        `SELECT * FROM settlements WHERE provider = $1 AND merchant_account = $2 AND external_reference = $3 FOR UPDATE`,
        [input.provider, input.merchantAccount, input.externalReference],
      );

      if (existingRes.rows.length > 0) {
        const existing = existingRes.rows[0];
        const isIdentical =
          existing.gross_minor.toString() === input.grossMinor &&
          existing.fees_minor.toString() === input.feesMinor &&
          existing.adjustments_minor.toString() === input.adjustmentsMinor &&
          existing.net_minor.toString() === input.netMinor &&
          existing.currency === (input.currency ?? 'BDT');

        if (isIdentical) {
          const allocRes = await client.query<SettlementAllocationRecord>(
            `SELECT * FROM settlement_allocations WHERE settlement_id = $1 ORDER BY created_at ASC`,
            [existing.id],
          );
          const view = this.mapToSettlementView(existing, allocRes.rows);
          const etag = this.computeSettlementETag(existing);
          return {
            settlementView: view,
            settlementETag: etag,
            isReplay: true,
          };
        }

        throw new DomainException(DOMAIN_ERROR_CODES.IDEMPOTENCY_CONFLICT, {
          message: `Settlement natural reference '${input.externalReference}' already exists for provider '${input.provider}' with different amounts.`,
        });
      }

      // 3. Insert new settlement
      const settlementId = randomUUID();
      const now = new Date();
      const insertRes = await client.query<SettlementRecord>(
        `INSERT INTO settlements (
          id, provider, merchant_account, external_reference, currency,
          gross_minor, fees_minor, adjustments_minor, net_minor, settled_at,
          status, created_at
        ) VALUES (
          $1, $2, $3, $4, $5,
          $6, $7, $8, $9, $10,
          $11, $12
        ) RETURNING *`,
        [
          settlementId,
          input.provider,
          input.merchantAccount,
          input.externalReference,
          input.currency ?? 'BDT',
          input.grossMinor,
          input.feesMinor,
          input.adjustmentsMinor,
          input.netMinor,
          input.settledAt,
          'imported',
          now,
        ],
      );

      const created = insertRes.rows[0];
      const view = this.mapToSettlementView(created, []);
      const etag = this.computeSettlementETag(created);

      const result: SettlementCreationResult = {
        settlementView: view,
        settlementETag: etag,
        isReplay: false,
      };

      if (idempotencyKey && staff) {
        const scopeKey = `${staff.staffId}:settlement.create:${idempotencyKey}`;
        this.idempotencyStore.set(scopeKey, {
          hash: payloadHash,
          result,
        });
      }

      return result;
    });
  }

  private async getSettlementByIdDb(
    settlementId: string,
  ): Promise<{ settlementView: SettlementView; settlementETag: string }> {
    const res = await this.db.query<SettlementRecord>(
      `SELECT * FROM settlements WHERE id = $1`,
      [settlementId],
    );
    if (res.rows.length === 0) {
      throw new DomainException(DOMAIN_ERROR_CODES.RESOURCE_NOT_FOUND, {
        message: `Settlement '${settlementId}' not found.`,
      });
    }

    const settlement = res.rows[0];
    const allocRes = await this.db.query<SettlementAllocationRecord>(
      `SELECT * FROM settlement_allocations WHERE settlement_id = $1 ORDER BY created_at ASC`,
      [settlementId],
    );

    return {
      settlementView: this.mapToSettlementView(settlement, allocRes.rows),
      settlementETag: this.computeSettlementETag(settlement),
    };
  }

  private async listSettlementsDb(
    query: SettlementListQuery,
    limit: number,
  ): Promise<Page<SettlementView>> {
    const params: unknown[] = [limit + 1];
    const whereClauses: string[] = [];

    if (query.status) {
      params.push(query.status);
      whereClauses.push(`status = $${params.length}`);
    }
    if (query.dateFrom) {
      params.push(query.dateFrom);
      whereClauses.push(`settled_at >= $${params.length}`);
    }
    if (query.dateTo) {
      params.push(query.dateTo);
      whereClauses.push(`settled_at <= $${params.length}`);
    }

    if (query.cursor) {
      const decoded = this.cursorService.decode(query.cursor);
      if (decoded && decoded.lastValue && decoded.lastId) {
        params.push(String(decoded.lastValue), decoded.lastId);
        whereClauses.push(
          `(settled_at, id) < ($${params.length - 1}, $${params.length})`,
        );
      }
    }

    const whereSql = whereClauses.length > 0 ? `WHERE ${whereClauses.join(' AND ')}` : '';
    const sql = `
      SELECT * FROM settlements
      ${whereSql}
      ORDER BY settled_at DESC, id DESC
      LIMIT $1
    `;

    const res = await this.db.query<SettlementRecord>(sql, params);
    const hasNext = res.rows.length > limit;
    const items = hasNext ? res.rows.slice(0, limit) : res.rows;

    const mapped: SettlementView[] = [];
    for (const item of items) {
      const allocRes = await this.db.query<SettlementAllocationRecord>(
        `SELECT * FROM settlement_allocations WHERE settlement_id = $1 ORDER BY created_at ASC`,
        [item.id],
      );
      mapped.push(this.mapToSettlementView(item, allocRes.rows));
    }

    let nextCursor: string | null = null;
    if (hasNext && items.length > 0) {
      const last = items[items.length - 1];
      nextCursor = this.cursorService.encodeCursor({
        sort: 'settled_at:desc,id:desc',
        lastId: last.id,
        lastValue: last.settled_at.toISOString(),
      });
    }

    return {
      items: mapped,
      nextCursor,
      limit,
      data: mapped,
      meta: {
        pagination: {
          limit,
          hasMore: hasNext,
          nextCursor,
        },
      },
    };
  }

  private async replaceAllocationsDb(
      settlementId: string,
      ifMatch: string,
      input: ReplaceAllocationsInput,
      _staff: EffectiveStaffAuthority,
    ): Promise<SettlementReplaceAllocationsResult> {
    return this.uow.executeTransaction(async (client) => {
      // 1. Lock and fetch settlement
      const sRes = await client.query<SettlementRecord>(
        `SELECT * FROM settlements WHERE id = $1 FOR UPDATE`,
        [settlementId],
      );
      if (sRes.rows.length === 0) {
        throw new DomainException(DOMAIN_ERROR_CODES.RESOURCE_NOT_FOUND, {
          message: `Settlement '${settlementId}' not found.`,
        });
      }
      const settlement = sRes.rows[0];

      // Concurrency control
      const currentETag = this.computeSettlementETag(settlement);
      this.etagService.validateIfMatch(ifMatch, currentETag);

      // Sum requested allocation amounts
      let totalGrossAllocated = 0n;
      let totalFeesAllocated = 0n;
      let totalAdjustmentsAllocated = 0n;
      let totalNetAllocated = 0n;

      for (const alloc of input.allocations) {
        totalGrossAllocated += BigInt(alloc.grossMinor);
        totalFeesAllocated += BigInt(alloc.feesMinor);
        totalAdjustmentsAllocated += BigInt(alloc.adjustmentsMinor);
        totalNetAllocated += BigInt(alloc.netMinor);
      }

      // 2. Header Capacity Checks
      if (totalGrossAllocated > BigInt(settlement.gross_minor)) {
        throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
          message: `Allocations total gross (${totalGrossAllocated.toString()}) exceeds settlement header gross (${settlement.gross_minor.toString()}).`,
        });
      }
      if (totalFeesAllocated > BigInt(settlement.fees_minor)) {
        throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
          message: `Allocations total fees (${totalFeesAllocated.toString()}) exceeds settlement header fees (${settlement.fees_minor.toString()}).`,
        });
      }

      // 3. Payment attempts verification
      const paymentIds = Array.from(new Set(input.allocations.map((a) => a.paymentAttemptId)));
      const paymentsMap = new Map<string, { id: string; order_id: string; status: string; captured_minor: bigint }>();

      if (paymentIds.length > 0) {
        const pRes = await client.query<{
          id: string;
          order_id: string;
          status: string;
          captured_minor: string | bigint;
        }>(
          `SELECT id, order_id, status, captured_minor FROM payment_attempts WHERE id = ANY($1) FOR UPDATE`,
          [paymentIds],
        );
        for (const row of pRes.rows) {
          paymentsMap.set(row.id, {
            id: row.id,
            order_id: row.order_id,
            status: row.status,
            captured_minor: BigInt(row.captured_minor),
          });
        }
      }

      // Check existence and captured status
      for (const alloc of input.allocations) {
        const p = paymentsMap.get(alloc.paymentAttemptId);
        if (!p) {
          throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
            message: `Payment attempt '${alloc.paymentAttemptId}' not found.`,
          });
        }
        if (
          (p.status !== 'captured' && p.status !== 'partially_captured') ||
          p.captured_minor <= 0n
        ) {
          throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
            message: `Payment attempt '${alloc.paymentAttemptId}' is in status '${p.status}'. Only captured payment attempts may be remitted.`,
          });
        }

        // If shipmentId provided, verify it belongs to same order
        if (alloc.shipmentId) {
          const shipRes = await client.query<{ id: string; order_id: string }>(
            `SELECT id, order_id FROM shipments WHERE id = $1`,
            [alloc.shipmentId],
          );
          if (shipRes.rows.length === 0) {
            throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
              message: `Shipment '${alloc.shipmentId}' not found.`,
            });
          }
          const shipment = shipRes.rows[0];
          if (shipment.order_id !== p.order_id) {
            throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
              message: `Shipment order '${shipment.order_id}' does not match payment attempt order '${p.order_id}'.`,
            });
          }
        }
      }

      // Check payment remittable capacity across all other settlements
      const newGrossByPayment = new Map<string, bigint>();
      for (const alloc of input.allocations) {
        const current = newGrossByPayment.get(alloc.paymentAttemptId) ?? 0n;
        newGrossByPayment.set(alloc.paymentAttemptId, current + BigInt(alloc.grossMinor));
      }

      if (paymentIds.length > 0) {
        const otherAllocRes = await client.query<{
          payment_attempt_id: string;
          total_gross: string;
        }>(
          `SELECT payment_attempt_id, COALESCE(SUM(gross_minor), 0) as total_gross
           FROM settlement_allocations
           WHERE settlement_id != $1 AND payment_attempt_id = ANY($2)
           GROUP BY payment_attempt_id`,
          [settlementId, paymentIds],
        );

        const otherGrossMap = new Map<string, bigint>();
        for (const row of otherAllocRes.rows) {
          otherGrossMap.set(row.payment_attempt_id, BigInt(row.total_gross));
        }

        for (const [pId, newGross] of newGrossByPayment.entries()) {
          const p = paymentsMap.get(pId)!;
          const otherGross = otherGrossMap.get(pId) ?? 0n;
          const totalAttempted = otherGross + newGross;

          if (totalAttempted > p.captured_minor) {
            throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
              message: `Total allocated gross (${totalAttempted.toString()}) exceeds payment attempt captured balance (${p.captured_minor.toString()}).`,
            });
          }
        }
      }

      // 4. Delete existing allocations for this settlement
      await client.query(`DELETE FROM settlement_allocations WHERE settlement_id = $1`, [
        settlementId,
      ]);

      // 5. Insert new allocations
      const insertedAllocations: SettlementAllocationRecord[] = [];
      const now = new Date();

      for (const alloc of input.allocations) {
        const allocId = randomUUID();
        const insRes = await client.query<SettlementAllocationRecord>(
          `INSERT INTO settlement_allocations (
            id, settlement_id, payment_attempt_id, shipment_id, external_line_reference,
            gross_minor, fees_minor, adjustments_minor, net_minor, created_at
          ) VALUES (
            $1, $2, $3, $4, $5,
            $6, $7, $8, $9, $10
          ) RETURNING *`,
          [
            allocId,
            settlementId,
            alloc.paymentAttemptId,
            alloc.shipmentId ?? null,
            alloc.externalLineReference,
            alloc.grossMinor,
            alloc.feesMinor,
            alloc.adjustmentsMinor,
            alloc.netMinor,
            now,
          ],
        );
        insertedAllocations.push(insRes.rows[0]);
      }

      // 6. Update settlement status
      const unmatchedGross = BigInt(settlement.gross_minor) - totalGrossAllocated;
      const unmatchedFees = BigInt(settlement.fees_minor) - totalFeesAllocated;
      const unmatchedAdjustments = BigInt(settlement.adjustments_minor) - totalAdjustmentsAllocated;
      const unmatchedNet = BigInt(settlement.net_minor) - totalNetAllocated;

      let newStatus: SettlementRecord['status'] = 'partially_matched';
      if (insertedAllocations.length === 0) {
        newStatus = 'imported';
      } else if (
        unmatchedGross === 0n &&
        unmatchedFees === 0n &&
        unmatchedAdjustments === 0n &&
        unmatchedNet === 0n
      ) {
        newStatus = 'matched';
      }

      const upRes = await client.query<SettlementRecord>(
        `UPDATE settlements SET status = $1 WHERE id = $2 RETURNING *`,
        [newStatus, settlementId],
      );

      const updatedSettlement = upRes.rows[0];
      const updatedETag = this.computeSettlementETag(updatedSettlement);
      const view = this.mapToSettlementView(updatedSettlement, insertedAllocations);

      return {
        settlementView: view,
        settlementETag: updatedETag,
      };
    });
  }

  // ---------------------------------------------------------------------------
  // HELPER MAPPERS
  // ---------------------------------------------------------------------------

  private mapToSettlementView(
    record: SettlementRecord,
    allocations: SettlementAllocationRecord[],
  ): SettlementView {
    let totalGrossAllocated = 0n;
    let totalFeesAllocated = 0n;
    let totalAdjustmentsAllocated = 0n;
    let totalNetAllocated = 0n;

    const mappedAllocations: SettlementAllocationView[] = allocations.map((a) => {
      totalGrossAllocated += BigInt(a.gross_minor);
      totalFeesAllocated += BigInt(a.fees_minor);
      totalAdjustmentsAllocated += BigInt(a.adjustments_minor);
      totalNetAllocated += BigInt(a.net_minor);

      return {
        id: a.id,
        settlementId: a.settlement_id,
        paymentAttemptId: a.payment_attempt_id,
        shipmentId: a.shipment_id,
        externalLineReference: a.external_line_reference,
        grossMinor: a.gross_minor.toString(),
        feesMinor: a.fees_minor.toString(),
        adjustmentsMinor: a.adjustments_minor.toString(),
        netMinor: a.net_minor.toString(),
        createdAt: new Date(a.created_at).toISOString(),
      };
    });

    const unmatchedTotals: SettlementUnmatchedTotals = {
      grossMinor: (BigInt(record.gross_minor) - totalGrossAllocated).toString(),
      feesMinor: (BigInt(record.fees_minor) - totalFeesAllocated).toString(),
      adjustmentsMinor: (BigInt(record.adjustments_minor) - totalAdjustmentsAllocated).toString(),
      netMinor: (BigInt(record.net_minor) - totalNetAllocated).toString(),
    };

    return {
      id: record.id,
      provider: record.provider,
      merchantAccount: record.merchant_account,
      externalReference: record.external_reference,
      currency: 'BDT',
      grossMinor: record.gross_minor.toString(),
      feesMinor: record.fees_minor.toString(),
      adjustmentsMinor: record.adjustments_minor.toString(),
      netMinor: record.net_minor.toString(),
      settledAt: new Date(record.settled_at).toISOString(),
      status: record.status,
      allocations: mappedAllocations,
      unmatchedTotals,
      createdAt: new Date(record.created_at).toISOString(),
    };
  }
}
