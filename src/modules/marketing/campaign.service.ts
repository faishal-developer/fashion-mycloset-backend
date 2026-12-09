import { Injectable, Logger } from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import { DatabaseService } from '../platform/database/database.service.js';
import { UnitOfWorkService } from '../platform/command/unit-of-work.service.js';
import { ETagService } from '../platform/concurrency/etag.service.js';
import { CursorService } from '../platform/pagination/cursor.service.js';
import { DomainException } from '../platform/errors/domain-exception.js';
import { DOMAIN_ERROR_CODES } from '../platform/errors/error-catalog.js';
import type { EffectiveStaffAuthority } from '../identity/identity.types.js';
import type { Page } from '../platform/pagination/cursor.types.js';
import { CAMPAIGN_CONSTANTS } from './campaign.constants.js';
import type {
  AdminCampaignQuery,
  CampaignPresentation,
  CampaignStatus,
  CampaignTargetView,
  CampaignView,
  CreateCampaignInput,
  TargetInput,
  TargetKind,
  UpdateCampaignInput,
  UpdateCampaignTargetsInput,
} from './campaign.types.js';

interface CampaignRecord {
  id: string;
  publicCode: string;
  name: string;
  source: string;
  medium: string;
  creative: string | null;
  landingPath: string;
  bannerAssetId: string | null;
  presentation: CampaignPresentation;
  budgetMinor: string;
  currency: string;
  startsAt: string;
  endsAt: string | null;
  status: CampaignStatus;
  revision: number;
  createdAt: string;
  updatedAt: string;
}

interface CampaignTargetRecord {
  id: string;
  campaignId: string;
  productId: string | null;
  collectionId: string | null;
  categoryId: string | null;
  priority: number;
  createdAt: string;
}

@Injectable()
export class CampaignService {
  private readonly logger = new Logger(CampaignService.name);

  // In-memory fallback stores for test and offline environments
  private readonly memoryCampaigns = new Map<string, CampaignRecord>();
  private readonly memoryTargets = new Map<string, CampaignTargetRecord[]>();

  constructor(
    private readonly db: DatabaseService,
    private readonly uow: UnitOfWorkService,
    private readonly etagService: ETagService,
    private readonly cursorService: CursorService,
  ) {}

  /**
   * Resets in-memory fixtures (useful for unit test isolation).
   */
  resetMemoryStore(): void {
    this.memoryCampaigns.clear();
    this.memoryTargets.clear();
  }

