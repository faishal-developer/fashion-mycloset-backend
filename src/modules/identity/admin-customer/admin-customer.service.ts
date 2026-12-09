import { Injectable, Logger } from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import type { PoolClient } from 'pg';
import { DatabaseService } from '../../platform/database/database.service.js';
import { DomainException } from '../../platform/errors/domain-exception.js';
import { ETagService } from '../../platform/concurrency/etag.service.js';
import { CursorService } from '../../platform/pagination/cursor.service.js';
import type { Page } from '../../platform/pagination/cursor.types.js';
import { PAGE_LIMIT_POLICIES } from '../../platform/pagination/pagination.constants.js';
import { UnitOfWorkService } from '../../platform/command/unit-of-work.service.js';
import type { UnitOfWorkContext } from '../../platform/command/command-receipt.types.js';
import { LastOwnerService } from '../last-owner.service.js';
import type { EffectiveStaffAuthority } from '../identity.types.js';
import type {
  AdminCustomerOrderSummary,
  AdminCustomerQueryInput,
  AdminCustomerResponse,
  AdminCustomerStatusInput,
  AdminCustomerVerifiedContacts,
} from './admin-customer.dto.js';

interface RawCustomerRow {
  id: string;
  user_id: string;
  display_name: string;
  locale: string;
  status: string;
  created_at: Date;
  email_normalized: string | null;
  phone_e164: string | null;
  email_verified_at: Date | null;
  phone_verified_at: Date | null;
  total_orders: number | string;
  last_order_at: Date | null;
}

@Injectable()
export class AdminCustomerService {
  private readonly logger = new Logger(AdminCustomerService.name);

  constructor(
    private readonly db: DatabaseService,
    private readonly cursorService: CursorService,
    private readonly etagService: ETagService,
    private readonly lastOwnerService: LastOwnerService,
    private readonly uow: UnitOfWorkService,
  ) {}

  /**
   * Lists customers with cursor pagination, search filter q, and status filter.
   * Conforms to API SPECIFICATION.md § 12.1 (GET /admin/customers).
   */
  async listCustomers(
    query: AdminCustomerQueryInput,
    actorScope?: string,
  ): Promise<Page<AdminCustomerResponse>> {
    const limit = this.cursorService.resolvePageLimit(
      query.limit,
      PAGE_LIMIT_POLICIES.ADMIN_LISTS,
    );

    // Filter normalization for cursor binding
    const filterState: Record<string, unknown> = {};
    if (query.status) filterState.status = query.status;
    if (query.q) filterState.q = query.q;

    // Cursor validation
    let cursorPayload:
      ReturnType<typeof this.cursorService.decodeAndValidateCursor> | undefined;
    if (query.cursor) {
      cursorPayload = this.cursorService.decodeAndValidateCursor(query.cursor, {
        sort: 'created_at:desc,id:desc',
        filters: filterState,
        scope: actorScope ?? 'admin',
      });
    }

    // Build parameterized query
    const params: unknown[] = [];
    const conditions: string[] = [];

    // Redact search query from standard query logs
    if (query.q) {
      this.logger.debug(
        'Executing admin customer search with query filter [REDACTED]',
      );
      params.push(`%${query.q.toLowerCase()}%`);
      const qIdx = params.length;
      conditions.push(
        `(LOWER(cp.display_name) LIKE $${qIdx} OR LOWER(COALESCE(u.email_normalized, '')) LIKE $${qIdx} OR COALESCE(u.phone_e164, '') LIKE $${qIdx})`,
      );
    }

    if (query.status) {
      params.push(query.status);
      conditions.push(`u.status = $${params.length}`);
    }

    // Keyset cursor pagination condition: (created_at, id) < (cursorCreatedAt, cursorId)
    if (cursorPayload) {
      params.push(new Date(cursorPayload.lastValue as string));
      const valIdx = params.length;
      params.push(cursorPayload.lastId);
      const idIdx = params.length;
      conditions.push(
        `(cp.created_at < $${valIdx} OR (cp.created_at = $${valIdx} AND cp.id < $${idIdx}))`,
      );
    }

    params.push(limit + 1);
    const limitIdx = params.length;

    const whereClause =
      conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : '';

    const sql = `
      SELECT
        cp.id,
        cp.user_id,
        cp.display_name,
        cp.locale,
        cp.created_at,
        u.status,
        u.email_normalized,
        u.phone_e164,
        u.email_verified_at,
        u.phone_verified_at,
        COALESCE(ord.total_orders, 0)::int AS total_orders,
        ord.last_order_at
      FROM customer_profiles cp
      JOIN users u ON cp.user_id = u.id
      LEFT JOIN LATERAL (
        SELECT
          COUNT(o.id) AS total_orders,
          MAX(o.placed_at) AS last_order_at
        FROM orders o
        WHERE o.customer_id = cp.id
      ) ord ON true
      ${whereClause}
      ORDER BY cp.created_at DESC, cp.id DESC
      LIMIT $${limitIdx};
    `;

    const res = await this.db.query<RawCustomerRow>(sql, params);
    const mapped = res.rows.map((row) => this.mapCustomerResponse(row));

    return this.cursorService.buildPage(mapped, limit, (lastItem) => ({
      sort: 'created_at:desc,id:desc',
      lastValue: lastItem.createdAt,
      lastId: lastItem.id,
      filters: filterState,
      scope: actorScope ?? 'admin',
    }));
  }

