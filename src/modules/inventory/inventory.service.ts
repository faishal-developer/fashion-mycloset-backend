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
  calculateWeightedAverageCost,
  formatUnitCost,
  parseUnitCost,
} from '../platform/finance/unit-cost.util.js';
import {
  INVENTORY_CONSTANTS,
  REVERSIBLE_MOVEMENT_KINDS,
} from './inventory.constants.js';
import type {
  StockReceiveInput,
  StockAdjustmentInput,
  StockMovementView,
  InventoryView,
  InventoryMovementsQuery,
  InventoryBalanceRecord,
  StockMovementRecord,
  InventoryListQuery,
  InventoryLowStockQuery,
  UpdateThresholdInput,
  StockReversalInput,
} from './inventory.types.js';

interface Queryable {
  query<R extends Record<string, unknown> = Record<string, unknown>>(
    text: string,
    values?: unknown[],
  ): Promise<{ rows: R[]; rowCount: number }>;
}

@Injectable()
export class InventoryService {
  private readonly logger = new Logger(InventoryService.name);

  // In-memory test store fallback when DatabaseService is not configured
  private readonly memoryBalances = new Map<string, InventoryBalanceRecord>();
  private readonly memoryMovements = new Map<string, StockMovementRecord[]>();
  private readonly memoryVariants = new Map<
    string,
    {
      productId: string;
      sku: string;
      title: string;
      lowStockThreshold: number;
      categoryId?: string;
    }
  >();

  constructor(
    private readonly db: DatabaseService,
    private readonly uow: UnitOfWorkService,
    private readonly etagService: ETagService,
    private readonly cursorService: CursorService,
  ) {}

  /**
   * Resets in-memory fallback stores (useful for test isolation).
   */
  resetMemoryStore(): void {
    this.memoryBalances.clear();
    this.memoryMovements.clear();
    this.memoryVariants.clear();
  }

  /**
   * Seeds an in-memory variant and inventory balance for tests without database.
   */
  seedMemoryVariant(variant: {
    variantId: string;
    productId: string;
    sku: string;
    title: string;
    lowStockThreshold: number;
    categoryId?: string;
    sellableOnHand?: number;
    reservedQuantity?: number;
    quarantineQuantity?: number;
    damagedQuantity?: number;
    weightedAverageCost?: string;
  }): void {
    this.memoryVariants.set(variant.variantId, {
      productId: variant.productId,
      sku: variant.sku,
      title: variant.title,
      lowStockThreshold: variant.lowStockThreshold,
      categoryId: variant.categoryId,
    });

    const now = new Date();
    this.memoryBalances.set(variant.variantId, {
      id: randomUUID(),
      variant_id: variant.variantId,
      sellable_on_hand: variant.sellableOnHand ?? 0,
      reserved_quantity: variant.reservedQuantity ?? 0,
      quarantine_quantity: variant.quarantineQuantity ?? 0,
      damaged_quantity: variant.damagedQuantity ?? 0,
      weighted_average_cost: variant.weightedAverageCost ?? '0.000000',
      revision: 1n,
      created_at: now,
      updated_at: now,
    });
  }

  /**
   * Computes the strong revision ETag for an inventory balance.
   */
  computeBalanceETag(variantId: string, revision: number | bigint): string {
    return this.etagService.computeRevisionETag(
      'inventory_balance',
      variantId,
      revision,
    );
  }

  /**
   * Evaluates if caller has finance permissions to view costs.
   */
  private hasFinanceView(authority?: EffectiveStaffAuthority): boolean {
    if (!authority) return false;
    if (authority.isSuperAdmin || authority.roleCode === 'super_admin') {
      return true;
    }
    return (
      authority.hasPermission('finance.view') ||
      authority.hasPermission('finance.manage')
    );
  }

  /**
   * Maps a database movement row to the external StockMovementView.
   * Redacts unitCost if caller lacks finance.view.
   */
  private mapMovementView(
    m: {
      id: string;
      variant_id: string;
      kind: string;
      sellable_delta: number;
      reserved_delta: number;
      quarantine_delta: number;
      damaged_delta: number;
      unit_cost: string | number;
      reason: string;
      occurred_at: string | Date;
      actor_staff_id?: string | null;
      reversal_of_id?: string | null;
    },
    authority?: EffectiveStaffAuthority,
  ): StockMovementView {
    const canViewCost = this.hasFinanceView(authority);
    const unitCostStr =
      m.unit_cost !== null && m.unit_cost !== undefined
        ? formatUnitCost(parseUnitCost(String(m.unit_cost)))
        : undefined;

    return {
      id: m.id,
      variantId: m.variant_id,
      kind: m.kind as StockMovementView['kind'],
      sellableDelta: Number(m.sellable_delta),
      reservedDelta: Number(m.reserved_delta),
      quarantineDelta: Number(m.quarantine_delta),
      damagedDelta: Number(m.damaged_delta),
      ...(canViewCost && unitCostStr !== undefined
        ? { unitCost: unitCostStr }
        : {}),
      reason: m.reason,
      occurredAt:
        m.occurred_at instanceof Date
          ? m.occurred_at.toISOString()
          : new Date(m.occurred_at).toISOString(),
      actorStaffId: m.actor_staff_id ?? null,
      reversalOfId: m.reversal_of_id ?? null,
    };
  }

  /**
   * Maps an inventory balance row and variant to the external InventoryView.
   * Redacts weightedAverageCost if caller lacks finance.view.
   */
  private mapInventoryView(
    b: {
      variant_id: string;
      sellable_on_hand: number;
      reserved_quantity: number;
      quarantine_quantity: number;
      damaged_quantity: number;
      weighted_average_cost: string | number;
      revision: number | bigint;
      updated_at: string | Date;
    },
    v: {
      productId: string;
      sku: string;
      title: string;
      lowStockThreshold: number;
    },
    authority?: EffectiveStaffAuthority,
  ): InventoryView {
    const sellableOnHand = Number(b.sellable_on_hand);
    const reservedQuantity = Number(b.reserved_quantity);
    const availableQuantity = sellableOnHand - reservedQuantity;
    const lowStockThreshold = Number(v.lowStockThreshold);
    const canViewCost = this.hasFinanceView(authority);

    return {
      variantId: b.variant_id,
      productId: v.productId,
      sku: v.sku,
      title: v.title,
      sellableOnHand,
      reservedQuantity,
      quarantineQuantity: Number(b.quarantine_quantity),
      damagedQuantity: Number(b.damaged_quantity),
      availableQuantity,
      lowStockThreshold,
      isLowStock: availableQuantity <= lowStockThreshold,
      isStockout: availableQuantity === 0,
      revision: Number(b.revision),
      updatedAt:
        b.updated_at instanceof Date
          ? b.updated_at.toISOString()
          : new Date(b.updated_at).toISOString(),
      ...(canViewCost
        ? {
            weightedAverageCost: formatUnitCost(
              parseUnitCost(String(b.weighted_average_cost)),
            ),
          }
        : {}),
    };
  }