  /**
   * Lists campaigns with cursor pagination, optional status filtering, and search text.
   * Conforms to API SPECIFICATION.md § 9.1.
   */
  async listCampaigns(
    query: AdminCampaignQuery,
    authority: EffectiveStaffAuthority,
  ): Promise<Page<CampaignView>> {
    const limit = query.limit ?? CAMPAIGN_CONSTANTS.DEFAULT_LIMIT;
    const canViewBudget =
      authority.isSuperAdmin ||
      authority.hasPermission('finance.manage') ||
      authority.hasPermission('finance.view');

    if (this.db.isConfigured()) {
      let cursorCreatedAt: string | null = null;
      let cursorId: string | null = null;

      if (query.cursor) {
        const decoded = this.cursorService.decodeAndValidateCursor(
          query.cursor,
          {
            sort: 'created_at:desc,id:desc',
            filters: { status: query.status ?? null, q: query.q ?? null },
          },
        );
        cursorCreatedAt = String(decoded.lastValue);
        cursorId = decoded.lastId;
      }

      const params: unknown[] = [];
      const conditions: string[] = [];

      if (query.status) {
        params.push(query.status);
        conditions.push(`c.status = $${params.length}`);
      }

      if (query.q) {
        params.push(`%${query.q}%`);
        conditions.push(
          `(c.name ILIKE $${params.length} OR c.public_code ILIKE $${params.length})`,
        );
      }

      if (cursorCreatedAt !== null && cursorId !== null) {
        params.push(cursorCreatedAt, cursorId);
        conditions.push(
          `(c.created_at < $${params.length - 1} OR (c.created_at = $${params.length - 1} AND c.id < $${params.length}))`,
        );
      }

      const whereClause =
        conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : '';
      params.push(limit + 1);
      const limitIndex = params.length;

      const sql = `
        SELECT
          c.id,
          c.public_code,
          c.name,
          c.source,
          c.medium,
          c.creative,
          c.landing_path,
          c.banner_asset_id,
          c.presentation,
          c.budget_minor,
          c.currency,
          c.starts_at,
          c.ends_at,
          c.status,
          c.revision,
          c.created_at,
          c.updated_at
        FROM campaigns c
        ${whereClause}
        ORDER BY c.created_at DESC, c.id DESC
        LIMIT $${limitIndex};
      `;

      const result = await this.db.query<{
        id: string;
        public_code: string;
        name: string;
        source: string;
        medium: string;
        creative: string | null;
        landing_path: string;
        banner_asset_id: string | null;
        presentation: CampaignPresentation;
        budget_minor: string;
        currency: string;
        starts_at: Date | string;
        ends_at: Date | string | null;
        status: CampaignStatus;
        revision: string | number;
        created_at: Date | string;
        updated_at: Date | string;
      }>(sql, params);

      const rows = result.rows;
      const hasMore = rows.length > limit;
      const pageRows = hasMore ? rows.slice(0, limit) : rows;

      const items: CampaignView[] = pageRows.map((r) =>
        this.mapRowToView(r, canViewBudget),
      );

      let nextCursor: string | null = null;
      if (hasMore && items.length > 0) {
        const last = pageRows[pageRows.length - 1];
        nextCursor = this.cursorService.encodeCursor({
          sort: 'created_at:desc,id:desc',
          lastValue:
            last.created_at instanceof Date
              ? last.created_at.toISOString()
              : last.created_at,
          lastId: last.id,
          filters: { status: query.status ?? null, q: query.q ?? null },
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
    let all = Array.from(this.memoryCampaigns.values());

    if (query.status) {
      all = all.filter((c) => c.status === query.status);
    }
    if (query.q) {
      const qLower = query.q.toLowerCase();
      all = all.filter(
        (c) =>
          c.name.toLowerCase().includes(qLower) ||
          c.publicCode.toLowerCase().includes(qLower),
      );
    }

    all.sort(
      (a, b) =>
        new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime() ||
        b.id.localeCompare(a.id),
    );

    let startIndex = 0;
    if (query.cursor) {
      const decoded = this.cursorService.decodeAndValidateCursor(query.cursor, {
        sort: 'created_at:desc,id:desc',
        filters: { status: query.status ?? null, q: query.q ?? null },
      });
      const idx = all.findIndex((c) => c.id === decoded.lastId);
      if (idx !== -1) {
        startIndex = idx + 1;
      }
    }

    const sliced = all.slice(startIndex, startIndex + limit + 1);
    const hasMore = sliced.length > limit;
    const pageItems = hasMore ? sliced.slice(0, limit) : sliced;

    const data: CampaignView[] = pageItems.map((c) =>
      this.mapRecordToView(c, canViewBudget),
    );

    let nextCursor: string | null = null;
    if (hasMore && pageItems.length > 0) {
      const last = pageItems[pageItems.length - 1];
      nextCursor = this.cursorService.encodeCursor({
        sort: 'created_at:desc,id:desc',
        lastValue: last.createdAt,
        lastId: last.id,
        filters: { status: query.status ?? null, q: query.q ?? null },
      });
    }

    return {
      data,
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
   * Retrieves a single campaign by ID with strong ETag and populated targets.
   * Conforms to API SPECIFICATION.md § 9.1.
   */
  async getCampaignById(
    campaignId: string,
    authority: EffectiveStaffAuthority,
  ): Promise<{ campaign: CampaignView; etag: string }> {
    const canViewBudget =
      authority.isSuperAdmin ||
      authority.hasPermission('finance.manage') ||
      authority.hasPermission('finance.view');

    if (this.db.isConfigured()) {
      const res = await this.db.query<{
        id: string;
        public_code: string;
        name: string;
        source: string;
        medium: string;
        creative: string | null;
        landing_path: string;
        banner_asset_id: string | null;
        presentation: CampaignPresentation;
        budget_minor: string;
        currency: string;
        starts_at: Date | string;
        ends_at: Date | string | null;
        status: CampaignStatus;
        revision: string | number;
        created_at: Date | string;
        updated_at: Date | string;
      }>(
        `SELECT
           c.id, c.public_code, c.name, c.source, c.medium, c.creative,
           c.landing_path, c.banner_asset_id, c.presentation, c.budget_minor,
           c.currency, c.starts_at, c.ends_at, c.status, c.revision,
           c.created_at, c.updated_at
         FROM campaigns c
         WHERE c.id = $1;`,
        [campaignId],
      );

      const row = res.rows[0];
      if (!row) {
        throw new DomainException(DOMAIN_ERROR_CODES.NOT_FOUND, {
          message: `Campaign with ID "${campaignId}" not found.`,
        });
      }

      const targetsRes = await this.db.query<{
        id: string;
        campaign_id: string;
        product_id: string | null;
        collection_id: string | null;
        category_id: string | null;
        priority: number;
        created_at: Date | string;
      }>(
        `SELECT id, campaign_id, product_id, collection_id, category_id, priority, created_at
         FROM campaign_targets
         WHERE campaign_id = $1
         ORDER BY priority ASC, created_at ASC;`,
        [campaignId],
      );

      const targets: CampaignTargetView[] = targetsRes.rows.map((t) =>
        this.mapTargetRowToView(t),
      );

      const view = this.mapRowToView(row, canViewBudget);
      view.targets = targets;

      const etag = this.etagService.computeRevisionETag(
        'campaign',
        campaignId,
        view.revision,
      );

      return { campaign: view, etag };
    }

    // In-memory fallback
    const record = this.memoryCampaigns.get(campaignId);
    if (!record) {
      throw new DomainException(DOMAIN_ERROR_CODES.NOT_FOUND, {
        message: `Campaign with ID "${campaignId}" not found.`,
      });
    }

    const rawTargets = this.memoryTargets.get(campaignId) ?? [];
    const targets: CampaignTargetView[] = rawTargets
      .sort((a, b) => a.priority - b.priority)
      .map((t) => this.mapTargetRecordToView(t));

    const view = this.mapRecordToView(record, canViewBudget);
    view.targets = targets;

    const etag = this.etagService.computeRevisionETag(
      'campaign',
      campaignId,
      view.revision,
    );

    return { campaign: view, etag };
  }

  /**
   * Creates a new campaign record with publicCode uniqueness and finance permission checks.
   * Conforms to API SPECIFICATION.md § 9.1.
   */
  async createCampaign(
    input: CreateCampaignInput,
    authority: EffectiveStaffAuthority,
  ): Promise<{ campaign: CampaignView; etag: string }> {
    const budgetValue = Number(input.budgetMinor ?? '0');
    if (budgetValue > 0) {
      const canManageBudget =
        authority.isSuperAdmin || authority.hasPermission('finance.manage');
      if (!canManageBudget) {
        throw new DomainException(DOMAIN_ERROR_CODES.PERMISSION_DENIED, {
          message:
            'Setting an initial non-zero campaign budget requires finance.manage permission.',
        });
      }
    }

    const canViewBudget =
      authority.isSuperAdmin ||
      authority.hasPermission('finance.manage') ||
      authority.hasPermission('finance.view');

    const now = new Date().toISOString();
    const campaignId = randomUUID();

    if (this.db.isConfigured()) {
      return await this.uow.execute(async (ctx) => {
        // 1. Verify publicCode uniqueness
        const existing = await ctx.client.query<{ id: string }>(
          `SELECT id FROM campaigns WHERE public_code = $1;`,
          [input.publicCode],
        );
        if (existing.rows.length > 0) {
          throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
            message: `Campaign with publicCode "${input.publicCode}" already exists.`,
            details: [
              {
                field: 'publicCode',
                code: 'DUPLICATE_PUBLIC_CODE',
                message: 'Duplicate publicCode',
              },
            ],
          });
        }

        // 2. Insert row
        const insertRes = await ctx.client.query<{
          id: string;
          public_code: string;
          name: string;
          source: string;
          medium: string;
          creative: string | null;
          landing_path: string;
          banner_asset_id: string | null;
          presentation: CampaignPresentation;
          budget_minor: string;
          currency: string;
          starts_at: Date | string;
          ends_at: Date | string | null;
          status: CampaignStatus;
          revision: string | number;
          created_at: Date | string;
          updated_at: Date | string;
        }>(
          `INSERT INTO campaigns (
             id, public_code, name, source, medium, creative,
             landing_path, banner_asset_id, presentation, budget_minor,
             currency, starts_at, ends_at, status, revision,
             created_at, updated_at
           ) VALUES (
             $1, $2, $3, $4, $5, $6,
             $7, $8, $9, $10,
             $11, $12, $13, $14, 1,
             $15, $15
           )
           RETURNING *;`,
          [
            campaignId,
            input.publicCode,
            input.name,
            input.source,
            input.medium,
            input.creative ?? null,
            input.landingPath ?? `/campaigns/${input.publicCode}`,
            input.bannerAssetId ?? null,
            JSON.stringify(input.presentation ?? { layout: 'standard' }),
            input.budgetMinor ?? '0',
            input.currency ?? 'BDT',
            input.startsAt,
            input.endsAt ?? null,
            input.status ?? CAMPAIGN_CONSTANTS.DEFAULT_STATUS,
            now,
          ],
        );

        const row = insertRes.rows[0];
        const view = this.mapRowToView(row, canViewBudget);
        view.targets = [];

        const etag = this.etagService.computeRevisionETag(
          'campaign',
          view.id,
          view.revision,
        );

        return { campaign: view, etag };
      });
    }

    // In-memory fallback
    for (const c of this.memoryCampaigns.values()) {
      if (c.publicCode.toLowerCase() === input.publicCode.toLowerCase()) {
        throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
          message: `Campaign with publicCode "${input.publicCode}" already exists.`,
          details: [
            {
              field: 'publicCode',
              code: 'DUPLICATE_PUBLIC_CODE',
              message: 'Duplicate publicCode',
            },
          ],
        });
      }
    }

    const record: CampaignRecord = {
      id: campaignId,
      publicCode: input.publicCode,
      name: input.name,
      source: input.source,
      medium: input.medium,
      creative: input.creative ?? null,
      landingPath: input.landingPath ?? `/campaigns/${input.publicCode}`,
      bannerAssetId: input.bannerAssetId ?? null,
      presentation: input.presentation ?? { layout: 'standard' },
      budgetMinor: input.budgetMinor ?? '0',
      currency: input.currency ?? 'BDT',
      startsAt: input.startsAt,
      endsAt: input.endsAt ?? null,
      status: input.status ?? CAMPAIGN_CONSTANTS.DEFAULT_STATUS,
      revision: 1,
      createdAt: now,
      updatedAt: now,
    };

    this.memoryCampaigns.set(campaignId, record);
    this.memoryTargets.set(campaignId, []);

    const view = this.mapRecordToView(record, canViewBudget);
    view.targets = [];

    const etag = this.etagService.computeRevisionETag(
      'campaign',
      campaignId,
      view.revision,
    );

    return { campaign: view, etag };
  }

  /**
   * Updates campaign attributes with optimistic concurrency (If-Match) and budget checks.
   * Conforms to API SPECIFICATION.md § 9.1.
   */
  async updateCampaign(
    campaignId: string,
    input: UpdateCampaignInput,
    ifMatch: string | undefined,
    authority: EffectiveStaffAuthority,
  ): Promise<{ campaign: CampaignView; etag: string }> {
    const canViewBudget =
      authority.isSuperAdmin ||
      authority.hasPermission('finance.manage') ||
      authority.hasPermission('finance.view');

    if (this.db.isConfigured()) {
      return await this.uow.execute(async (ctx) => {
        // 1. Lock and load row
        const currentRes = await ctx.client.query<{
          id: string;
          public_code: string;
          name: string;
          source: string;
          medium: string;
          creative: string | null;
          landing_path: string;
          banner_asset_id: string | null;
          presentation: CampaignPresentation;
          budget_minor: string;
          currency: string;
          starts_at: Date | string;
          ends_at: Date | string | null;
          status: CampaignStatus;
          revision: string | number;
          created_at: Date | string;
          updated_at: Date | string;
        }>(`SELECT * FROM campaigns WHERE id = $1 FOR UPDATE;`, [campaignId]);

        const current = currentRes.rows[0];
        if (!current) {
          throw new DomainException(DOMAIN_ERROR_CODES.NOT_FOUND, {
            message: `Campaign with ID "${campaignId}" not found.`,
          });
        }

        const currentRevision = Number(current.revision);
        const currentETag = this.etagService.computeRevisionETag(
          'campaign',
          campaignId,
          currentRevision,
        );

        // 2. Concurrency validation
        this.etagService.validateIfMatch(ifMatch, currentETag);

        // 3. Permission validation for budget modification
        if (
          input.budgetMinor !== undefined &&
          String(input.budgetMinor) !== String(current.budget_minor)
        ) {
          const canManageBudget =
            authority.isSuperAdmin || authority.hasPermission('finance.manage');
          if (!canManageBudget) {
            throw new DomainException(DOMAIN_ERROR_CODES.PERMISSION_DENIED, {
              message:
                'Modifying campaign budget requires finance.manage permission.',
            });
          }
        }

        // 4. Validate publicCode uniqueness if changed
        if (
          input.publicCode !== undefined &&
          input.publicCode !== current.public_code
        ) {
          const existing = await ctx.client.query<{ id: string }>(
            `SELECT id FROM campaigns WHERE public_code = $1 AND id <> $2;`,
            [input.publicCode, campaignId],
          );
          if (existing.rows.length > 0) {
            throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
              message: `Campaign with publicCode "${input.publicCode}" already exists.`,
              details: [
                {
                  field: 'publicCode',
                  code: 'DUPLICATE_PUBLIC_CODE',
                  message: 'Duplicate publicCode',
                },
              ],
            });
          }
        }

        // 5. Cross-field schedule check
        const effectiveStartsAt =
          input.startsAt ??
          (current.starts_at instanceof Date
            ? current.starts_at.toISOString()
            : current.starts_at);
        const effectiveEndsAt =
          input.endsAt !== undefined
            ? input.endsAt
            : current.ends_at
              ? current.ends_at instanceof Date
                ? current.ends_at.toISOString()
                : current.ends_at
              : null;

        if (
          effectiveEndsAt &&
          new Date(effectiveEndsAt).getTime() <=
            new Date(effectiveStartsAt).getTime()
        ) {
          throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
            message: 'endsAt must be strictly after startsAt.',
            details: [
              {
                field: 'endsAt',
                code: 'INVALID_SCHEDULE',
                message: 'endsAt must be strictly greater than startsAt',
              },
            ],
          });
        }

        // 6. Update row and increment revision
        const now = new Date().toISOString();
        const nextRevision = currentRevision + 1;

        const updateRes = await ctx.client.query<{
          id: string;
          public_code: string;
          name: string;
          source: string;
          medium: string;
          creative: string | null;
          landing_path: string;
          banner_asset_id: string | null;
          presentation: CampaignPresentation;
          budget_minor: string;
          currency: string;
          starts_at: Date | string;
          ends_at: Date | string | null;
          status: CampaignStatus;
          revision: string | number;
          created_at: Date | string;
          updated_at: Date | string;
        }>(
          `UPDATE campaigns SET
             public_code = COALESCE($1, public_code),
             name = COALESCE($2, name),
             source = COALESCE($3, source),
             medium = COALESCE($4, medium),
             creative = CASE WHEN $5::boolean THEN $6 ELSE creative END,
             landing_path = CASE WHEN $7::boolean THEN $8 ELSE landing_path END,
             banner_asset_id = CASE WHEN $9::boolean THEN $10::uuid ELSE banner_asset_id END,
             presentation = CASE WHEN $11::boolean THEN $12::jsonb ELSE presentation END,
             budget_minor = COALESCE($13::bigint, budget_minor),
             currency = COALESCE($14, currency),
             starts_at = COALESCE($15::timestamptz, starts_at),
             ends_at = CASE WHEN $16::boolean THEN $17::timestamptz ELSE ends_at END,
             status = COALESCE($18, status),
             revision = $19,
             updated_at = $20
           WHERE id = $21
           RETURNING *;`,
          [
            input.publicCode ?? null,
            input.name ?? null,
            input.source ?? null,
            input.medium ?? null,
            input.creative !== undefined,
            input.creative ?? null,
            input.landingPath !== undefined,
            input.landingPath ?? null,
            input.bannerAssetId !== undefined,
            input.bannerAssetId ?? null,
            input.presentation !== undefined,
            input.presentation ? JSON.stringify(input.presentation) : null,
            input.budgetMinor ? String(input.budgetMinor) : null,
            input.currency ?? null,
            input.startsAt ?? null,
            input.endsAt !== undefined,
            input.endsAt ?? null,
            input.status ?? null,
            nextRevision,
            now,
            campaignId,
          ],
        );

        const updatedRow = updateRes.rows[0];
        const view = this.mapRowToView(updatedRow, canViewBudget);

        // Fetch targets to return full view
        const targetsRes = await ctx.client.query<{
          id: string;
          campaign_id: string;
          product_id: string | null;
          collection_id: string | null;
          category_id: string | null;
          priority: number;
          created_at: Date | string;
        }>(
          `SELECT id, campaign_id, product_id, collection_id, category_id, priority, created_at
           FROM campaign_targets
           WHERE campaign_id = $1
           ORDER BY priority ASC, created_at ASC;`,
          [campaignId],
        );
        view.targets = targetsRes.rows.map((t) => this.mapTargetRowToView(t));

        const etag = this.etagService.computeRevisionETag(
          'campaign',
          campaignId,
          view.revision,
        );

        return { campaign: view, etag };
      });
    }

    // In-memory fallback
    const current = this.memoryCampaigns.get(campaignId);
    if (!current) {
      throw new DomainException(DOMAIN_ERROR_CODES.NOT_FOUND, {
        message: `Campaign with ID "${campaignId}" not found.`,
      });
    }

    const currentETag = this.etagService.computeRevisionETag(
      'campaign',
      campaignId,
      current.revision,
    );
    this.etagService.validateIfMatch(ifMatch, currentETag);

    if (
      input.budgetMinor !== undefined &&
      String(input.budgetMinor) !== current.budgetMinor
    ) {
      const canManageBudget =
        authority.isSuperAdmin || authority.hasPermission('finance.manage');
      if (!canManageBudget) {
        throw new DomainException(DOMAIN_ERROR_CODES.PERMISSION_DENIED, {
          message:
            'Modifying campaign budget requires finance.manage permission.',
        });
      }
    }

    if (
      input.publicCode !== undefined &&
      input.publicCode.toLowerCase() !== current.publicCode.toLowerCase()
    ) {
      for (const [otherId, other] of this.memoryCampaigns.entries()) {
        if (
          otherId !== campaignId &&
          other.publicCode.toLowerCase() === input.publicCode.toLowerCase()
        ) {
          throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
            message: `Campaign with publicCode "${input.publicCode}" already exists.`,
            details: [
              {
                field: 'publicCode',
                code: 'DUPLICATE_PUBLIC_CODE',
                message: 'Duplicate publicCode',
              },
            ],
          });
        }
      }
    }

    const effectiveStartsAt = input.startsAt ?? current.startsAt;
    const effectiveEndsAt =
      input.endsAt !== undefined ? input.endsAt : current.endsAt;
    if (
      effectiveEndsAt &&
      new Date(effectiveEndsAt).getTime() <=
        new Date(effectiveStartsAt).getTime()
    ) {
      throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
        message: 'endsAt must be strictly after startsAt.',
        details: [
          {
            field: 'endsAt',
            code: 'INVALID_SCHEDULE',
            message: 'endsAt must be strictly greater than startsAt',
          },
        ],
      });
    }

    const now = new Date().toISOString();
    const updatedRecord: CampaignRecord = {
      ...current,
      publicCode: input.publicCode ?? current.publicCode,
      name: input.name ?? current.name,
      source: input.source ?? current.source,
      medium: input.medium ?? current.medium,
      creative:
        input.creative !== undefined ? input.creative : current.creative,
      landingPath:
        input.landingPath !== undefined
          ? (input.landingPath ??
            `/campaigns/${input.publicCode ?? current.publicCode}`)
          : current.landingPath,
      bannerAssetId:
        input.bannerAssetId !== undefined
          ? input.bannerAssetId
          : current.bannerAssetId,
      presentation: input.presentation ?? current.presentation,
      budgetMinor: input.budgetMinor ?? current.budgetMinor,
      currency: input.currency ?? current.currency,
      startsAt: effectiveStartsAt,
      endsAt: effectiveEndsAt,
      status: input.status ?? current.status,
      revision: current.revision + 1,
      updatedAt: now,
    };

    this.memoryCampaigns.set(campaignId, updatedRecord);

    const rawTargets = this.memoryTargets.get(campaignId) ?? [];
    const targets = rawTargets
      .sort((a, b) => a.priority - b.priority)
      .map((t) => this.mapTargetRecordToView(t));

    const view = this.mapRecordToView(updatedRecord, canViewBudget);
    view.targets = targets;

    const etag = this.etagService.computeRevisionETag(
      'campaign',
      campaignId,
      view.revision,
    );

    return { campaign: view, etag };
  }

  /**
   * Replaces all targets for a campaign atomically with narrow XOR verification and concurrency checks.
   * Conforms to API SPECIFICATION.md § 9.1.
   */
  async updateCampaignTargets(
    campaignId: string,
    input: UpdateCampaignTargetsInput,
    ifMatch: string | undefined,
    authority: EffectiveStaffAuthority,
  ): Promise<{ campaign: CampaignView; etag: string }> {
    const canViewBudget =
      authority.isSuperAdmin ||
      authority.hasPermission('finance.manage') ||
      authority.hasPermission('finance.view');

    if (this.db.isConfigured()) {
      return await this.uow.execute(async (ctx) => {
        // 1. Lock and load campaign
        const currentRes = await ctx.client.query<{
          id: string;
          public_code: string;
          name: string;
          source: string;
          medium: string;
          creative: string | null;
          landing_path: string;
          banner_asset_id: string | null;
          presentation: CampaignPresentation;
          budget_minor: string;
          currency: string;
          starts_at: Date | string;
          ends_at: Date | string | null;
          status: CampaignStatus;
          revision: string | number;
          created_at: Date | string;
          updated_at: Date | string;
        }>(`SELECT * FROM campaigns WHERE id = $1 FOR UPDATE;`, [campaignId]);

        const current = currentRes.rows[0];
        if (!current) {
          throw new DomainException(DOMAIN_ERROR_CODES.NOT_FOUND, {
            message: `Campaign with ID "${campaignId}" not found.`,
          });
        }

        const currentRevision = Number(current.revision);
        const currentETag = this.etagService.computeRevisionETag(
          'campaign',
          campaignId,
          currentRevision,
        );

        // 2. Concurrency validation
        this.etagService.validateIfMatch(ifMatch, currentETag);

        // 3. Verify target entity existence
        for (const target of input.targets) {
          let tableName = '';
          if (target.kind === 'product') tableName = 'products';
          else if (target.kind === 'collection') tableName = 'collections';
          else if (target.kind === 'category') tableName = 'categories';

          const entityRes = await ctx.client.query<{ id: string }>(
            `SELECT id FROM ${tableName} WHERE id = $1;`,
            [target.targetId],
          );
          if (entityRes.rows.length === 0) {
            throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
              message: `Target ${target.kind} with ID "${target.targetId}" does not exist.`,
              details: [
                {
                  field: 'targets',
                  code: 'TARGET_NOT_FOUND',
                  message: `Referenced ${target.kind} ID not found`,
                },
              ],
            });
          }
        }

        // 4. Delete existing targets
        await ctx.client.query(
          `DELETE FROM campaign_targets WHERE campaign_id = $1;`,
          [campaignId],
        );

        // 5. Insert new targets
        const now = new Date().toISOString();
        for (const target of input.targets) {
          const productId = target.kind === 'product' ? target.targetId : null;
          const collectionId =
            target.kind === 'collection' ? target.targetId : null;
          const categoryId =
            target.kind === 'category' ? target.targetId : null;

          await ctx.client.query(
            `INSERT INTO campaign_targets (
               campaign_id, product_id, collection_id, category_id, priority, created_at
             ) VALUES ($1, $2, $3, $4, $5, $6);`,
            [
              campaignId,
              productId,
              collectionId,
              categoryId,
              target.priority ?? 0,
              now,
            ],
          );
        }

        // 6. Increment revision and update timestamp on campaign
        const nextRevision = currentRevision + 1;
        const updateRes = await ctx.client.query<{
          id: string;
          public_code: string;
          name: string;
          source: string;
          medium: string;
          creative: string | null;
          landing_path: string;
          banner_asset_id: string | null;
          presentation: CampaignPresentation;
          budget_minor: string;
          currency: string;
          starts_at: Date | string;
          ends_at: Date | string | null;
          status: CampaignStatus;
          revision: string | number;
          created_at: Date | string;
          updated_at: Date | string;
        }>(
          `UPDATE campaigns
           SET revision = $1, updated_at = $2
           WHERE id = $3
           RETURNING *;`,
          [nextRevision, now, campaignId],
        );

        const updatedRow = updateRes.rows[0];
        const view = this.mapRowToView(updatedRow, canViewBudget);

        // 7. Load targets
        const targetsRes = await ctx.client.query<{
          id: string;
          campaign_id: string;
          product_id: string | null;
          collection_id: string | null;
          category_id: string | null;
          priority: number;
          created_at: Date | string;
        }>(
          `SELECT id, campaign_id, product_id, collection_id, category_id, priority, created_at
           FROM campaign_targets
           WHERE campaign_id = $1
           ORDER BY priority ASC, created_at ASC;`,
          [campaignId],
        );
        view.targets = targetsRes.rows.map((t) => this.mapTargetRowToView(t));

        const etag = this.etagService.computeRevisionETag(
          'campaign',
          campaignId,
          view.revision,
        );

        return { campaign: view, etag };
      });
    }

    // In-memory fallback
    const current = this.memoryCampaigns.get(campaignId);
    if (!current) {
      throw new DomainException(DOMAIN_ERROR_CODES.NOT_FOUND, {
        message: `Campaign with ID "${campaignId}" not found.`,
      });
    }

    const currentETag = this.etagService.computeRevisionETag(
      'campaign',
      campaignId,
      current.revision,
    );
    this.etagService.validateIfMatch(ifMatch, currentETag);

    const now = new Date().toISOString();
    const newTargets: CampaignTargetRecord[] = input.targets.map((t) => ({
      id: randomUUID(),
      campaignId,
      productId: t.kind === 'product' ? t.targetId : null,
      collectionId: t.kind === 'collection' ? t.targetId : null,
      categoryId: t.kind === 'category' ? t.targetId : null,
      priority: t.priority ?? 0,
      createdAt: now,
    }));

    this.memoryTargets.set(campaignId, newTargets);

    const updatedRecord: CampaignRecord = {
      ...current,
      revision: current.revision + 1,
      updatedAt: now,
    };
    this.memoryCampaigns.set(campaignId, updatedRecord);

    const view = this.mapRecordToView(updatedRecord, canViewBudget);
    view.targets = newTargets
      .sort((a, b) => a.priority - b.priority)
      .map((t) => this.mapTargetRecordToView(t));

    const etag = this.etagService.computeRevisionETag(
      'campaign',
      campaignId,
      view.revision,
    );

    return { campaign: view, etag };
  }

  // --- Internal Mapping Helpers ---

  private mapRowToView(
    row: {
      id: string;
      public_code: string;
      name: string;
      source: string;
      medium: string;
      creative: string | null;
      landing_path: string;
      banner_asset_id: string | null;
      presentation: CampaignPresentation;
      budget_minor: string;
      currency: string;
      starts_at: Date | string;
      ends_at: Date | string | null;
      status: CampaignStatus;
      revision: string | number;
      created_at: Date | string;
      updated_at: Date | string;
    },
    canViewBudget: boolean,
  ): CampaignView {
    const view: CampaignView = {
      id: row.id,
      publicCode: row.public_code,
      name: row.name,
      source: row.source,
      medium: row.medium,
      creative: row.creative,
      landingPath: row.landing_path,
      bannerAssetId: row.banner_asset_id,
      presentation:
        typeof row.presentation === 'string'
          ? JSON.parse(row.presentation)
          : row.presentation,
      currency: row.currency,
      startsAt:
        row.starts_at instanceof Date
          ? row.starts_at.toISOString()
          : row.starts_at,
      endsAt: row.ends_at
        ? row.ends_at instanceof Date
          ? row.ends_at.toISOString()
          : row.ends_at
        : null,
      status: row.status,
      revision: Number(row.revision),
      createdAt:
        row.created_at instanceof Date
          ? row.created_at.toISOString()
          : row.created_at,
      updatedAt:
        row.updated_at instanceof Date
          ? row.updated_at.toISOString()
          : row.updated_at,
    };

    if (canViewBudget) {
      view.budgetMinor = String(row.budget_minor);
    }

    return view;
  }

  private mapRecordToView(
    record: CampaignRecord,
    canViewBudget: boolean,
  ): CampaignView {
    const view: CampaignView = {
      id: record.id,
      publicCode: record.publicCode,
      name: record.name,
      source: record.source,
      medium: record.medium,
      creative: record.creative,
      landingPath: record.landingPath,
      bannerAssetId: record.bannerAssetId,
      presentation: record.presentation,
      currency: record.currency,
      startsAt: record.startsAt,
      endsAt: record.endsAt,
      status: record.status,
      revision: record.revision,
      createdAt: record.createdAt,
      updatedAt: record.updatedAt,
    };

    if (canViewBudget) {
      view.budgetMinor = record.budgetMinor;
    }

    return view;
  }

  private mapTargetRowToView(t: {
    id: string;
    campaign_id: string;
    product_id: string | null;
    collection_id: string | null;
    category_id: string | null;
    priority: number;
    created_at: Date | string;
  }): CampaignTargetView {
    let kind: TargetKind = 'product';
    let targetId = '';

    if (t.product_id) {
      kind = 'product';
      targetId = t.product_id;
    } else if (t.collection_id) {
      kind = 'collection';
      targetId = t.collection_id;
    } else if (t.category_id) {
      kind = 'category';
      targetId = t.category_id;
    }

    return {
      id: t.id,
      campaignId: t.campaign_id,
      kind,
      targetId,
      priority: t.priority,
      createdAt:
        t.created_at instanceof Date
          ? t.created_at.toISOString()
          : t.created_at,
    };
  }

  private mapTargetRecordToView(t: CampaignTargetRecord): CampaignTargetView {
    let kind: TargetKind = 'product';
    let targetId = '';

    if (t.productId) {
      kind = 'product';
      targetId = t.productId;
    } else if (t.collectionId) {
      kind = 'collection';
      targetId = t.collectionId;
    } else if (t.categoryId) {
      kind = 'category';
      targetId = t.categoryId;
    }

    return {
      id: t.id,
      campaignId: t.campaignId,
      kind,
      targetId,
      priority: t.priority,
      createdAt: t.createdAt,
    };
  }
}