  /**
   * Retrieves single customer by customer profile ID with bounded order summary.
   * Conforms to API SPECIFICATION.md § 12.1 (GET /admin/customers/{customerId}).
   */
  async getCustomer(
    customerId: string,
  ): Promise<{ customer: AdminCustomerResponse; etag: string }> {
    const customer = await this.fetchCustomerDetail(customerId);
    const etag = this.computeCustomerETag(customer);
    return { customer, etag };
  }

  /**
   * Governed customer status management under UnitOfWork transaction.
   * - Enforces Super Admin governance if customer user has linked staff profile.
   * - Enforces last active Super Admin deactivation guard.
   * - Atomically updates status, increments auth_revision, revokes all sessions,
   *   and writes immutable audit_events row.
   * Conforms to API SPECIFICATION.md § 12.1 (POST /admin/customers/{customerId}/status).
   */
  async updateCustomerStatus(
    customerId: string,
    input: AdminCustomerStatusInput,
    actorStaff: EffectiveStaffAuthority,
    actorUserId: string,
    ifMatchHeader?: string,
  ): Promise<{ customer: AdminCustomerResponse; etag: string }> {
    const correlationId = randomUUID();

    return await this.uow.execute(
      async (ctx: UnitOfWorkContext) => {
        // 1. Lock customer profile and user rows
        const selectRes = await ctx.client.query<RawCustomerRow>(
          `SELECT
             cp.id,
             cp.user_id,
             cp.display_name,
             cp.locale,
             cp.created_at,
             u.status,
             u.email_normalized,
             u.phone_e164,
             u.email_verified_at,
             u.phone_verified_at,
             0 AS total_orders,
             NULL AS last_order_at
           FROM customer_profiles cp
           JOIN users u ON cp.user_id = u.id
           WHERE cp.id = $1
           FOR UPDATE OF cp, u;`,
          [customerId],
        );

        if (selectRes.rowCount === 0 || !selectRes.rows[0]) {
          throw new DomainException('NOT_FOUND', {
            message: 'Customer not found',
          });
        }

        const currentRow = selectRes.rows[0];

        // 2. Reject terminal state transitions
        if (currentRow.status === 'anonymized') {
          throw new DomainException('INVALID_TRANSITION', {
            message:
              'Anonymized customer accounts cannot be modified or reactivated',
          });
        }

        // 3. Reject pending_registration -> active (requires OTP registration challenge)
        if (
          currentRow.status === 'pending_registration' &&
          input.status === 'active'
        ) {
          throw new DomainException('INVALID_TRANSITION', {
            message:
              'Pending registration accounts must complete verification challenge to become active',
          });
        }

        // 4. Validate If-Match if provided (marked 'M' in API Spec)
        if (ifMatchHeader) {
          const currentDetail = await this.fetchCustomerDetail(
            customerId,
            ctx.client,
          );
          const currentETag = this.computeCustomerETag(currentDetail);
          this.etagService.validateIfMatch(ifMatchHeader, currentETag);
        }

        // 5. If status is already identical, return current customer idempotently
        if (currentRow.status === input.status) {
          const customer = await this.fetchCustomerDetail(
            customerId,
            ctx.client,
          );
          const etag = this.computeCustomerETag(customer);
          return { customer, etag };
        }

        // 6. Check staff-linked user governance and last-owner guard
        // "If the selected customer user also has a staff profile, changing its user-level active/disabled status
        // additionally requires Super Admin governance and the last-owner guard."
        await this.lastOwnerService.assertCanDeactivateUser(
          currentRow.user_id,
          actorStaff,
          ctx.client,
        );

        // 7. Update user status and increment auth_revision atomically
        await ctx.client.query(
          `UPDATE users
           SET status = $1,
               auth_revision = auth_revision + 1,
               updated_at = NOW()
           WHERE id = $2;`,
          [input.status, currentRow.user_id],
        );

        // 8. Update customer profile timestamp
        await ctx.client.query(
          `UPDATE customer_profiles
           SET updated_at = NOW()
           WHERE id = $1;`,
          [customerId],
        );

        // 9. Revoke all active sessions across all audiences
        await ctx.client.query(
          `UPDATE auth_sessions
           SET revoked_at = NOW()
           WHERE user_id = $1 AND revoked_at IS NULL;`,
          [currentRow.user_id],
        );

        // 10. Record immutable audit event
        ctx.recordAudit({
          action: 'customer.status_change',
          resourceType: 'customer',
          resourceIdentity: customerId,
          actorUserId,
          actorSnapshot: {
            staffId: actorStaff.staffId,
            role: actorStaff.roleCode,
          },
          beforeRedacted: { status: currentRow.status },
          afterRedacted: { status: input.status },
          reason: input.reason,
          correlationId,
        });

        // 11. Fetch updated customer state and compute fresh ETag
        const updatedCustomer = await this.fetchCustomerDetail(
          customerId,
          ctx.client,
        );
        const newETag = this.computeCustomerETag(updatedCustomer);

        return { customer: updatedCustomer, etag: newETag };
      },
      { correlationId },
    );
  }