  /**
   * POST /admin/inventory/:variantId/receipts
   * Physical stock receive movement into sellable on hand with moving WAC.
   * Conforms to API SPECIFICATION.md § 11.4 and decisions § 2.
   */
  async receiveStock(
    variantId: string,
    input: StockReceiveInput,
    idempotencyKey: string | undefined,
    ifMatch: string | undefined,
    authority: EffectiveStaffAuthority,
    actorUserId?: string | null,
  ): Promise<{ movement: StockMovementView; etag: string; isReplay: boolean }> {
    if (!ifMatch || ifMatch.trim() === '') {
      throw new DomainException(DOMAIN_ERROR_CODES.PRECONDITION_REQUIRED, {
        message:
          'If-Match header with current inventory balance ETag is required.',
        details: [
          {
            field: 'headers.if-match',
            code: 'MISSING_ETAG',
            message: 'Header missing',
          },
        ],
      });
    }

    if (!idempotencyKey || idempotencyKey.trim() === '') {
      throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
        message: 'Idempotency-Key header is required for stock receipts.',
        details: [
          {
            field: 'headers.idempotency-key',
            code: 'MISSING_IDEMPOTENCY_KEY',
            message: 'Header missing',
          },
        ],
      });
    }

    const trimmedKey = idempotencyKey.trim();

    if (this.db.isConfigured()) {
      return this.uow.execute(async (ctx) => {
        // 1. Check idempotency replay against existing movement
        const existingRes = await ctx.client.query<StockMovementRecord>(
          `SELECT * FROM stock_movements WHERE operation_key = $1`,
          [trimmedKey],
        );

        if (existingRes.rowCount && existingRes.rowCount > 0) {
          const existing = existingRes.rows[0];
          const matches =
            existing.variant_id === variantId &&
            existing.kind === 'receive' &&
            Number(existing.sellable_delta) === input.quantity &&
            existing.reason === input.reason &&
            formatUnitCost(parseUnitCost(String(existing.unit_cost))) ===
              input.unitCost;

          if (matches) {
            const balRes = await ctx.client.query<InventoryBalanceRecord>(
              `SELECT * FROM inventory_balances WHERE variant_id = $1`,
              [variantId],
            );
            const currentBal = balRes.rows[0];
            const currentETag = this.computeBalanceETag(
              variantId,
              currentBal ? currentBal.revision : 1,
            );
            return {
              movement: this.mapMovementView(existing, authority),
              etag: currentETag,
              isReplay: true,
            };
          }

          throw new DomainException(DOMAIN_ERROR_CODES.IDEMPOTENCY_CONFLICT, {
            message:
              'Idempotency-Key was already used with different parameters.',
            details: [
              {
                field: 'headers.idempotency-key',
                code: 'IDEMPOTENCY_CONFLICT',
                message: 'Key reused with conflicting payload',
              },
            ],
          });
        }

        // 2. Verify variant exists
        const variantRes = await ctx.client.query<{
          id: string;
          product_id: string;
          sku: string;
        }>(`SELECT id, product_id, sku FROM variants WHERE id = $1`, [
          variantId,
        ]);
        if (!variantRes.rowCount || variantRes.rowCount === 0) {
          throw new DomainException(DOMAIN_ERROR_CODES.NOT_FOUND, {
            message: `Variant with ID '${variantId}' not found.`,
            details: [
              {
                field: 'variantId',
                code: 'NOT_FOUND',
                message: 'Variant not found',
              },
            ],
          });
        }

        // 3. Lock balance row FOR UPDATE
        let balanceRes = await ctx.client.query<InventoryBalanceRecord>(
          `SELECT * FROM inventory_balances WHERE variant_id = $1 FOR UPDATE`,
          [variantId],
        );

        if (!balanceRes.rowCount || balanceRes.rowCount === 0) {
          // Initialize zero-stock balance if missing
          await ctx.client.query(
            `INSERT INTO inventory_balances (
              variant_id, sellable_on_hand, reserved_quantity, quarantine_quantity,
              damaged_quantity, weighted_average_cost, revision, created_at, updated_at
            ) VALUES ($1, 0, 0, 0, 0, '0.000000', 1, NOW(), NOW())
            ON CONFLICT (variant_id) DO NOTHING`,
            [variantId],
          );
          balanceRes = await ctx.client.query<InventoryBalanceRecord>(
            `SELECT * FROM inventory_balances WHERE variant_id = $1 FOR UPDATE`,
            [variantId],
          );
        }

        const balance = balanceRes.rows[0];

        // 4. Concurrency check via If-Match
        const currentETag = this.computeBalanceETag(
          variantId,
          balance.revision,
        );
        const normalizedIfMatch = this.etagService.normalizeETag(ifMatch);
        const normalizedCurrent = this.etagService.normalizeETag(currentETag);

        if (
          normalizedIfMatch !== '*' &&
          normalizedIfMatch !== normalizedCurrent
        ) {
          throw new DomainException(DOMAIN_ERROR_CODES.EDIT_CONFLICT, {
            message:
              'If-Match header does not match current inventory balance ETag.',
            details: [
              {
                field: 'headers.if-match',
                code: 'ETAG_MISMATCH',
                message: `Expected ETag ${currentETag}, got ${ifMatch}`,
              },
            ],
          });
        }

        // 5. Calculate new moving weighted average cost and balance
        const currentSellable = Number(balance.sellable_on_hand);
        const currentCost = String(balance.weighted_average_cost);
        let newCost: string;

        if (currentSellable === 0) {
          newCost = input.unitCost;
        } else {
          newCost = calculateWeightedAverageCost(
            currentSellable,
            currentCost,
            input.quantity,
            input.unitCost,
          );
        }

        const newSellable = currentSellable + input.quantity;
        const newRevision = BigInt(balance.revision) + 1n;

        // 6. Update inventory_balances
        await ctx.client.query(
          `UPDATE inventory_balances
           SET sellable_on_hand = $1,
               weighted_average_cost = $2,
               revision = $3,
               updated_at = NOW()
           WHERE variant_id = $4`,
          [newSellable, newCost, newRevision.toString(), variantId],
        );

        // 7. Insert append-only stock_movement
        const movementRes = await ctx.client.query<StockMovementRecord>(
          `INSERT INTO stock_movements (
            variant_id, actor_staff_id, operation_key, kind,
            sellable_delta, reserved_delta, quarantine_delta, damaged_delta,
            unit_cost, reason, occurred_at, created_at
          ) VALUES ($1, $2, $3, 'receive', $4, 0, 0, 0, $5, $6, NOW(), NOW())
          RETURNING *`,
          [
            variantId,
            authority.staffId ?? null,
            trimmedKey,
            input.quantity,
            input.unitCost,
            input.reason,
          ],
        );

        const movement = movementRes.rows[0];

        // 8. Record audit and outbox events
        ctx.recordAudit({
          actorUserId,
          actorSnapshot: {
            staffId: authority.staffId,
            roleCode: authority.roleCode,
          },
          action: 'inventory.received',
          resourceType: 'inventory_balance',
          resourceIdentity: variantId,
          beforeRedacted: {
            sellableOnHand: currentSellable,
            revision: Number(balance.revision),
          },
          afterRedacted: {
            sellableOnHand: newSellable,
            revision: Number(newRevision),
          },
          reason: input.reason,
          correlationId: trimmedKey,
        });

        ctx.recordOutbox({
          eventKey: trimmedKey,
          topic: 'inventory.stock_movement',
          aggregateType: 'inventory',
          aggregateIdentity: variantId,
          payload: {
            movementId: movement.id,
            variantId,
            kind: 'receive',
            quantity: input.quantity,
            unitCost: input.unitCost,
          },
        });

        const newETag = this.computeBalanceETag(variantId, newRevision);
        return {
          movement: this.mapMovementView(movement, authority),
          etag: newETag,
          isReplay: false,
        };
      });
    }

    // In-memory fallback
    return this.receiveStockInMemory(
      variantId,
      input,
      trimmedKey,
      ifMatch,
      authority,
      actorUserId,
    );
  }

  /**
   * POST /admin/inventory/:variantId/adjustments
   * Stock adjustment across sellable, quarantine, and damaged buckets.
   * Conforms to API SPECIFICATION.md § 11.4 and decisions § 2.
   */
  async adjustStock(
    variantId: string,
    input: StockAdjustmentInput,
    idempotencyKey: string | undefined,
    ifMatch: string | undefined,
    authority: EffectiveStaffAuthority,
    actorUserId?: string | null,
  ): Promise<{ movement: StockMovementView; etag: string; isReplay: boolean }> {
    if (!ifMatch || ifMatch.trim() === '') {
      throw new DomainException(DOMAIN_ERROR_CODES.PRECONDITION_REQUIRED, {
        message:
          'If-Match header with current inventory balance ETag is required.',
        details: [
          {
            field: 'headers.if-match',
            code: 'MISSING_ETAG',
            message: 'Header missing',
          },
        ],
      });
    }

    if (!idempotencyKey || idempotencyKey.trim() === '') {
      throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
        message: 'Idempotency-Key header is required for stock adjustments.',
        details: [
          {
            field: 'headers.idempotency-key',
            code: 'MISSING_IDEMPOTENCY_KEY',
            message: 'Header missing',
          },
        ],
      });
    }

    const trimmedKey = idempotencyKey.trim();

    if (this.db.isConfigured()) {
      return this.uow.execute(async (ctx) => {
        // 1. Check idempotency replay against existing movement
        const existingRes = await ctx.client.query<StockMovementRecord>(
          `SELECT * FROM stock_movements WHERE operation_key = $1`,
          [trimmedKey],
        );

        if (existingRes.rowCount && existingRes.rowCount > 0) {
          const existing = existingRes.rows[0];
          const matches =
            existing.variant_id === variantId &&
            existing.kind === 'adjust' &&
            Number(existing.sellable_delta) === input.sellableDelta &&
            Number(existing.quarantine_delta) === input.quarantineDelta &&
            Number(existing.damaged_delta) === input.damagedDelta &&
            existing.reason === input.reason;

          if (matches) {
            const balRes = await ctx.client.query<InventoryBalanceRecord>(
              `SELECT * FROM inventory_balances WHERE variant_id = $1`,
              [variantId],
            );
            const currentBal = balRes.rows[0];
            const currentETag = this.computeBalanceETag(
              variantId,
              currentBal ? currentBal.revision : 1,
            );
            return {
              movement: this.mapMovementView(existing, authority),
              etag: currentETag,
              isReplay: true,
            };
          }

          throw new DomainException(DOMAIN_ERROR_CODES.IDEMPOTENCY_CONFLICT, {
            message:
              'Idempotency-Key was already used with different parameters.',
            details: [
              {
                field: 'headers.idempotency-key',
                code: 'IDEMPOTENCY_CONFLICT',
                message: 'Key reused with conflicting payload',
              },
            ],
          });
        }

        // 2. Verify variant exists
        const variantRes = await ctx.client.query<{ id: string }>(
          `SELECT id FROM variants WHERE id = $1`,
          [variantId],
        );
        if (!variantRes.rowCount || variantRes.rowCount === 0) {
          throw new DomainException(DOMAIN_ERROR_CODES.NOT_FOUND, {
            message: `Variant with ID '${variantId}' not found.`,
            details: [
              {
                field: 'variantId',
                code: 'NOT_FOUND',
                message: 'Variant not found',
              },
            ],
          });
        }

        // 3. Lock balance row FOR UPDATE
        let balanceRes = await ctx.client.query<InventoryBalanceRecord>(
          `SELECT * FROM inventory_balances WHERE variant_id = $1 FOR UPDATE`,
          [variantId],
        );

        if (!balanceRes.rowCount || balanceRes.rowCount === 0) {
          await ctx.client.query(
            `INSERT INTO inventory_balances (
              variant_id, sellable_on_hand, reserved_quantity, quarantine_quantity,
              damaged_quantity, weighted_average_cost, revision, created_at, updated_at
            ) VALUES ($1, 0, 0, 0, 0, '0.000000', 1, NOW(), NOW())
            ON CONFLICT (variant_id) DO NOTHING`,
            [variantId],
          );
          balanceRes = await ctx.client.query<InventoryBalanceRecord>(
            `SELECT * FROM inventory_balances WHERE variant_id = $1 FOR UPDATE`,
            [variantId],
          );
        }

        const balance = balanceRes.rows[0];

        // 4. Concurrency check via If-Match
        const currentETag = this.computeBalanceETag(
          variantId,
          balance.revision,
        );
        const normalizedIfMatch = this.etagService.normalizeETag(ifMatch);
        const normalizedCurrent = this.etagService.normalizeETag(currentETag);

        if (
          normalizedIfMatch !== '*' &&
          normalizedIfMatch !== normalizedCurrent
        ) {
          throw new DomainException(DOMAIN_ERROR_CODES.EDIT_CONFLICT, {
            message:
              'If-Match header does not match current inventory balance ETag.',
            details: [
              {
                field: 'headers.if-match',
                code: 'ETAG_MISMATCH',
                message: `Expected ETag ${currentETag}, got ${ifMatch}`,
              },
            ],
          });
        }

        // 5. Compute new quantities & enforce balance invariants
        const currentSellable = Number(balance.sellable_on_hand);
        const currentReserved = Number(balance.reserved_quantity);
        const currentQuarantine = Number(balance.quarantine_quantity);
        const currentDamaged = Number(balance.damaged_quantity);

        const newSellable = currentSellable + input.sellableDelta;
        const newQuarantine = currentQuarantine + input.quarantineDelta;
        const newDamaged = currentDamaged + input.damagedDelta;

        if (newSellable < 0) {
          throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
            message: `Resulting sellableOnHand cannot be negative: ${newSellable}`,
            details: [
              {
                field: 'sellableDelta',
                code: 'INSUFFICIENT_STOCK',
                message: 'Resulting sellable stock would be negative',
              },
            ],
          });
        }

        if (newSellable < currentReserved) {
          throw new DomainException(DOMAIN_ERROR_CODES.STOCK_UNAVAILABLE, {
            message: `Adjusted sellable stock (${newSellable}) cannot fall below live reserved quantity (${currentReserved}).`,
            details: [
              {
                field: 'sellableDelta',
                code: 'STOCK_BELOW_RESERVED',
                message: 'Cannot adjust stock below active reservations',
              },
            ],
          });
        }

        if (newQuarantine < 0) {
          throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
            message: `Resulting quarantineQuantity cannot be negative: ${newQuarantine}`,
            details: [
              {
                field: 'quarantineDelta',
                code: 'NEGATIVE_BUCKET',
                message: 'Quarantine stock would be negative',
              },
            ],
          });
        }

        if (newDamaged < 0) {
          throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
            message: `Resulting damagedQuantity cannot be negative: ${newDamaged}`,
            details: [
              {
                field: 'damagedDelta',
                code: 'NEGATIVE_BUCKET',
                message: 'Damaged stock would be negative',
              },
            ],
          });
        }

        // 6. Valuation resolution
        const currentCost = String(balance.weighted_average_cost);
        let newCost = currentCost;
        let movementCost = currentCost;

        if (input.sellableDelta > 0) {
          if (currentSellable === 0) {
            if (!input.unitCost) {
              throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
                message:
                  'Unknown cost for added units rejected: unitCost is required when adding sellable units to zero stock.',
                details: [
                  {
                    field: 'unitCost',
                    code: 'COST_REQUIRED',
                    message: 'unitCost required when initial stock is zero',
                  },
                ],
              });
            }
            newCost = input.unitCost;
            movementCost = input.unitCost;
          } else {
            if (input.unitCost) {
              newCost = calculateWeightedAverageCost(
                currentSellable,
                currentCost,
                input.sellableDelta,
                input.unitCost,
              );
              movementCost = input.unitCost;
            } else {
              newCost = currentCost;
              movementCost = currentCost;
            }
          }
        } else {
          // Negative or zero sellable delta keeps current average cost
          newCost = currentCost;
          movementCost = input.unitCost ?? currentCost;
        }

        const newRevision = BigInt(balance.revision) + 1n;

        // 7. Update inventory_balances
        await ctx.client.query(
          `UPDATE inventory_balances
           SET sellable_on_hand = $1,
               quarantine_quantity = $2,
               damaged_quantity = $3,
               weighted_average_cost = $4,
               revision = $5,
               updated_at = NOW()
           WHERE variant_id = $6`,
          [
            newSellable,
            newQuarantine,
            newDamaged,
            newCost,
            newRevision.toString(),
            variantId,
          ],
        );

        // 8. Insert stock_movement
        const movementRes = await ctx.client.query<StockMovementRecord>(
          `INSERT INTO stock_movements (
            variant_id, actor_staff_id, operation_key, kind,
            sellable_delta, reserved_delta, quarantine_delta, damaged_delta,
            unit_cost, reason, occurred_at, created_at
          ) VALUES ($1, $2, $3, 'adjust', $4, 0, $5, $6, $7, $8, NOW(), NOW())
          RETURNING *`,
          [
            variantId,
            authority.staffId ?? null,
            trimmedKey,
            input.sellableDelta,
            input.quarantineDelta,
            input.damagedDelta,
            movementCost,
            input.reason,
          ],
        );

        const movement = movementRes.rows[0];

        // 9. Record audit and outbox events
        ctx.recordAudit({
          actorUserId,
          actorSnapshot: {
            staffId: authority.staffId,
            roleCode: authority.roleCode,
          },
          action: 'inventory.adjusted',
          resourceType: 'inventory_balance',
          resourceIdentity: variantId,
          beforeRedacted: {
            sellableOnHand: currentSellable,
            quarantineQuantity: currentQuarantine,
            damagedQuantity: currentDamaged,
            revision: Number(balance.revision),
          },
          afterRedacted: {
            sellableOnHand: newSellable,
            quarantineQuantity: newQuarantine,
            damagedQuantity: newDamaged,
            revision: Number(newRevision),
          },
          reason: input.reason,
          correlationId: trimmedKey,
        });

        ctx.recordOutbox({
          eventKey: trimmedKey,
          topic: 'inventory.stock_movement',
          aggregateType: 'inventory',
          aggregateIdentity: variantId,
          payload: {
            movementId: movement.id,
            variantId,
            kind: 'adjust',
            sellableDelta: input.sellableDelta,
            quarantineDelta: input.quarantineDelta,
            damagedDelta: input.damagedDelta,
          },
        });

        const newETag = this.computeBalanceETag(variantId, newRevision);
        return {
          movement: this.mapMovementView(movement, authority),
          etag: newETag,
          isReplay: false,
        };
      });
    }

    // In-memory fallback
    return this.adjustStockInMemory(
      variantId,
      input,
      trimmedKey,
      ifMatch,
      authority,
      actorUserId,
    );
  }

  /**
   * GET /admin/inventory/:variantId
   * Retrieves single variant inventory balance view with ETag.
   */
  async getInventoryByVariantId(
    variantId: string,
    authority: EffectiveStaffAuthority,
  ): Promise<{ inventory: InventoryView; etag: string }> {
    if (this.db.isConfigured()) {
      const q = `
        SELECT
          v.id AS variant_id,
          v.product_id,
          v.sku,
          v.low_stock_threshold,
          COALESCE(pt.title, v.sku) AS title,
          COALESCE(ib.sellable_on_hand, 0) AS sellable_on_hand,
          COALESCE(ib.reserved_quantity, 0) AS reserved_quantity,
          COALESCE(ib.quarantine_quantity, 0) AS quarantine_quantity,
          COALESCE(ib.damaged_quantity, 0) AS damaged_quantity,
          COALESCE(ib.weighted_average_cost, 0) AS weighted_average_cost,
          COALESCE(ib.revision, 1) AS revision,
          COALESCE(ib.updated_at, v.updated_at) AS updated_at
        FROM variants v
        LEFT JOIN products p ON p.id = v.product_id
        LEFT JOIN product_translations pt ON pt.product_id = p.id AND pt.locale = 'en'
        LEFT JOIN inventory_balances ib ON ib.variant_id = v.id
        WHERE v.id = $1
      `;
      const res = await this.db.query(q, [variantId]);
      if (!res.rowCount || res.rowCount === 0) {
        throw new DomainException(DOMAIN_ERROR_CODES.NOT_FOUND, {
          message: `Variant with ID '${variantId}' not found.`,
          details: [
            {
              field: 'variantId',
              code: 'NOT_FOUND',
              message: 'Variant not found',
            },
          ],
        });
      }

      const row = res.rows[0];
      const etag = this.computeBalanceETag(variantId, row.revision);
      const inventory = this.mapInventoryView(
        row as any,
        {
          productId: row.product_id as string,
          sku: row.sku as string,
          title: row.title as string,
          lowStockThreshold: Number(row.low_stock_threshold),
        },
        authority,
      );

      return { inventory, etag };
    }

    // In-memory fallback
    const v = this.memoryVariants.get(variantId);
    if (!v) {
      throw new DomainException(DOMAIN_ERROR_CODES.NOT_FOUND, {
        message: `Variant with ID '${variantId}' not found.`,
        details: [
          {
            field: 'variantId',
            code: 'NOT_FOUND',
            message: 'Variant not found',
          },
        ],
      });
    }

    const b = this.memoryBalances.get(variantId) ?? {
      id: randomUUID(),
      variant_id: variantId,
      sellable_on_hand: 0,
      reserved_quantity: 0,
      quarantine_quantity: 0,
      damaged_quantity: 0,
      weighted_average_cost: '0.000000',
      revision: 1n,
      created_at: new Date(),
      updated_at: new Date(),
    };

    const etag = this.computeBalanceETag(variantId, b.revision);
    const inventory = this.mapInventoryView(
      b,
      {
        productId: v.productId,
        sku: v.sku,
        title: v.title,
        lowStockThreshold: v.lowStockThreshold,
      },
      authority,
    );
    return { inventory, etag };
  }

  /**
   * GET /admin/inventory/:variantId/movements
   * Lists stock movements for a variant with cursor pagination.
   */
  async listMovements(
    variantId: string,
    query: InventoryMovementsQuery,
    authority: EffectiveStaffAuthority,
  ): Promise<Page<StockMovementView>> {
    const limit = query.limit ?? INVENTORY_CONSTANTS.DEFAULT_PAGE_LIMIT;

    if (this.db.isConfigured()) {
      let cursorOccurredAt: string | null = null;
      let cursorId: string | null = null;

      if (query.cursor) {
        const decoded = this.cursorService.decodeAndValidateCursor(
          query.cursor,
          {
            sort: 'occurred_at:desc,id:desc',
            filters: { variantId, kind: query.kind ?? null },
          },
        );
        cursorOccurredAt = String(decoded.lastValue);
        cursorId = decoded.lastId;
      }

      const params: unknown[] = [variantId];
      const conditions: string[] = ['variant_id = $1'];

      if (query.kind) {
        params.push(query.kind);
        conditions.push(`kind = $${params.length}`);
      }

      if (query.from) {
        params.push(query.from);
        conditions.push(`occurred_at >= $${params.length}`);
      }

      if (query.to) {
        params.push(query.to);
        conditions.push(`occurred_at <= $${params.length}`);
      }

      if (cursorOccurredAt !== null && cursorId !== null) {
        params.push(cursorOccurredAt, cursorId);
        conditions.push(
          `(occurred_at, id) < ($${params.length - 1}, $${params.length})`,
        );
      }

      params.push(limit + 1);
      const sql = `
        SELECT *
        FROM stock_movements
        WHERE ${conditions.join(' AND ')}
        ORDER BY occurred_at DESC, id DESC
        LIMIT $${params.length}
      `;

      const res = await this.db.query<StockMovementRecord>(sql, params);
      const rows = res.rows;
      const hasMore = rows.length > limit;
      const pageRows = hasMore ? rows.slice(0, limit) : rows;

      let nextCursor: string | null = null;
      if (hasMore && pageRows.length > 0) {
        const last = pageRows[pageRows.length - 1];
        nextCursor = this.cursorService.encodeCursor({
          lastId: last.id,
          lastValue:
            last.occurred_at instanceof Date
              ? last.occurred_at.toISOString()
              : String(last.occurred_at),
          sort: 'occurred_at:desc,id:desc',
          filters: { variantId, kind: query.kind ?? null },
        });
      }

      return {
        data: pageRows.map((m) => this.mapMovementView(m, authority)),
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
    const list = this.memoryMovements.get(variantId) ?? [];
    let filtered = [...list];

    if (query.kind) {
      filtered = filtered.filter((m) => m.kind === query.kind);
    }
    if (query.from) {
      const fromTime = new Date(query.from).getTime();
      filtered = filtered.filter((m) => m.occurred_at.getTime() >= fromTime);
    }
    if (query.to) {
      const toTime = new Date(query.to).getTime();
      filtered = filtered.filter((m) => m.occurred_at.getTime() <= toTime);
    }

    filtered.sort(
      (a, b) =>
        b.occurred_at.getTime() - a.occurred_at.getTime() ||
        b.id.localeCompare(a.id),
    );

    const hasMore = filtered.length > limit;
    const pageRows = hasMore ? filtered.slice(0, limit) : filtered;
    return {
      data: pageRows.map((m) => this.mapMovementView(m, authority)),
      meta: {
        pagination: {
          limit,
          hasMore,
          nextCursor: null,
        },
      },
    };
  }

  /**
   * GET /admin/inventory
   * Retrieves paginated list of inventory balances with filters (q, categoryId, availability).
   * Conforms to API SPECIFICATION.md § 11.4.
   */
  async listInventory(
    query: InventoryListQuery,
    authority: EffectiveStaffAuthority,
  ): Promise<Page<InventoryView>> {
    const limit = query.limit ?? INVENTORY_CONSTANTS.DEFAULT_PAGE_LIMIT;

    if (this.db.isConfigured()) {
      let cursorId: string | null = null;
      if (query.cursor) {
        const decoded = this.cursorService.decodeAndValidateCursor(
          query.cursor,
          {
            sort: 'id:asc',
            filters: {
              q: query.q ?? null,
              categoryId: query.categoryId ?? null,
              availability: query.availability ?? 'all',
            },
          },
        );
        cursorId = decoded.lastId;
      }

      const params: unknown[] = [];
      const conditions: string[] = ['1=1'];

      if (query.q) {
        params.push(`%${query.q}%`);
        conditions.push(
          `(v.sku ILIKE $${params.length} OR pt.title ILIKE $${params.length})`,
        );
      }

      if (query.categoryId) {
        params.push(query.categoryId);
        conditions.push(`p.primary_category_id = $${params.length}`);
      }

      if (query.availability && query.availability !== 'all') {
        if (query.availability === 'in_stock') {
          conditions.push(
            `(COALESCE(ib.sellable_on_hand, 0) - COALESCE(ib.reserved_quantity, 0)) > 0`,
          );
        } else if (query.availability === 'low_stock') {
          conditions.push(
            `(COALESCE(ib.sellable_on_hand, 0) - COALESCE(ib.reserved_quantity, 0)) <= v.low_stock_threshold`,
          );
        } else if (query.availability === 'out_of_stock') {
          conditions.push(
            `(COALESCE(ib.sellable_on_hand, 0) - COALESCE(ib.reserved_quantity, 0)) <= 0`,
          );
        }
      }

      if (cursorId) {
        params.push(cursorId);
        conditions.push(`v.id > $${params.length}`);
      }

      params.push(limit + 1);
      const sql = `
        SELECT
          v.id AS variant_id,
          v.product_id,
          v.sku,
          v.low_stock_threshold,
          p.primary_category_id AS category_id,
          COALESCE(pt.title, v.sku) AS title,
          COALESCE(ib.sellable_on_hand, 0) AS sellable_on_hand,
          COALESCE(ib.reserved_quantity, 0) AS reserved_quantity,
          COALESCE(ib.quarantine_quantity, 0) AS quarantine_quantity,
          COALESCE(ib.damaged_quantity, 0) AS damaged_quantity,
          COALESCE(ib.weighted_average_cost, 0) AS weighted_average_cost,
          COALESCE(ib.revision, 1) AS revision,
          COALESCE(ib.updated_at, v.updated_at) AS updated_at
        FROM variants v
        LEFT JOIN products p ON p.id = v.product_id
        LEFT JOIN product_translations pt ON pt.product_id = p.id AND pt.locale = 'en'
        LEFT JOIN inventory_balances ib ON ib.variant_id = v.id
        WHERE ${conditions.join(' AND ')}
        ORDER BY v.id ASC
        LIMIT $${params.length}
      `;

      const res = await this.db.query(sql, params);
      const rows = res.rows;
      const hasMore = rows.length > limit;
      const pageRows = hasMore ? rows.slice(0, limit) : rows;

      let nextCursor: string | null = null;
      if (hasMore && pageRows.length > 0) {
        const last = pageRows[pageRows.length - 1];
        nextCursor = this.cursorService.encodeCursor({
          lastId: last.variant_id as string,
          lastValue: last.variant_id as string,
          sort: 'id:asc',
          filters: {
            q: query.q ?? null,
            categoryId: query.categoryId ?? null,
            availability: query.availability ?? 'all',
          },
        });
      }

      return {
        data: pageRows.map((r: any) =>
          this.mapInventoryView(
            r,
            {
              productId: r.product_id,
              sku: r.sku,
              title: r.title,
              lowStockThreshold: Number(r.low_stock_threshold),
            },
            authority,
          ),
        ),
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
    return this.listInventoryInMemory(query, authority);
  }

  /**
   * GET /admin/inventory/low-stock
   * Retrieves paginated list of low-stock or out-of-stock items.
   * Conforms to API SPECIFICATION.md § 11.4.
   */
  async getLowStockInventory(
    query: InventoryLowStockQuery,
    authority: EffectiveStaffAuthority,
  ): Promise<Page<InventoryView>> {
    const limit = query.limit ?? INVENTORY_CONSTANTS.DEFAULT_PAGE_LIMIT;

    if (this.db.isConfigured()) {
      let cursorId: string | null = null;
      if (query.cursor) {
        const decoded = this.cursorService.decodeAndValidateCursor(
          query.cursor,
          {
            sort: 'id:asc',
            filters: {
              categoryId: query.categoryId ?? null,
              stockoutOnly: query.stockoutOnly ?? false,
            },
          },
        );
        cursorId = decoded.lastId;
      }

      const params: unknown[] = [];
      const conditions: string[] = [];

      if (query.stockoutOnly) {
        conditions.push(
          `(COALESCE(ib.sellable_on_hand, 0) - COALESCE(ib.reserved_quantity, 0)) <= 0`,
        );
      } else {
        conditions.push(
          `(COALESCE(ib.sellable_on_hand, 0) - COALESCE(ib.reserved_quantity, 0)) <= v.low_stock_threshold`,
        );
      }

      if (query.categoryId) {
        params.push(query.categoryId);
        conditions.push(`p.primary_category_id = $${params.length}`);
      }

      if (cursorId) {
        params.push(cursorId);
        conditions.push(`v.id > $${params.length}`);
      }

      params.push(limit + 1);
      const sql = `
        SELECT
          v.id AS variant_id,
          v.product_id,
          v.sku,
          v.low_stock_threshold,
          p.primary_category_id AS category_id,
          COALESCE(pt.title, v.sku) AS title,
          COALESCE(ib.sellable_on_hand, 0) AS sellable_on_hand,
          COALESCE(ib.reserved_quantity, 0) AS reserved_quantity,
          COALESCE(ib.quarantine_quantity, 0) AS quarantine_quantity,
          COALESCE(ib.damaged_quantity, 0) AS damaged_quantity,
          COALESCE(ib.weighted_average_cost, 0) AS weighted_average_cost,
          COALESCE(ib.revision, 1) AS revision,
          COALESCE(ib.updated_at, v.updated_at) AS updated_at
        FROM variants v
        LEFT JOIN products p ON p.id = v.product_id
        LEFT JOIN product_translations pt ON pt.product_id = p.id AND pt.locale = 'en'
        LEFT JOIN inventory_balances ib ON ib.variant_id = v.id
        WHERE ${conditions.join(' AND ')}
        ORDER BY v.id ASC
        LIMIT $${params.length}
      `;

      const res = await this.db.query(sql, params);
      const rows = res.rows;
      const hasMore = rows.length > limit;
      const pageRows = hasMore ? rows.slice(0, limit) : rows;

      let nextCursor: string | null = null;
      if (hasMore && pageRows.length > 0) {
        const last = pageRows[pageRows.length - 1];
        nextCursor = this.cursorService.encodeCursor({
          lastId: last.variant_id as string,
          lastValue: last.variant_id as string,
          sort: 'id:asc',
          filters: {
            categoryId: query.categoryId ?? null,
            stockoutOnly: query.stockoutOnly ?? false,
          },
        });
      }

      return {
        data: pageRows.map((r: any) =>
          this.mapInventoryView(
            r,
            {
              productId: r.product_id,
              sku: r.sku,
              title: r.title,
              lowStockThreshold: Number(r.low_stock_threshold),
            },
            authority,
          ),
        ),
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
    return this.getLowStockInventoryInMemory(query, authority);
  }

  /**
   * PATCH /admin/inventory/:variantId/threshold
   * Updates variant low-stock threshold with ETag concurrency check.
   * Conforms to API SPECIFICATION.md § 11.4.
   */
  async updateLowStockThreshold(
    variantId: string,
    input: UpdateThresholdInput,
    ifMatch: string | undefined,
    authority: EffectiveStaffAuthority,
  ): Promise<{ inventory: InventoryView; etag: string }> {
    if (!ifMatch || ifMatch.trim() === '') {
      throw new DomainException(DOMAIN_ERROR_CODES.PRECONDITION_REQUIRED, {
        message:
          'If-Match header with current inventory balance ETag is required.',
        details: [
          {
            field: 'headers.if-match',
            code: 'MISSING_ETAG',
            message: 'Header missing',
          },
        ],
      });
    }

    if (this.db.isConfigured()) {
      return this.uow.execute(async (ctx) => {
        // 1. Lock variant row
        const varRes = await ctx.client.query(
          `SELECT v.*, COALESCE(pt.title, v.sku) AS title
           FROM variants v
           LEFT JOIN products p ON p.id = v.product_id
           LEFT JOIN product_translations pt ON pt.product_id = p.id AND pt.locale = 'en'
           WHERE v.id = $1 FOR UPDATE`,
          [variantId],
        );
        if (!varRes.rowCount || varRes.rowCount === 0) {
          throw new DomainException(DOMAIN_ERROR_CODES.NOT_FOUND, {
            message: `Variant '${variantId}' not found.`,
            details: [
              {
                field: 'variantId',
                code: 'NOT_FOUND',
                message: 'Variant not found',
              },
            ],
          });
        }
        const variantRow = varRes.rows[0];

        // 2. Lock balance row
        let balRes = await ctx.client.query<InventoryBalanceRecord>(
          `SELECT * FROM inventory_balances WHERE variant_id = $1 FOR UPDATE`,
          [variantId],
        );
        if (!balRes.rowCount || balRes.rowCount === 0) {
          await ctx.client.query(
            `INSERT INTO inventory_balances (
              variant_id, sellable_on_hand, reserved_quantity, quarantine_quantity,
              damaged_quantity, weighted_average_cost, revision, created_at, updated_at
            ) VALUES ($1, 0, 0, 0, 0, '0.000000', 1, NOW(), NOW())
            ON CONFLICT (variant_id) DO NOTHING`,
            [variantId],
          );
          balRes = await ctx.client.query<InventoryBalanceRecord>(
            `SELECT * FROM inventory_balances WHERE variant_id = $1 FOR UPDATE`,
            [variantId],
          );
        }
        const balance = balRes.rows[0];

        // 3. ETag check
        const currentETag = this.computeBalanceETag(
          variantId,
          balance.revision,
        );
        const normalizedIfMatch = this.etagService.normalizeETag(ifMatch);
        const normalizedCurrent = this.etagService.normalizeETag(currentETag);
        if (
          normalizedIfMatch !== '*' &&
          normalizedIfMatch !== normalizedCurrent
        ) {
          throw new DomainException(DOMAIN_ERROR_CODES.EDIT_CONFLICT, {
            message:
              'If-Match header does not match current inventory balance ETag.',
            details: [
              {
                field: 'headers.if-match',
                code: 'ETAG_MISMATCH',
                message: `Current ETag is ${currentETag}`,
              },
            ],
          });
        }

        // 4. Update variant threshold
        await ctx.client.query(
          `UPDATE variants
           SET low_stock_threshold = $1,
               revision = revision + 1,
               updated_at = NOW()
           WHERE id = $2`,
          [input.lowStockThreshold, variantId],
        );

        // 5. Bump balance revision
        const newRevision = BigInt(balance.revision) + 1n;
        const updatedBalRes = await ctx.client.query<InventoryBalanceRecord>(
          `UPDATE inventory_balances
           SET revision = revision + 1,
               updated_at = NOW()
           WHERE variant_id = $1
           RETURNING *`,
          [variantId],
        );
        const updatedBalance = updatedBalRes.rows[0];

        ctx.recordAudit({
          actorSnapshot: ctx.actor
            ? { type: ctx.actor.actorType, id: ctx.actor.actorId }
            : { staffId: authority.staffId, roleCode: authority.roleCode },
          action: 'inventory.threshold_updated',
          resourceType: 'variant',
          resourceIdentity: variantId,
          beforeRedacted: { lowStockThreshold: variantRow.low_stock_threshold },
          afterRedacted: { lowStockThreshold: input.lowStockThreshold },
          reason: 'Staff threshold update',
          correlationId: `thresh:${variantId}:${newRevision}`,
        });

        const newETag = this.computeBalanceETag(variantId, newRevision);
        const inventory = this.mapInventoryView(
          updatedBalance,
          {
            productId: variantRow.product_id,
            sku: variantRow.sku,
            title: variantRow.title,
            lowStockThreshold: input.lowStockThreshold,
          },
          authority,
        );

        return { inventory, etag: newETag };
      });
    }

    // In-memory fallback
    return this.updateLowStockThresholdInMemory(
      variantId,
      input,
      ifMatch,
      authority,
    );
  }

  /**
   * POST /admin/stock-movements/:movementId/reversal
   * Reverses a prior 'receive' or 'adjust' movement, restoring balances and moving WAC.
   * Conforms to API SPECIFICATION.md § 11.4 and decisions § 2.
   */
  async reverseStockMovement(
    movementId: string,
    input: StockReversalInput,
    idempotencyKey: string | undefined,
    authority: EffectiveStaffAuthority,
    actorUserId?: string | null,
  ): Promise<{ movement: StockMovementView; etag: string; isReplay: boolean }> {
    if (!idempotencyKey || idempotencyKey.trim() === '') {
      throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
        message:
          'Idempotency-Key header is required for stock movement reversal.',
        details: [
          {
            field: 'headers.idempotency-key',
            code: 'MISSING_IDEMPOTENCY_KEY',
            message: 'Header missing',
          },
        ],
      });
    }

    const trimmedKey = idempotencyKey.trim();
    const opKey = `rev:${movementId}:${trimmedKey}`;

    if (this.db.isConfigured()) {
      return this.uow.execute(async (ctx) => {
        // 1. Idempotency replay check
        const replayRes = await ctx.client.query<StockMovementRecord>(
          `SELECT * FROM stock_movements WHERE operation_key = $1`,
          [opKey],
        );
        if (replayRes.rowCount && replayRes.rowCount > 0) {
          const existing = replayRes.rows[0];
          const balRes = await ctx.client.query<InventoryBalanceRecord>(
            `SELECT * FROM inventory_balances WHERE variant_id = $1`,
            [existing.variant_id],
          );
          const currentBal = balRes.rows[0];
          const currentETag = this.computeBalanceETag(
            existing.variant_id,
            currentBal ? currentBal.revision : 1,
          );
          return {
            movement: this.mapMovementView(existing, authority),
            etag: currentETag,
            isReplay: true,
          };
        }

        // 2. Fetch target movement FOR UPDATE
        const targetRes = await ctx.client.query<StockMovementRecord>(
          `SELECT * FROM stock_movements WHERE id = $1 FOR UPDATE`,
          [movementId],
        );
        if (!targetRes.rowCount || targetRes.rowCount === 0) {
          throw new DomainException(DOMAIN_ERROR_CODES.NOT_FOUND, {
            message: `Stock movement '${movementId}' not found.`,
            details: [
              {
                field: 'movementId',
                code: 'NOT_FOUND',
                message: 'Movement not found',
              },
            ],
          });
        }
        const target = targetRes.rows[0];

        // 3. Supported movement kind check (receive & adjust only)
        if (!REVERSIBLE_MOVEMENT_KINDS.includes(target.kind as any)) {
          throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
            message: `Cannot reverse stock movement of kind '${target.kind}'. Generic reversal permits 'receive' and 'adjust' movements only.`,
            details: [
              {
                field: 'kind',
                code: 'UNSUPPORTED_MOVEMENT_KIND',
                message:
                  'Only receive and adjust movements can be reversed generically',
              },
            ],
          });
        }

        // 4. Single reversal check: cannot reverse an already-reversed movement
        const alreadyReversed = await ctx.client.query(
          `SELECT id FROM stock_movements WHERE reversal_of_id = $1`,
          [movementId],
        );
        if (alreadyReversed.rowCount && alreadyReversed.rowCount > 0) {
          throw new DomainException(DOMAIN_ERROR_CODES.INVALID_TRANSITION, {
            message: `Stock movement '${movementId}' has already been reversed.`,
            details: [
              {
                field: 'movementId',
                code: 'ALREADY_REVERSED',
                message: 'Movement already reversed',
              },
            ],
          });
        }

        // 5. Lock inventory balance row FOR UPDATE
        const balRes = await ctx.client.query<InventoryBalanceRecord>(
          `SELECT * FROM inventory_balances WHERE variant_id = $1 FOR UPDATE`,
          [target.variant_id],
        );
        if (!balRes.rowCount || balRes.rowCount === 0) {
          throw new DomainException(DOMAIN_ERROR_CODES.NOT_FOUND, {
            message: `Inventory balance for variant '${target.variant_id}' not found.`,
          });
        }
        const balance = balRes.rows[0];

        // 6. Inverted deltas
        const sellableDelta = -target.sellable_delta;
        const quarantineDelta = -target.quarantine_delta;
        const damagedDelta = -target.damaged_delta;

        const newSellable = balance.sellable_on_hand + sellableDelta;
        const newQuarantine = balance.quarantine_quantity + quarantineDelta;
        const newDamaged = balance.damaged_quantity + damagedDelta;

        if (newSellable < 0 || newQuarantine < 0 || newDamaged < 0) {
          throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
            message:
              'Reversal failed: resulting quantity bucket would be negative.',
            details: [
              {
                field: 'deltas',
                code: 'INSUFFICIENT_STOCK',
                message: 'Resulting stock cannot be negative',
              },
            ],
          });
        }

        // 7. Live reservation floor guard
        if (newSellable < balance.reserved_quantity) {
          throw new DomainException(DOMAIN_ERROR_CODES.STOCK_UNAVAILABLE, {
            message: `Cannot reverse movement: resulting sellable on hand (${newSellable}) would fall below live reserved quantity (${balance.reserved_quantity}).`,
            details: [
              {
                field: 'sellableOnHand',
                code: 'STOCK_UNAVAILABLE',
                message: 'Sellable stock would fall below active reservations',
              },
            ],
          });
        }

        // 8. Valuation unwinding
        let newWAC = String(balance.weighted_average_cost);
        if (target.kind === 'receive' && target.sellable_delta > 0) {
          if (newSellable === 0) {
            newWAC = '0.000000';
          } else {
            const currentTotal =
              parseUnitCost(newWAC) * BigInt(balance.sellable_on_hand);
            const receivedTotal =
              parseUnitCost(target.unit_cost) * BigInt(target.sellable_delta);
            const remainingTotal =
              currentTotal > receivedTotal ? currentTotal - receivedTotal : 0n;
            const avg = remainingTotal / BigInt(newSellable);
            newWAC = formatUnitCost(avg);
          }
        }

        // 9. Update balance
        const newRevision = BigInt(balance.revision) + 1n;
        await ctx.client.query(
          `UPDATE inventory_balances
           SET sellable_on_hand = $1,
               quarantine_quantity = $2,
               damaged_quantity = $3,
               weighted_average_cost = $4,
               revision = revision + 1,
               updated_at = NOW()
           WHERE variant_id = $5`,
          [newSellable, newQuarantine, newDamaged, newWAC, target.variant_id],
        );

        // 10. Insert reversal movement
        const movRes = await ctx.client.query<StockMovementRecord>(
          `INSERT INTO stock_movements (
            variant_id, reversal_of_id, actor_staff_id, operation_key, kind,
            sellable_delta, reserved_delta, quarantine_delta, damaged_delta,
            unit_cost, reason, occurred_at, created_at
          ) VALUES ($1, $2, $3, $4, 'reverse', $5, 0, $6, $7, $8, $9, NOW(), NOW())
          RETURNING *`,
          [
            target.variant_id,
            target.id,
            authority.staffId,
            opKey,
            sellableDelta,
            quarantineDelta,
            damagedDelta,
            target.unit_cost,
            input.reason,
          ],
        );
        const reversalMovement = movRes.rows[0];

        // 11. Audit and Outbox
        ctx.recordAudit({
          actorUserId,
          actorSnapshot: {
            staffId: authority.staffId,
            roleCode: authority.roleCode,
          },
          action: 'inventory.movement_reversed',
          resourceType: 'stock_movement',
          resourceIdentity: reversalMovement.id,
          beforeRedacted: {
            targetMovementId: target.id,
            targetKind: target.kind,
            sellableOnHand: balance.sellable_on_hand,
          },
          afterRedacted: {
            reversalMovementId: reversalMovement.id,
            sellableOnHand: newSellable,
            revision: Number(newRevision),
          },
          reason: input.reason,
          correlationId: opKey,
        });

        ctx.recordOutbox({
          eventKey: opKey,
          topic: 'inventory.stock_movement',
          aggregateType: 'inventory',
          aggregateIdentity: target.variant_id,
          payload: {
            movementId: reversalMovement.id,
            reversalOfId: target.id,
            variantId: target.variant_id,
            kind: 'reverse',
          },
        });

        const newETag = this.computeBalanceETag(target.variant_id, newRevision);
        return {
          movement: this.mapMovementView(reversalMovement, authority),
          etag: newETag,
          isReplay: false,
        };
      });
    }

    // In-memory fallback
    return this.reverseStockMovementInMemory(
      movementId,
      input,
      trimmedKey,
      opKey,
      authority,
      actorUserId,
    );
  }

  // ==========================================
  // In-Memory Test Helpers
  // ==========================================

  private receiveStockInMemory(
    variantId: string,
    input: StockReceiveInput,
    trimmedKey: string,
    ifMatch: string,
    authority: EffectiveStaffAuthority,
    actorUserId?: string | null,
  ): { movement: StockMovementView; etag: string; isReplay: boolean } {
    const movements = this.memoryMovements.get(variantId) ?? [];

    const existing = movements.find((m) => m.operation_key === trimmedKey);
    if (existing) {
      const matches =
        existing.variant_id === variantId &&
        existing.kind === 'receive' &&
        existing.sellable_delta === input.quantity &&
        existing.reason === input.reason &&
        existing.unit_cost === input.unitCost;

      if (matches) {
        const bal = this.memoryBalances.get(variantId)!;
        return {
          movement: this.mapMovementView(existing, authority),
          etag: this.computeBalanceETag(variantId, bal.revision),
          isReplay: true,
        };
      }

      throw new DomainException(DOMAIN_ERROR_CODES.IDEMPOTENCY_CONFLICT, {
        message: 'Idempotency-Key was already used with different parameters.',
        details: [
          {
            field: 'headers.idempotency-key',
            code: 'IDEMPOTENCY_CONFLICT',
            message: 'Key reused with conflicting payload',
          },
        ],
      });
    }

    if (!this.memoryVariants.has(variantId)) {
      throw new DomainException(DOMAIN_ERROR_CODES.NOT_FOUND, {
        message: `Variant with ID '${variantId}' not found.`,
        details: [
          {
            field: 'variantId',
            code: 'NOT_FOUND',
            message: 'Variant not found',
          },
        ],
      });
    }

    let balance = this.memoryBalances.get(variantId);
    if (!balance) {
      const now = new Date();
      balance = {
        id: randomUUID(),
        variant_id: variantId,
        sellable_on_hand: 0,
        reserved_quantity: 0,
        quarantine_quantity: 0,
        damaged_quantity: 0,
        weighted_average_cost: '0.000000',
        revision: 1n,
        created_at: now,
        updated_at: now,
      };
      this.memoryBalances.set(variantId, balance);
    }

    const currentETag = this.computeBalanceETag(variantId, balance.revision);
    const normalizedIfMatch = this.etagService.normalizeETag(ifMatch);
    const normalizedCurrent = this.etagService.normalizeETag(currentETag);

    if (normalizedIfMatch !== '*' && normalizedIfMatch !== normalizedCurrent) {
      throw new DomainException(DOMAIN_ERROR_CODES.EDIT_CONFLICT, {
        message:
          'If-Match header does not match current inventory balance ETag.',
        details: [
          {
            field: 'headers.if-match',
            code: 'ETAG_MISMATCH',
            message: `Expected ETag ${currentETag}, got ${ifMatch}`,
          },
        ],
      });
    }

    let newCost: string;
    if (balance.sellable_on_hand === 0) {
      newCost = input.unitCost;
    } else {
      newCost = calculateWeightedAverageCost(
        balance.sellable_on_hand,
        balance.weighted_average_cost,
        input.quantity,
        input.unitCost,
      );
    }

    balance.sellable_on_hand += input.quantity;
    balance.weighted_average_cost = newCost;
    balance.revision = BigInt(balance.revision) + 1n;
    balance.updated_at = new Date();

    const movement: StockMovementRecord = {
      id: randomUUID(),
      variant_id: variantId,
      reservation_id: null,
      shipment_item_id: null,
      return_item_id: null,
      reversal_of_id: null,
      actor_staff_id: authority.staffId ?? null,
      operation_key: trimmedKey,
      kind: 'receive',
      sellable_delta: input.quantity,
      reserved_delta: 0,
      quarantine_delta: 0,
      damaged_delta: 0,
      unit_cost: input.unitCost,
      reason: input.reason,
      occurred_at: new Date(),
      created_at: new Date(),
    };

    movements.unshift(movement);
    this.memoryMovements.set(variantId, movements);

    const newETag = this.computeBalanceETag(variantId, balance.revision);
    return {
      movement: this.mapMovementView(movement, authority),
      etag: newETag,
      isReplay: false,
    };
  }

  private adjustStockInMemory(
    variantId: string,
    input: StockAdjustmentInput,
    trimmedKey: string,
    ifMatch: string,
    authority: EffectiveStaffAuthority,
    actorUserId?: string | null,
  ): { movement: StockMovementView; etag: string; isReplay: boolean } {
    const movements = this.memoryMovements.get(variantId) ?? [];

    const existing = movements.find((m) => m.operation_key === trimmedKey);
    if (existing) {
      const matches =
        existing.variant_id === variantId &&
        existing.kind === 'adjust' &&
        existing.sellable_delta === input.sellableDelta &&
        existing.quarantine_delta === input.quarantineDelta &&
        existing.damaged_delta === input.damagedDelta &&
        existing.reason === input.reason;

      if (matches) {
        const bal = this.memoryBalances.get(variantId)!;
        return {
          movement: this.mapMovementView(existing, authority),
          etag: this.computeBalanceETag(variantId, bal.revision),
          isReplay: true,
        };
      }

      throw new DomainException(DOMAIN_ERROR_CODES.IDEMPOTENCY_CONFLICT, {
        message: 'Idempotency-Key was already used with different parameters.',
        details: [
          {
            field: 'headers.idempotency-key',
            code: 'IDEMPOTENCY_CONFLICT',
            message: 'Key reused with conflicting payload',
          },
        ],
      });
    }

    if (!this.memoryVariants.has(variantId)) {
      throw new DomainException(DOMAIN_ERROR_CODES.NOT_FOUND, {
        message: `Variant with ID '${variantId}' not found.`,
        details: [
          {
            field: 'variantId',
            code: 'NOT_FOUND',
            message: 'Variant not found',
          },
        ],
      });
    }

    let balance = this.memoryBalances.get(variantId);
    if (!balance) {
      const now = new Date();
      balance = {
        id: randomUUID(),
        variant_id: variantId,
        sellable_on_hand: 0,
        reserved_quantity: 0,
        quarantine_quantity: 0,
        damaged_quantity: 0,
        weighted_average_cost: '0.000000',
        revision: 1n,
        created_at: now,
        updated_at: now,
      };
      this.memoryBalances.set(variantId, balance);
    }

    const currentETag = this.computeBalanceETag(variantId, balance.revision);
    const normalizedIfMatch = this.etagService.normalizeETag(ifMatch);
    const normalizedCurrent = this.etagService.normalizeETag(currentETag);

    if (normalizedIfMatch !== '*' && normalizedIfMatch !== normalizedCurrent) {
      throw new DomainException(DOMAIN_ERROR_CODES.EDIT_CONFLICT, {
        message:
          'If-Match header does not match current inventory balance ETag.',
        details: [
          {
            field: 'headers.if-match',
            code: 'ETAG_MISMATCH',
            message: `Expected ETag ${currentETag}, got ${ifMatch}`,
          },
        ],
      });
    }

    const newSellable = balance.sellable_on_hand + input.sellableDelta;
    const newQuarantine = balance.quarantine_quantity + input.quarantineDelta;
    const newDamaged = balance.damaged_quantity + input.damagedDelta;

    if (newSellable < 0) {
      throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
        message: `Resulting sellableOnHand cannot be negative: ${newSellable}`,
        details: [
          {
            field: 'sellableDelta',
            code: 'INSUFFICIENT_STOCK',
            message: 'Resulting sellable stock would be negative',
          },
        ],
      });
    }

    if (newSellable < balance.reserved_quantity) {
      throw new DomainException(DOMAIN_ERROR_CODES.STOCK_UNAVAILABLE, {
        message: `Adjusted sellable stock (${newSellable}) cannot fall below live reserved quantity (${balance.reserved_quantity}).`,
        details: [
          {
            field: 'sellableDelta',
            code: 'STOCK_BELOW_RESERVED',
            message: 'Cannot adjust stock below active reservations',
          },
        ],
      });
    }

    if (newQuarantine < 0) {
      throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
        message: `Resulting quarantineQuantity cannot be negative: ${newQuarantine}`,
        details: [
          {
            field: 'quarantineDelta',
            code: 'NEGATIVE_BUCKET',
            message: 'Quarantine stock would be negative',
          },
        ],
      });
    }

    if (newDamaged < 0) {
      throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
        message: `Resulting damagedQuantity cannot be negative: ${newDamaged}`,
        details: [
          {
            field: 'damagedDelta',
            code: 'NEGATIVE_BUCKET',
            message: 'Damaged stock would be negative',
          },
        ],
      });
    }

    let newCost = balance.weighted_average_cost;
    let movementCost = balance.weighted_average_cost;

    if (input.sellableDelta > 0) {
      if (balance.sellable_on_hand === 0) {
        if (!input.unitCost) {
          throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
            message:
              'Unknown cost for added units rejected: unitCost is required when adding sellable units to zero stock.',
            details: [
              {
                field: 'unitCost',
                code: 'COST_REQUIRED',
                message: 'unitCost required when initial stock is zero',
              },
            ],
          });
        }
        newCost = input.unitCost;
        movementCost = input.unitCost;
      } else {
        if (input.unitCost) {
          newCost = calculateWeightedAverageCost(
            balance.sellable_on_hand,
            balance.weighted_average_cost,
            input.sellableDelta,
            input.unitCost,
          );
          movementCost = input.unitCost;
        } else {
          newCost = balance.weighted_average_cost;
          movementCost = balance.weighted_average_cost;
        }
      }
    } else {
      newCost = balance.weighted_average_cost;
      movementCost = input.unitCost ?? balance.weighted_average_cost;
    }

    balance.sellable_on_hand = newSellable;
    balance.quarantine_quantity = newQuarantine;
    balance.damaged_quantity = newDamaged;
    balance.weighted_average_cost = newCost;
    balance.revision = BigInt(balance.revision) + 1n;
    balance.updated_at = new Date();

    const movement: StockMovementRecord = {
      id: randomUUID(),
      variant_id: variantId,
      reservation_id: null,
      shipment_item_id: null,
      return_item_id: null,
      reversal_of_id: null,
      actor_staff_id: authority.staffId ?? null,
      operation_key: trimmedKey,
      kind: 'adjust',
      sellable_delta: input.sellableDelta,
      reserved_delta: 0,
      quarantine_delta: input.quarantineDelta,
      damaged_delta: input.damagedDelta,
      unit_cost: movementCost,
      reason: input.reason,
      occurred_at: new Date(),
      created_at: new Date(),
    };

    movements.unshift(movement);
    this.memoryMovements.set(variantId, movements);

    const newETag = this.computeBalanceETag(variantId, balance.revision);
    return {
      movement: this.mapMovementView(movement, authority),
      etag: newETag,
      isReplay: false,
    };
  }

  private listInventoryInMemory(
    query: InventoryListQuery,
    authority: EffectiveStaffAuthority,
  ): Page<InventoryView> {
    const limit = query.limit ?? INVENTORY_CONSTANTS.DEFAULT_PAGE_LIMIT;
    let items: InventoryView[] = [];

    for (const [vid, v] of this.memoryVariants.entries()) {
      const b = this.memoryBalances.get(vid) ?? {
        id: randomUUID(),
        variant_id: vid,
        sellable_on_hand: 0,
        reserved_quantity: 0,
        quarantine_quantity: 0,
        damaged_quantity: 0,
        weighted_average_cost: '0.000000',
        revision: 1n,
        created_at: new Date(),
        updated_at: new Date(),
      };

      if (query.q) {
        const qLower = query.q.toLowerCase();
        const match =
          v.sku.toLowerCase().includes(qLower) ||
          v.title.toLowerCase().includes(qLower);
        if (!match) continue;
      }

      if (query.categoryId && v.categoryId !== query.categoryId) {
        continue;
      }

      const available = Math.max(0, b.sellable_on_hand - b.reserved_quantity);

      if (query.availability && query.availability !== 'all') {
        if (query.availability === 'in_stock' && available <= 0) continue;
        if (
          query.availability === 'low_stock' &&
          available > v.lowStockThreshold
        )
          continue;
        if (query.availability === 'out_of_stock' && available > 0) continue;
      }

      items.push(
        this.mapInventoryView(
          b,
          {
            productId: v.productId,
            sku: v.sku,
            title: v.title,
            lowStockThreshold: v.lowStockThreshold,
          },
          authority,
        ),
      );
    }

    items.sort((a, b) => a.variantId.localeCompare(b.variantId));

    if (query.cursor) {
      items = items.filter((item) => item.variantId > query.cursor!);
    }

    const hasMore = items.length > limit;
    const pageRows = hasMore ? items.slice(0, limit) : items;
    const nextCursor =
      hasMore && pageRows.length > 0
        ? pageRows[pageRows.length - 1].variantId
        : null;

    return {
      data: pageRows,
      meta: {
        pagination: {
          limit,
          hasMore,
          nextCursor,
        },
      },
    };
  }

  private getLowStockInventoryInMemory(
    query: InventoryLowStockQuery,
    authority: EffectiveStaffAuthority,
  ): Page<InventoryView> {
    const limit = query.limit ?? INVENTORY_CONSTANTS.DEFAULT_PAGE_LIMIT;
    let items: InventoryView[] = [];

    for (const [vid, v] of this.memoryVariants.entries()) {
      const b = this.memoryBalances.get(vid) ?? {
        id: randomUUID(),
        variant_id: vid,
        sellable_on_hand: 0,
        reserved_quantity: 0,
        quarantine_quantity: 0,
        damaged_quantity: 0,
        weighted_average_cost: '0.000000',
        revision: 1n,
        created_at: new Date(),
        updated_at: new Date(),
      };

      if (query.categoryId && v.categoryId !== query.categoryId) {
        continue;
      }

      const available = Math.max(0, b.sellable_on_hand - b.reserved_quantity);

      if (query.stockoutOnly) {
        if (available > 0) continue;
      } else {
        if (available > v.lowStockThreshold) continue;
      }

      items.push(
        this.mapInventoryView(
          b,
          {
            productId: v.productId,
            sku: v.sku,
            title: v.title,
            lowStockThreshold: v.lowStockThreshold,
          },
          authority,
        ),
      );
    }

    items.sort((a, b) => a.variantId.localeCompare(b.variantId));

    if (query.cursor) {
      items = items.filter((item) => item.variantId > query.cursor!);
    }

    const hasMore = items.length > limit;
    const pageRows = hasMore ? items.slice(0, limit) : items;
    const nextCursor =
      hasMore && pageRows.length > 0
        ? pageRows[pageRows.length - 1].variantId
        : null;

    return {
      data: pageRows,
      meta: {
        pagination: {
          limit,
          hasMore,
          nextCursor,
        },
      },
    };
  }

  private updateLowStockThresholdInMemory(
    variantId: string,
    input: UpdateThresholdInput,
    ifMatch: string,
    authority: EffectiveStaffAuthority,
  ): { inventory: InventoryView; etag: string } {
    const v = this.memoryVariants.get(variantId);
    if (!v) {
      throw new DomainException(DOMAIN_ERROR_CODES.NOT_FOUND, {
        message: `Variant '${variantId}' not found.`,
        details: [
          {
            field: 'variantId',
            code: 'NOT_FOUND',
            message: 'Variant not found',
          },
        ],
      });
    }

    let balance = this.memoryBalances.get(variantId);
    if (!balance) {
      const now = new Date();
      balance = {
        id: randomUUID(),
        variant_id: variantId,
        sellable_on_hand: 0,
        reserved_quantity: 0,
        quarantine_quantity: 0,
        damaged_quantity: 0,
        weighted_average_cost: '0.000000',
        revision: 1n,
        created_at: now,
        updated_at: now,
      };
      this.memoryBalances.set(variantId, balance);
    }

    const currentETag = this.computeBalanceETag(variantId, balance.revision);
    const normalizedIfMatch = this.etagService.normalizeETag(ifMatch);
    const normalizedCurrent = this.etagService.normalizeETag(currentETag);
    if (normalizedIfMatch !== '*' && normalizedIfMatch !== normalizedCurrent) {
      throw new DomainException(DOMAIN_ERROR_CODES.EDIT_CONFLICT, {
        message:
          'If-Match header does not match current inventory balance ETag.',
        details: [
          {
            field: 'headers.if-match',
            code: 'ETAG_MISMATCH',
            message: `Current ETag is ${currentETag}`,
          },
        ],
      });
    }

    v.lowStockThreshold = input.lowStockThreshold;
    balance.revision = BigInt(balance.revision) + 1n;
    balance.updated_at = new Date();

    const newETag = this.computeBalanceETag(variantId, balance.revision);
    const inventory = this.mapInventoryView(
      balance,
      {
        productId: v.productId,
        sku: v.sku,
        title: v.title,
        lowStockThreshold: input.lowStockThreshold,
      },
      authority,
    );

    return { inventory, etag: newETag };
  }

  private reverseStockMovementInMemory(
    movementId: string,
    input: StockReversalInput,
    trimmedKey: string,
    opKey: string,
    authority: EffectiveStaffAuthority,
    actorUserId?: string | null,
  ): { movement: StockMovementView; etag: string; isReplay: boolean } {
    // Search for target movement and replay
    let target: StockMovementRecord | undefined;
    for (const movList of this.memoryMovements.values()) {
      const replay = movList.find((m) => m.operation_key === opKey);
      if (replay) {
        const bal = this.memoryBalances.get(replay.variant_id);
        const currentETag = this.computeBalanceETag(
          replay.variant_id,
          bal ? bal.revision : 1,
        );
        return {
          movement: this.mapMovementView(replay, authority),
          etag: currentETag,
          isReplay: true,
        };
      }

      const found = movList.find((m) => m.id === movementId);
      if (found) {
        target = found;
      }
    }

    if (!target) {
      throw new DomainException(DOMAIN_ERROR_CODES.NOT_FOUND, {
        message: `Stock movement '${movementId}' not found.`,
        details: [
          {
            field: 'movementId',
            code: 'NOT_FOUND',
            message: 'Movement not found',
          },
        ],
      });
    }

    if (!REVERSIBLE_MOVEMENT_KINDS.includes(target.kind as any)) {
      throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
        message: `Cannot reverse stock movement of kind '${target.kind}'. Generic reversal permits 'receive' and 'adjust' movements only.`,
        details: [
          {
            field: 'kind',
            code: 'UNSUPPORTED_MOVEMENT_KIND',
            message:
              'Only receive and adjust movements can be reversed generically',
          },
        ],
      });
    }

    // Check if target was already reversed
    for (const movList of this.memoryMovements.values()) {
      const alreadyReversed = movList.find(
        (m) => m.reversal_of_id === movementId,
      );
      if (alreadyReversed) {
        throw new DomainException(DOMAIN_ERROR_CODES.INVALID_TRANSITION, {
          message: `Stock movement '${movementId}' has already been reversed.`,
          details: [
            {
              field: 'movementId',
              code: 'ALREADY_REVERSED',
              message: 'Movement already reversed',
            },
          ],
        });
      }
    }

    const balance = this.memoryBalances.get(target.variant_id);
    if (!balance) {
      throw new DomainException(DOMAIN_ERROR_CODES.NOT_FOUND, {
        message: `Inventory balance for variant '${target.variant_id}' not found.`,
      });
    }

    const sellableDelta = -target.sellable_delta;
    const quarantineDelta = -target.quarantine_delta;
    const damagedDelta = -target.damaged_delta;

    const newSellable = balance.sellable_on_hand + sellableDelta;
    const newQuarantine = balance.quarantine_quantity + quarantineDelta;
    const newDamaged = balance.damaged_quantity + damagedDelta;

    if (newSellable < 0 || newQuarantine < 0 || newDamaged < 0) {
      throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
        message:
          'Reversal failed: resulting quantity bucket would be negative.',
        details: [
          {
            field: 'deltas',
            code: 'INSUFFICIENT_STOCK',
            message: 'Resulting stock cannot be negative',
          },
        ],
      });
    }

    if (newSellable < balance.reserved_quantity) {
      throw new DomainException(DOMAIN_ERROR_CODES.STOCK_UNAVAILABLE, {
        message: `Cannot reverse movement: resulting sellable on hand (${newSellable}) would fall below live reserved quantity (${balance.reserved_quantity}).`,
        details: [
          {
            field: 'sellableOnHand',
            code: 'STOCK_UNAVAILABLE',
            message: 'Sellable stock would fall below active reservations',
          },
        ],
      });
    }

    let newWAC = String(balance.weighted_average_cost);
    if (target.kind === 'receive' && target.sellable_delta > 0) {
      if (newSellable === 0) {
        newWAC = '0.000000';
      } else {
        const currentTotal =
          parseUnitCost(newWAC) * BigInt(balance.sellable_on_hand);
        const receivedTotal =
          parseUnitCost(target.unit_cost) * BigInt(target.sellable_delta);
        const remainingTotal =
          currentTotal > receivedTotal ? currentTotal - receivedTotal : 0n;
        const avg = remainingTotal / BigInt(newSellable);
        newWAC = formatUnitCost(avg);
      }
    }

    balance.sellable_on_hand = newSellable;
    balance.quarantine_quantity = newQuarantine;
    balance.damaged_quantity = newDamaged;
    balance.weighted_average_cost = newWAC;
    balance.revision = BigInt(balance.revision) + 1n;
    balance.updated_at = new Date();

    const reversalMov: StockMovementRecord = {
      id: randomUUID(),
      variant_id: target.variant_id,
      reservation_id: null,
      shipment_item_id: null,
      return_item_id: null,
      reversal_of_id: target.id,
      actor_staff_id: authority.staffId ?? null,
      operation_key: opKey,
      kind: 'reverse',
      sellable_delta: sellableDelta,
      reserved_delta: 0,
      quarantine_delta: quarantineDelta,
      damaged_delta: damagedDelta,
      unit_cost: target.unit_cost,
      reason: input.reason,
      occurred_at: new Date(),
      created_at: new Date(),
    };

    const movements = this.memoryMovements.get(target.variant_id) ?? [];
    movements.unshift(reversalMov);
    this.memoryMovements.set(target.variant_id, movements);

    const newETag = this.computeBalanceETag(
      target.variant_id,
      balance.revision,
    );
    return {
      movement: this.mapMovementView(reversalMov, authority),
      etag: newETag,
      isReplay: false,
    };
  }
}