  private async fetchCustomerDetail(
    customerId: string,
    client?: PoolClient,
  ): Promise<AdminCustomerResponse> {
    const queryFn = client
      ? (sql: string, params: unknown[]) =>
          client.query<RawCustomerRow>(sql, params)
      : (sql: string, params: unknown[]) =>
          this.db.query<RawCustomerRow>(sql, params);

    const res = await queryFn(
      `SELECT
         cp.id,
         cp.user_id,
         cp.display_name,
         cp.locale,
         cp.created_at,
         u.status,
         u.email_normalized,
         u.phone_e164,
         u.email_verified_at,
         u.phone_verified_at,
         COALESCE(ord.total_orders, 0)::int AS total_orders,
         ord.last_order_at
       FROM customer_profiles cp
       JOIN users u ON cp.user_id = u.id
       LEFT JOIN LATERAL (
         SELECT
           COUNT(o.id) AS total_orders,
           MAX(o.placed_at) AS last_order_at
         FROM orders o
         WHERE o.customer_id = cp.id
       ) ord ON true
       WHERE cp.id = $1;`,
      [customerId],
    );

    if (res.rowCount === 0 || !res.rows[0]) {
      throw new DomainException('NOT_FOUND', {
        message: 'Customer not found',
      });
    }

    return this.mapCustomerResponse(res.rows[0]);
  }

  private mapCustomerResponse(row: RawCustomerRow): AdminCustomerResponse {
    const verifiedContacts: AdminCustomerVerifiedContacts = {};
    if (row.email_verified_at && row.email_normalized) {
      verifiedContacts.email = row.email_normalized;
    }
    if (row.phone_verified_at && row.phone_e164) {
      verifiedContacts.phone = row.phone_e164;
    }

    const orderSummary: AdminCustomerOrderSummary = {
      totalOrders: Number(row.total_orders ?? 0),
      lastOrderAt: row.last_order_at
        ? row.last_order_at instanceof Date
          ? row.last_order_at.toISOString()
          : String(row.last_order_at)
        : null,
    };

    return {
      id: row.id,
      userId: row.user_id,
      displayName: row.display_name,
      locale: row.locale,
      status: row.status,
      verifiedContacts,
      createdAt:
        row.created_at instanceof Date
          ? row.created_at.toISOString()
          : String(row.created_at),
      orderSummary,
    };
  }

  private computeCustomerETag(customer: AdminCustomerResponse): string {
    return this.etagService.computeStateETag('admin_customer', customer.id, {
      status: customer.status,
      displayName: customer.displayName,
      locale: customer.locale,
      totalOrders: customer.orderSummary.totalOrders,
    });
  }
}
