import { Injectable, Logger } from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import { DatabaseService } from '../../platform/database/database.service.js';
import { UnitOfWorkService } from '../../platform/command/unit-of-work.service.js';
import { ETagService } from '../../platform/concurrency/etag.service.js';
import { DomainException } from '../../platform/errors/domain-exception.js';
import type { EffectiveStaffAuthority } from '../../identity/identity.types.js';
import {
  CANONICAL_CONFIGURATION_REGISTRY,
  MAX_HOMEPAGE_GRAPH_BYTES,
  MAX_HOMEPAGE_SECTIONS,
  MAX_HOMEPAGE_TARGETS,
} from './configuration-registry.js';
import type {
  ConfigurationDraftInput,
  ConfigurationSetView,
  ConfigurationVersionView,
  ContentPreview,
  CreateDraftOptions,
  HomepageSectionInput,
  HomepageSectionView,
  PreviewOptions,
  PublicationResult,
  PublicContentPage,
  PublishVersionInput,
  RestoreVersionInput,
} from './configuration.types.js';
import { ConfigurationValidatorService } from './configuration-validator.service.js';
import {
  HomepageGraphService,
  type InMemorySection,
} from './homepage-graph.service.js';

interface InMemoryVersion {
  id: string;
  setId: string;
  version: number;
  payload: Record<string, unknown>;
  homepageSections?: InMemorySection[];
  state: 'draft' | 'published' | 'superseded';
  authoredByStaffId: string;
  publishedByStaffId: string | null;
  publishedAt: string | null;
  restoredFromId: string | null;
  createdAt: string;
}

interface InMemorySet {
  id: string;
  key: string;
  schemaVersion: number;
  revision: number;
  updatedAt: string;
  createdAt: string;
  versions: InMemoryVersion[];
}

@Injectable()
export class ConfigurationService {
  private readonly logger = new Logger(ConfigurationService.name);

  // In-memory store fallback for offline / unit test environments
  private readonly memorySets = new Map<string, InMemorySet>();

  constructor(
    private readonly db: DatabaseService,
    private readonly uow: UnitOfWorkService,
    private readonly etagService: ETagService,
    private readonly validator: ConfigurationValidatorService,
    private readonly homepageGraph: HomepageGraphService,
  ) {}

  /**
   * Asserts staff caller possesses the required permissions for the given key and action.
   */
  assertStaffAccess(
    key: string,
    action: 'view' | 'edit' | 'publish',
    authority: EffectiveStaffAuthority,
  ): void {
    if (authority.isSuperAdmin) {
      return;
    }

    const schema = this.validator.resolveSchema(key);
    const requiredPermissions = schema.permissions[action];

    const hasAll = authority.hasAllPermissions(...requiredPermissions);
    if (!hasAll) {
      throw new DomainException('PERMISSION_DENIED', {
        message: `Insufficient permissions for configuration '${key}' (${action}): required [${requiredPermissions.join(', ')}]`,
      });
    }
  }

  /**
   * Lists configuration sets accessible to the staff member.
   */
  async listSets(
    authority: EffectiveStaffAuthority,
  ): Promise<{ data: ConfigurationSetView[] }> {
    const accessibleKeys = Object.keys(CANONICAL_CONFIGURATION_REGISTRY).filter(
      (k) => {
        try {
          this.assertStaffAccess(k, 'view', authority);
          return true;
        } catch {
          return false;
        }
      },
    );

    const result: ConfigurationSetView[] = [];
    for (const key of accessibleKeys) {
      const { set } = await this.getSetByKey(key, authority);
      result.push(set);
    }

    return { data: result };
  }

  /**
   * Retrieves a configuration set head and its current published version.
   */
  async getSetByKey(
    key: string,
    authority: EffectiveStaffAuthority,
  ): Promise<{ set: ConfigurationSetView; etag: string }> {
    this.assertStaffAccess(key, 'view', authority);
    const schema = this.validator.resolveSchema(key);

    if (this.db.isConfigured()) {
      await this.ensureSetExistsDb(key, schema.currentSchemaVersion);

      const res = await this.db.query<{
        id: string;
        key: string;
        schema_version: number;
        revision: string;
        updated_at: string;
      }>(
        `SELECT id, key, schema_version, revision, updated_at
         FROM configuration_sets
         WHERE key = $1;`,
        [key],
      );

      const row = res.rows[0];
      if (!row) {
        throw new DomainException('NOT_FOUND', {
          message: `Configuration set '${key}' not found.`,
        });
      }

      const revNumber = Number(row.revision);

      // Fetch published version
      const pubRes = await this.db.query<{
        id: string;
        set_id: string;
        version: number;
        payload: Record<string, unknown>;
        state: 'draft' | 'published' | 'superseded';
        authored_by_staff_id: string;
        published_by_staff_id: string | null;
        published_at: string | null;
        restored_from_id: string | null;
        created_at: string;
      }>(
        `SELECT id, set_id, version, payload, state,
                authored_by_staff_id, published_by_staff_id,
                published_at, restored_from_id, created_at
         FROM configuration_versions
         WHERE set_id = $1 AND state = 'published';`,
        [row.id],
      );

      let publishedVersion = pubRes.rows[0]
        ? this.mapVersionView(pubRes.rows[0])
        : null;

      if (publishedVersion && key === 'homepage') {
        const sections = await this.homepageGraph.loadVersionGraph(
          this.db,
          publishedVersion.id,
        );
        publishedVersion = { ...publishedVersion, homepageSections: sections };
      }

      const setView: ConfigurationSetView = {
        id: row.id,
        key: row.key,
        schemaVersion: row.schema_version,
        revision: revNumber,
        publishedVersion,
        propagationStatus: 'current',
        updatedAt: new Date(row.updated_at).toISOString(),
      };

      const etag = this.etagService.computeRevisionETag(
        'configuration_set',
        row.id,
        revNumber,
      );

      return { set: setView, etag };
    }

    // Memory fallback
    const memSet = this.ensureMemorySet(
      key,
      schema.currentSchemaVersion,
      schema.defaultPayload,
    );
    const pubVersion =
      memSet.versions.find((v) => v.state === 'published') ?? null;
    let memPublishedView = pubVersion
      ? this.mapMemoryVersionView(pubVersion)
      : null;
    if (pubVersion && key === 'homepage' && memPublishedView) {
      memPublishedView = {
        ...memPublishedView,
        homepageSections: this.mapMemorySections(
          pubVersion.homepageSections ?? [],
        ),
      };
    }

    const setView: ConfigurationSetView = {
      id: memSet.id,
      key: memSet.key,
      schemaVersion: memSet.schemaVersion,
      revision: memSet.revision,
      publishedVersion: memPublishedView,
      propagationStatus: 'current',
      updatedAt: memSet.updatedAt,
    };

    const etag = this.etagService.computeRevisionETag(
      'configuration_set',
      memSet.id,
      memSet.revision,
    );

    return { set: setView, etag };
  }

  /**
   * Lists historical versions of a configuration set.
   */
  async listVersions(
    key: string,
    authority: EffectiveStaffAuthority,
  ): Promise<{ data: ConfigurationVersionView[] }> {
    this.assertStaffAccess(key, 'view', authority);
    const { set } = await this.getSetByKey(key, authority);

    if (this.db.isConfigured()) {
      const res = await this.db.query<{
        id: string;
        set_id: string;
        version: number;
        payload: Record<string, unknown>;
        state: 'draft' | 'published' | 'superseded';
        authored_by_staff_id: string;
        published_by_staff_id: string | null;
        published_at: string | null;
        restored_from_id: string | null;
        created_at: string;
      }>(
        `SELECT id, set_id, version, payload, state,
                authored_by_staff_id, published_by_staff_id,
                published_at, restored_from_id, created_at
         FROM configuration_versions
         WHERE set_id = $1
         ORDER BY version DESC;`,
        [set.id],
      );

      const views = res.rows.map((r) => this.mapVersionView(r));
      if (key === 'homepage' && views.length > 0) {
        const vIds = views.map((v) => v.id);
        const graphMap = await this.homepageGraph.loadMultipleVersionsGraph(
          this.db,
          vIds,
        );
        for (let i = 0; i < views.length; i++) {
          views[i] = {
            ...views[i],
            homepageSections: graphMap.get(views[i].id) ?? [],
          };
        }
      }

      return { data: views };
    }

    // Memory fallback
    const memSet = this.memorySets.get(key);
    const versions = memSet
      ? [...memSet.versions].sort((a, b) => b.version - a.version)
      : [];
    const views = versions.map((v) => {
      const view = this.mapMemoryVersionView(v);
      if (key === 'homepage') {
        return {
          ...view,
          homepageSections: this.mapMemorySections(v.homepageSections ?? []),
        };
      }
      return view;
    });
    return { data: views };
  }

  /**
   * Creates a new draft version.
   */
  async createDraft(
    key: string,
    authority: EffectiveStaffAuthority,
    options?: CreateDraftOptions,
    ifMatchHeader?: string,
  ): Promise<{ version: ConfigurationVersionView; etag: string }> {
    this.assertStaffAccess(key, 'edit', authority);
    const schema = this.validator.resolveSchema(key);
    const { set, etag: currentSetETag } = await this.getSetByKey(
      key,
      authority,
    );

    if (ifMatchHeader) {
      this.etagService.validateIfMatch(ifMatchHeader, currentSetETag);
    }

    let initialPayload: Record<string, unknown> = schema.defaultPayload;

    if (options?.copyFromVersionId) {
      initialPayload = await this.resolveVersionPayload(
        set.id,
        options.copyFromVersionId,
        key,
      );
    }

    if (this.db.isConfigured()) {
      const nextVerRes = await this.db.query<{ next_version: string }>(
        `SELECT COALESCE(MAX(version), 0) + 1 AS next_version
         FROM configuration_versions
         WHERE set_id = $1;`,
        [set.id],
      );
      const nextVersion = parseInt(nextVerRes.rows[0]?.next_version ?? '1', 10);

      const insertRes = await this.db.query<{
        id: string;
        set_id: string;
        version: number;
        payload: Record<string, unknown>;
        state: 'draft';
        authored_by_staff_id: string;
        published_by_staff_id: null;
        published_at: null;
        restored_from_id: null;
        created_at: string;
      }>(
        `INSERT INTO configuration_versions (
           set_id, version, payload, state, authored_by_staff_id
         ) VALUES ($1, $2, $3, 'draft', $4)
         RETURNING id, set_id, version, payload, state,
                   authored_by_staff_id, published_by_staff_id,
                   published_at, restored_from_id, created_at;`,
        [
          set.id,
          nextVersion,
          JSON.stringify(initialPayload),
          authority.staffId,
        ],
      );

      const createdRow = insertRes.rows[0];
      if (!createdRow) {
        throw new DomainException('INTERNAL_ERROR', {
          message: 'Failed to insert configuration draft version.',
        });
      }

      if (key === 'homepage' && options?.copyFromVersionId) {
        await this.homepageGraph.cloneGraph(
          this.db,
          options.copyFromVersionId,
          createdRow.id,
        );
      }

      let versionView = this.mapVersionView(createdRow);
      if (key === 'homepage') {
        const sections = await this.homepageGraph.loadVersionGraph(
          this.db,
          createdRow.id,
        );
        versionView = { ...versionView, homepageSections: sections };
      }

      const etag = this.etagService.computeAggregateETag(
        'configuration_version',
        versionView.id,
        { revision: versionView.version },
      );

      return { version: versionView, etag };
    }

    // Memory fallback
    const memSet = this.memorySets.get(key)!;
    const nextVer =
      memSet.versions.length > 0
        ? Math.max(...memSet.versions.map((v) => v.version)) + 1
        : 1;

    let clonedMemSections: InMemorySection[] | undefined;
    if (key === 'homepage' && options?.copyFromVersionId) {
      const src = memSet.versions.find(
        (v) => v.id === options.copyFromVersionId,
      );
      if (src?.homepageSections) {
        clonedMemSections = this.homepageGraph.cloneInMemorySections(
          src.homepageSections,
          randomUUID(),
        );
      }
    }

    const newVersionId = randomUUID();
    if (clonedMemSections) {
      for (const s of clonedMemSections) {
        s.configurationVersionId = newVersionId;
      }
    }

    const newMemVersion: InMemoryVersion = {
      id: newVersionId,
      setId: memSet.id,
      version: nextVer,
      payload: initialPayload,
      homepageSections: clonedMemSections,
      state: 'draft',
      authoredByStaffId: authority.staffId,
      publishedByStaffId: null,
      publishedAt: null,
      restoredFromId: null,
      createdAt: new Date().toISOString(),
    };
    memSet.versions.push(newMemVersion);

    let versionView = this.mapMemoryVersionView(newMemVersion);
    if (key === 'homepage') {
      versionView = {
        ...versionView,
        homepageSections: this.mapMemorySections(
          newMemVersion.homepageSections ?? [],
        ),
      };
    }
    const etag = this.etagService.computeAggregateETag(
      'configuration_version',
      versionView.id,
      { revision: versionView.version },
    );
    return { version: versionView, etag };
  }

  /**
   * Updates an existing draft's payload after schema and security validation.
   */
  async updateDraft(
    key: string,
    versionId: string,
    input: ConfigurationDraftInput,
    authority: EffectiveStaffAuthority,
    ifMatchHeader?: string,
  ): Promise<{ version: ConfigurationVersionView; etag: string }> {
    this.assertStaffAccess(key, 'edit', authority);
    const { set } = await this.getSetByKey(key, authority);

    if (this.db.isConfigured()) {
      const verRes = await this.db.query<{
        id: string;
        set_id: string;
        version: number;
        payload: Record<string, unknown>;
        state: 'draft' | 'published' | 'superseded';
        authored_by_staff_id: string;
        published_by_staff_id: string | null;
        published_at: string | null;
        restored_from_id: string | null;
        created_at: string;
      }>(
        `SELECT id, set_id, version, payload, state,
                authored_by_staff_id, published_by_staff_id,
                published_at, restored_from_id, created_at
         FROM configuration_versions
         WHERE id = $1 AND set_id = $2;`,
        [versionId, set.id],
      );

      const row = verRes.rows[0];
      if (!row) {
        throw new DomainException('NOT_FOUND', {
          message: `Configuration version '${versionId}' not found for key '${key}'.`,
        });
      }

      if (row.state !== 'draft') {
        throw new DomainException('INVALID_TRANSITION', {
          message: `Cannot edit configuration version '${versionId}' because it is in '${row.state}' state. Only 'draft' versions can be edited.`,
        });
      }

      const currentETag = this.etagService.computeAggregateETag(
        'configuration_version',
        row.id,
        { revision: row.version },
      );

      if (ifMatchHeader) {
        this.etagService.validateIfMatch(ifMatchHeader, currentETag);
      }

      const validatedPayload = this.validator.validatePayload(
        key,
        input.schemaVersion,
        input.payload,
      );

      let validatedSections: HomepageSectionInput[] | undefined;
      if (key === 'homepage') {
        const entireBodyBytes = Buffer.byteLength(
          JSON.stringify(input),
          'utf-8',
        );
        if (entireBodyBytes > MAX_HOMEPAGE_GRAPH_BYTES) {
          throw new DomainException('VALIDATION_FAILED', {
            message: `Homepage draft payload size (${entireBodyBytes} bytes) exceeds maximum allowable limit of ${MAX_HOMEPAGE_GRAPH_BYTES} bytes.`,
          });
        }
        if (input.homepageSections !== undefined) {
          validatedSections = this.validator.validateHomepageSections(
            input.homepageSections,
            entireBodyBytes,
          );
        }
      }

      const updateRes = await this.db.query<{
        id: string;
        set_id: string;
        version: number;
        payload: Record<string, unknown>;
        state: 'draft';
        authored_by_staff_id: string;
        published_by_staff_id: string | null;
        published_at: string | null;
        restored_from_id: string | null;
        created_at: string;
      }>(
        `UPDATE configuration_versions
         SET payload = $1
         WHERE id = $2
         RETURNING id, set_id, version, payload, state,
                   authored_by_staff_id, published_by_staff_id,
                   published_at, restored_from_id, created_at;`,
        [JSON.stringify(validatedPayload), versionId],
      );

      const updatedRow = updateRes.rows[0];
      if (!updatedRow) {
        throw new DomainException('INTERNAL_ERROR', {
          message: 'Failed to update configuration draft version.',
        });
      }

      if (key === 'homepage' && validatedSections !== undefined) {
        await this.homepageGraph.saveDraftGraph(
          this.db,
          versionId,
          validatedSections,
        );
      }

      let versionView = this.mapVersionView(updatedRow);
      if (key === 'homepage') {
        const sections = await this.homepageGraph.loadVersionGraph(
          this.db,
          versionId,
        );
        versionView = { ...versionView, homepageSections: sections };
      }

      const newETag = this.etagService.computeAggregateETag(
        'configuration_version',
        versionView.id,
        { revision: versionView.version },
      );

      return { version: versionView, etag: newETag };
    }

    // Memory fallback
    const memSet = this.memorySets.get(key)!;
    const version = memSet.versions.find((v) => v.id === versionId);
    if (!version) {
      throw new DomainException('NOT_FOUND', {
        message: `Configuration version '${versionId}' not found.`,
      });
    }

    if (version.state !== 'draft') {
      throw new DomainException('INVALID_TRANSITION', {
        message: `Cannot edit configuration version '${versionId}' in '${version.state}' state.`,
      });
    }

    const currentETag = this.etagService.computeAggregateETag(
      'configuration_version',
      version.id,
      { revision: version.version },
    );

    if (ifMatchHeader) {
      this.etagService.validateIfMatch(ifMatchHeader, currentETag);
    }

    const validatedPayload = this.validator.validatePayload(
      key,
      input.schemaVersion,
      input.payload,
    );

    let memValidatedSections: HomepageSectionInput[] | undefined;
    if (key === 'homepage') {
      const entireBodyBytes = Buffer.byteLength(JSON.stringify(input), 'utf-8');
      if (entireBodyBytes > MAX_HOMEPAGE_GRAPH_BYTES) {
        throw new DomainException('VALIDATION_FAILED', {
          message: `Homepage draft payload size (${entireBodyBytes} bytes) exceeds maximum allowable limit of ${MAX_HOMEPAGE_GRAPH_BYTES} bytes.`,
        });
      }
      if (input.homepageSections !== undefined) {
        memValidatedSections = this.validator.validateHomepageSections(
          input.homepageSections,
          entireBodyBytes,
        );
      }
    }

    version.payload = validatedPayload;
    if (key === 'homepage' && memValidatedSections !== undefined) {
      version.homepageSections = memValidatedSections.map((s) => ({
        id: randomUUID(),
        configurationVersionId: versionId,
        sectionKey: s.sectionKey,
        type: s.type,
        title: { ...s.title },
        enabled: s.enabled,
        sortOrder: s.sortOrder,
        campaignId: s.campaignId ?? null,
        bannerAssetId: s.bannerAssetId ?? null,
        presentation: { ...s.presentation },
        targets: (s.targets ?? []).map((t) => ({
          id: randomUUID(),
          sectionId: '',
          kind: t.kind,
          targetId: t.targetId,
          sortOrder: t.sortOrder,
        })),
      }));
    }

    let versionView = this.mapMemoryVersionView(version);
    if (key === 'homepage') {
      versionView = {
        ...versionView,
        homepageSections: this.mapMemorySections(
          version.homepageSections ?? [],
        ),
      };
    }
    return { version: versionView, etag: currentETag };
  }

  /**
   * Generates a safe preview of a version without modifying live state.
   */
  async previewVersion(
    key: string,
    versionId: string,
    authority: EffectiveStaffAuthority,
    options?: PreviewOptions,
  ): Promise<ContentPreview> {
    this.assertStaffAccess(key, 'view', authority);
    const { set } = await this.getSetByKey(key, authority);

    let payload: Record<string, unknown> = {};

    if (this.db.isConfigured()) {
      const verRes = await this.db.query<{ payload: Record<string, unknown> }>(
        `SELECT payload
         FROM configuration_versions
         WHERE id = $1 AND set_id = $2;`,
        [versionId, set.id],
      );

      if (!verRes.rows[0]) {
        throw new DomainException('NOT_FOUND', {
          message: `Configuration version '${versionId}' not found.`,
        });
      }
      payload = verRes.rows[0].payload;
    } else {
      const memSet = this.memorySets.get(key)!;
      const v = memSet.versions.find((item) => item.id === versionId);
      if (!v) {
        throw new DomainException('NOT_FOUND', {
          message: `Configuration version '${versionId}' not found.`,
        });
      }
      payload = v.payload;
    }

    if (key === 'homepage') {
      if (this.db.isConfigured()) {
        const sections = await this.homepageGraph.loadVersionGraph(
          this.db,
          versionId,
        );
        const resolved = await this.homepageGraph.resolvePreviewGraph(
          this.db,
          sections,
          options?.locale,
        );
        return {
          key,
          versionId,
          sanitizedRenderData: {
            ...payload,
            ...resolved.sanitizedRenderData,
          },
          eligibilityWarnings: resolved.eligibilityWarnings,
          revision: set.revision,
        };
      } else {
        const memSet = this.memorySets.get(key)!;
        const v = memSet.versions.find((item) => item.id === versionId);
        const sections = v?.homepageSections ?? [];
        const sanitizedSections = sections.map((sec) => ({
          sectionKey: sec.sectionKey,
          type: sec.type,
          title:
            sec.title[options?.locale ?? 'bn'] ??
            sec.title.bn ??
            sec.title.en ??
            '',
          enabled: sec.enabled,
          sortOrder: sec.sortOrder,
          campaignId: sec.campaignId,
          bannerAssetId: sec.bannerAssetId,
          presentation: sec.presentation,
          targets: sec.targets.map((t) => ({
            kind: t.kind,
            targetId: t.targetId,
            sortOrder: t.sortOrder,
          })),
        }));
        return {
          key,
          versionId,
          sanitizedRenderData: {
            ...payload,
            sections: sanitizedSections,
          },
          eligibilityWarnings: [],
          revision: set.revision,
        };
      }
    }

    const preview = this.validator.generatePreview(
      key,
      payload,
      options?.locale,
    );

    return {
      key,
      versionId,
      sanitizedRenderData: preview.sanitizedRenderData,
      eligibilityWarnings: preview.eligibilityWarnings,
      revision: set.revision,
    };
  }

  /**
   * Atomically publishes a version under set row lock, verifies If-Match,
   * supersedes old version, increments set revision, writes audit, and enqueues outbox event.
   */
  async publishVersion(
    key: string,
    versionId: string,
    authority: EffectiveStaffAuthority,
    input?: PublishVersionInput,
    ifMatchHeader?: string,
  ): Promise<PublicationResult> {
    this.assertStaffAccess(key, 'publish', authority);

    if (!ifMatchHeader) {
      throw new DomainException('PRECONDITION_REQUIRED', {
        message:
          'Publishing a configuration version requires an If-Match header with the set ETag.',
      });
    }

    if (this.db.isConfigured()) {
      return this.uow.execute(async (ctx) => {
        // 1. Lock the parent configuration set row
        const setRes = await ctx.client.query<{
          id: string;
          key: string;
          schema_version: number;
          revision: string;
        }>(
          `SELECT id, key, schema_version, revision
           FROM configuration_sets
           WHERE key = $1
           FOR UPDATE;`,
          [key],
        );

        const setRow = setRes.rows[0];
        if (!setRow) {
          throw new DomainException('NOT_FOUND', {
            message: `Configuration set '${key}' not found for publication.`,
          });
        }

        const currentRev = Number(setRow.revision);
        const currentETag = this.etagService.computeRevisionETag(
          'configuration_set',
          setRow.id,
          currentRev,
        );

        // 2. Concurrency verification against locked state
        this.etagService.validateIfMatch(ifMatchHeader, currentETag);

        // 3. Verify target version exists and belongs to set
        const verRes = await ctx.client.query<{
          id: string;
          version: number;
          payload: Record<string, unknown>;
          state: string;
        }>(
          `SELECT id, version, payload, state
           FROM configuration_versions
           WHERE id = $1 AND set_id = $2;`,
          [versionId, setRow.id],
        );

        const targetVer = verRes.rows[0];
        if (!targetVer) {
          throw new DomainException('NOT_FOUND', {
            message: `Version '${versionId}' not found for set '${key}'.`,
          });
        }

        // Validate payload again prior to committing to published state
        this.validator.validatePayload(
          key,
          setRow.schema_version,
          targetVer.payload,
        );

        if (key === 'homepage') {
          const sections = await this.homepageGraph.loadVersionGraph(
            ctx.client,
            versionId,
          );
          if (sections.length > MAX_HOMEPAGE_SECTIONS) {
            throw new DomainException('VALIDATION_FAILED', {
              message: `Maximum allowable homepage sections limit (${MAX_HOMEPAGE_SECTIONS}) exceeded. Got ${sections.length}.`,
            });
          }
          const totalTargets = sections.reduce(
            (acc, s) => acc + s.targets.length,
            0,
          );
          if (totalTargets > MAX_HOMEPAGE_TARGETS) {
            throw new DomainException('VALIDATION_FAILED', {
              message: `Maximum allowable homepage targets limit (${MAX_HOMEPAGE_TARGETS}) exceeded. Got ${totalTargets}.`,
            });
          }
        }

        const now = new Date();

        // 4. Supersede currently published version (if any)
        await ctx.client.query(
          `UPDATE configuration_versions
           SET state = 'superseded'
           WHERE set_id = $1 AND state = 'published';`,
          [setRow.id],
        );

        // 5. Mark target version published
        await ctx.client.query(
          `UPDATE configuration_versions
           SET state = 'published',
               published_by_staff_id = $1,
               published_at = $2
           WHERE id = $3;`,
          [authority.staffId, now, versionId],
        );

        // 6. Monotonically increment set revision
        const newRev = currentRev + 1;
        await ctx.client.query(
          `UPDATE configuration_sets
           SET revision = $1, updated_at = $2
           WHERE id = $3;`,
          [newRev, now, setRow.id],
        );

        // 7. Transactional audit record
        ctx.recordAudit({
          actorUserId: authority.userId,
          actorSnapshot: {
            staffId: authority.staffId,
            role: authority.roleCode,
          },
          action: 'configuration.publish',
          resourceType: 'configuration_set',
          resourceIdentity: setRow.id,
          afterRedacted: {
            key,
            versionId,
            version: targetVer.version,
            newRevision: newRev,
            reason: input?.reason ?? null,
          },
          correlationId: ctx.correlationId,
          reason: input?.reason ?? null,
        });

        // 8. Transactional outbox event for cache invalidation
        ctx.recordOutbox({
          eventKey: randomUUID(),
          topic: 'config.published',
          aggregateType: 'configuration_set',
          aggregateIdentity: key,
          payloadVersion: 1,
          payload: {
            key,
            setId: setRow.id,
            versionId,
            revision: newRev,
            publishedAt: now.toISOString(),
          },
        });

        return {
          setId: setRow.id,
          versionId,
          publishedRevision: newRev,
          publishedAt: now.toISOString(),
          propagationStatus: 'propagating',
        };
      });
    }

    // Memory fallback
    const memSet = this.memorySets.get(key)!;
    const currentETag = this.etagService.computeRevisionETag(
      'configuration_set',
      memSet.id,
      memSet.revision,
    );
    this.etagService.validateIfMatch(ifMatchHeader, currentETag);

    const targetVer = memSet.versions.find((v) => v.id === versionId);
    if (!targetVer) {
      throw new DomainException('NOT_FOUND', {
        message: `Version '${versionId}' not found.`,
      });
    }

    this.validator.validatePayload(
      key,
      memSet.schemaVersion,
      targetVer.payload,
    );

    if (key === 'homepage') {
      const sections = targetVer.homepageSections ?? [];
      if (sections.length > MAX_HOMEPAGE_SECTIONS) {
        throw new DomainException('VALIDATION_FAILED', {
          message: `Maximum allowable homepage sections limit (${MAX_HOMEPAGE_SECTIONS}) exceeded. Got ${sections.length}.`,
        });
      }
      const totalTargets = sections.reduce(
        (acc, s) => acc + s.targets.length,
        0,
      );
      if (totalTargets > MAX_HOMEPAGE_TARGETS) {
        throw new DomainException('VALIDATION_FAILED', {
          message: `Maximum allowable homepage targets limit (${MAX_HOMEPAGE_TARGETS}) exceeded. Got ${totalTargets}.`,
        });
      }
    }

    const now = new Date().toISOString();
    for (const v of memSet.versions) {
      if (v.state === 'published') {
        v.state = 'superseded';
      }
    }

    targetVer.state = 'published';
    targetVer.publishedByStaffId = authority.staffId;
    targetVer.publishedAt = now;

    memSet.revision += 1;
    memSet.updatedAt = now;

    return {
      setId: memSet.id,
      versionId,
      publishedRevision: memSet.revision,
      publishedAt: now,
      propagationStatus: 'propagating',
    };
  }

  /**
   * Restores a historical configuration version by creating a NEW published version.
   * Never mutates historical versions.
   */
  async restoreVersion(
    key: string,
    input: RestoreVersionInput,
    authority: EffectiveStaffAuthority,
    ifMatchHeader?: string,
  ): Promise<PublicationResult> {
    this.assertStaffAccess(key, 'publish', authority);

    if (!ifMatchHeader) {
      throw new DomainException('PRECONDITION_REQUIRED', {
        message:
          'Restoring a configuration version requires an If-Match header with the set ETag.',
      });
    }

    if (this.db.isConfigured()) {
      return this.uow.execute(async (ctx) => {
        // 1. Lock the parent set
        const setRes = await ctx.client.query<{
          id: string;
          key: string;
          schema_version: number;
          revision: string;
        }>(
          `SELECT id, key, schema_version, revision
           FROM configuration_sets
           WHERE key = $1
           FOR UPDATE;`,
          [key],
        );

        const setRow = setRes.rows[0];
        if (!setRow) {
          throw new DomainException('NOT_FOUND', {
            message: `Configuration set '${key}' not found.`,
          });
        }

        const currentRev = Number(setRow.revision);
        const currentETag = this.etagService.computeRevisionETag(
          'configuration_set',
          setRow.id,
          currentRev,
        );

        this.etagService.validateIfMatch(ifMatchHeader, currentETag);

        // 2. Fetch source historical version
        const sourceRes = await ctx.client.query<{
          id: string;
          version: number;
          payload: Record<string, unknown>;
        }>(
          `SELECT id, version, payload
           FROM configuration_versions
           WHERE id = $1 AND set_id = $2;`,
          [input.sourceVersionId, setRow.id],
        );

        const sourceRow = sourceRes.rows[0];
        if (!sourceRow) {
          throw new DomainException('NOT_FOUND', {
            message: `Source version '${input.sourceVersionId}' not found for set '${key}'.`,
          });
        }

        this.validator.validatePayload(
          key,
          setRow.schema_version,
          sourceRow.payload,
        );

        // 3. Resolve next version number
        const nextVerRes = await ctx.client.query<{ next_version: string }>(
          `SELECT COALESCE(MAX(version), 0) + 1 AS next_version
           FROM configuration_versions
           WHERE set_id = $1;`,
          [setRow.id],
        );
        const nextVer = parseInt(nextVerRes.rows[0]?.next_version ?? '1', 10);
        const now = new Date();

        // 4. Supersede current published version
        await ctx.client.query(
          `UPDATE configuration_versions
           SET state = 'superseded'
           WHERE set_id = $1 AND state = 'published';`,
          [setRow.id],
        );

        // 5. Insert NEW version row with restored_from_id and state = 'published'
        const insertRes = await ctx.client.query<{ id: string }>(
          `INSERT INTO configuration_versions (
             set_id, version, payload, state,
             authored_by_staff_id, published_by_staff_id,
             published_at, restored_from_id
           ) VALUES ($1, $2, $3, 'published', $4, $4, $5, $6)
           RETURNING id;`,
          [
            setRow.id,
            nextVer,
            JSON.stringify(sourceRow.payload),
            authority.staffId,
            now,
            sourceRow.id,
          ],
        );

        const newVersionId = insertRes.rows[0]?.id;
        if (!newVersionId) {
          throw new DomainException('INTERNAL_ERROR', {
            message: 'Failed to insert restored configuration version.',
          });
        }

        if (key === 'homepage') {
          await this.homepageGraph.cloneGraph(
            ctx.client,
            sourceRow.id,
            newVersionId,
          );
        }

        // 6. Monotonically increment set revision
        const newRev = currentRev + 1;
        await ctx.client.query(
          `UPDATE configuration_sets
           SET revision = $1, updated_at = $2
           WHERE id = $3;`,
          [newRev, now, setRow.id],
        );

        // 7. Transactional audit record
        ctx.recordAudit({
          actorUserId: authority.userId,
          actorSnapshot: {
            staffId: authority.staffId,
            role: authority.roleCode,
          },
          action: 'configuration.restore',
          resourceType: 'configuration_set',
          resourceIdentity: setRow.id,
          afterRedacted: {
            key,
            sourceVersionId: sourceRow.id,
            sourceVersion: sourceRow.version,
            newVersionId,
            newVersion: nextVer,
            newRevision: newRev,
            reason: input.reason,
          },
          correlationId: ctx.correlationId,
          reason: input.reason,
        });

        // 8. Transactional outbox event
        ctx.recordOutbox({
          eventKey: randomUUID(),
          topic: 'config.published',
          aggregateType: 'configuration_set',
          aggregateIdentity: key,
          payloadVersion: 1,
          payload: {
            key,
            setId: setRow.id,
            versionId: newVersionId,
            revision: newRev,
            restoredFromId: sourceRow.id,
            publishedAt: now.toISOString(),
          },
        });

        return {
          setId: setRow.id,
          versionId: newVersionId,
          publishedRevision: newRev,
          publishedAt: now.toISOString(),
          propagationStatus: 'propagating',
        };
      });
    }

    // Memory fallback
    const memSet = this.memorySets.get(key)!;
    const currentETag = this.etagService.computeRevisionETag(
      'configuration_set',
      memSet.id,
      memSet.revision,
    );
    this.etagService.validateIfMatch(ifMatchHeader, currentETag);

    const sourceRow = memSet.versions.find(
      (v) => v.id === input.sourceVersionId,
    );
    if (!sourceRow) {
      throw new DomainException('NOT_FOUND', {
        message: `Source version '${input.sourceVersionId}' not found.`,
      });
    }

    const nextVer = Math.max(...memSet.versions.map((v) => v.version)) + 1;
    const now = new Date().toISOString();

    for (const v of memSet.versions) {
      if (v.state === 'published') {
        v.state = 'superseded';
      }
    }

    let restoredMemSections: InMemorySection[] | undefined;
    if (key === 'homepage') {
      restoredMemSections = this.homepageGraph.cloneInMemorySections(
        sourceRow.homepageSections ?? [],
        randomUUID(),
      );
    }

    const newVersionId = randomUUID();
    if (restoredMemSections) {
      for (const s of restoredMemSections) {
        s.configurationVersionId = newVersionId;
      }
    }

    const newVersion: InMemoryVersion = {
      id: newVersionId,
      setId: memSet.id,
      version: nextVer,
      payload: sourceRow.payload,
      homepageSections: restoredMemSections,
      state: 'published',
      authoredByStaffId: authority.staffId,
      publishedByStaffId: authority.staffId,
      publishedAt: now,
      restoredFromId: sourceRow.id,
      createdAt: now,
    };
    memSet.versions.push(newVersion);

    memSet.revision += 1;
    memSet.updatedAt = now;

    return {
      setId: memSet.id,
      versionId: newVersion.id,
      publishedRevision: memSet.revision,
      publishedAt: now,
      propagationStatus: 'propagating',
    };
  }

  /**
   * Public storefront read method for allowlisted policy pages.
   */
  async getPublicPolicyPage(
    pageKey: string,
    locale: 'bn' | 'en' = 'bn',
  ): Promise<PublicContentPage> {
    const allowlistedPages = [
      'delivery',
      'return',
      'privacy',
      'terms',
      'about',
      'contact',
    ];
    if (!allowlistedPages.includes(pageKey)) {
      throw new DomainException('NOT_FOUND', {
        message: `Policy page '${pageKey}' not found.`,
      });
    }

    let payload: Record<string, unknown> = {};
    let revision = 1;
    let publishedAt = new Date().toISOString();

    if (this.db.isConfigured()) {
      const res = await this.db.query<{
        revision: string;
        published_at: string;
        payload: Record<string, unknown>;
      }>(
        `SELECT cs.revision, cv.published_at, cv.payload
         FROM configuration_sets cs
         JOIN configuration_versions cv ON cv.set_id = cs.id
         WHERE cs.key = 'policies' AND cv.state = 'published';`,
      );

      const row = res.rows[0];
      if (!row) {
        throw new DomainException('NOT_FOUND', {
          message: 'No published policies configuration available.',
        });
      }

      revision = Number(row.revision);
      publishedAt = new Date(row.published_at).toISOString();
      payload = row.payload;
    } else {
      const memSet =
        this.memorySets.get('policies') ??
        this.ensureMemorySet(
          'policies',
          1,
          CANONICAL_CONFIGURATION_REGISTRY.policies.defaultPayload,
        );
      const pub = memSet.versions.find((v) => v.state === 'published');
      if (!pub) {
        throw new DomainException('NOT_FOUND', {
          message: 'No published policies configuration available.',
        });
      }
      revision = memSet.revision;
      publishedAt = pub.publishedAt ?? new Date().toISOString();
      payload = pub.payload;
    }

    const pageData = payload[pageKey] as Record<string, any> | undefined;
    if (!pageData) {
      throw new DomainException('NOT_FOUND', {
        message: `Policy page '${pageKey}' content not defined in published configuration.`,
      });
    }

    const title =
      pageData.title?.[locale] ??
      pageData.title?.bn ??
      pageData.title?.en ??
      pageKey;
    const body =
      pageData.body?.[locale] ?? pageData.body?.bn ?? pageData.body?.en ?? '';

    return {
      key: pageKey,
      title: String(title),
      body: String(body),
      revision,
      publishedAt,
    };
  }

  /**
   * Retrieves the current published version for a given configuration key.
   */
  async getPublishedVersion(key: string): Promise<{
    id: string;
    version: number;
    payload: Record<string, unknown>;
    publishedAt: string | null;
    homepageSections?: HomepageSectionView[];
  } | null> {
    const schema = this.validator.resolveSchema(key);

    if (this.db.isConfigured()) {
      await this.ensureSetExistsDb(key, schema.currentSchemaVersion);

      const pubRes = await this.db.query<{
        id: string;
        set_id: string;
        version: number;
        payload: Record<string, unknown>;
        published_at: string | null;
      }>(
        `SELECT cv.id, cv.set_id, cv.version, cv.payload, cv.published_at
         FROM configuration_versions cv
         JOIN configuration_sets cs ON cs.id = cv.set_id
         WHERE cs.key = $1 AND cv.state = 'published';`,
        [key],
      );

      const row = pubRes.rows[0];
      if (!row) {
        return null;
      }

      let homepageSections: HomepageSectionView[] | undefined;
      if (key === 'homepage') {
        homepageSections = await this.homepageGraph.loadVersionGraph(
          this.db,
          row.id,
        );
      }

      return {
        id: row.id,
        version: row.version,
        payload: row.payload,
        publishedAt: row.published_at
          ? new Date(row.published_at).toISOString()
          : null,
        ...(homepageSections ? { homepageSections } : {}),
      };
    }

    // In-memory fallback
    const memSet = this.ensureMemorySet(
      key,
      schema.currentSchemaVersion,
      schema.defaultPayload,
    );
    const pub = memSet.versions.find((v) => v.state === 'published');
    if (!pub) {
      return null;
    }

    return {
      id: pub.id,
      version: pub.version,
      payload: pub.payload,
      publishedAt: pub.publishedAt,
      homepageSections: pub.homepageSections
        ? this.mapMemorySections(pub.homepageSections)
        : undefined,
    };
  }

  private async ensureSetExistsDb(
    key: string,
    schemaVersion: number,
  ): Promise<void> {
    const existing = await this.db.query(
      `SELECT id FROM configuration_sets WHERE key = $1;`,
      [key],
    );

    if (existing.rowCount === 0) {
      const now = new Date();
      const insertSet = await this.db.query<{ id: string }>(
        `INSERT INTO configuration_sets (key, schema_version, revision, updated_at)
         VALUES ($1, $2, 1, $3)
         ON CONFLICT (key) DO NOTHING
         RETURNING id;`,
        [key, schemaVersion, now],
      );

      const setId = insertSet.rows[0]?.id;
      if (setId) {
        const schema = CANONICAL_CONFIGURATION_REGISTRY[key];
        const defaultPayload = schema ? schema.defaultPayload : {};

        // Also create initial published seed version
        await this.db.query(
          `INSERT INTO configuration_versions (
             set_id, version, payload, state,
             authored_by_staff_id, published_by_staff_id,
             published_at
           ) VALUES (
             $1, 1, $2, 'published',
             '00000000-0000-4000-8000-000000000001',
             '00000000-0000-4000-8000-000000000001',
             $3
           ) ON CONFLICT DO NOTHING;`,
          [setId, JSON.stringify(defaultPayload), now],
        );
      }
    }
  }

  private ensureMemorySet(
    key: string,
    schemaVersion: number,
    defaultPayload: Record<string, unknown>,
  ): InMemorySet {
    let existing = this.memorySets.get(key);
    if (!existing) {
      const setId = randomUUID();
      const now = new Date().toISOString();
      const initialVer: InMemoryVersion = {
        id: randomUUID(),
        setId,
        version: 1,
        payload: defaultPayload,
        state: 'published',
        authoredByStaffId: '00000000-0000-4000-8000-000000000001',
        publishedByStaffId: '00000000-0000-4000-8000-000000000001',
        publishedAt: now,
        restoredFromId: null,
        createdAt: now,
      };

      existing = {
        id: setId,
        key,
        schemaVersion,
        revision: 1,
        updatedAt: now,
        createdAt: now,
        versions: [initialVer],
      };
      this.memorySets.set(key, existing);
    }
    return existing;
  }

  private async resolveVersionPayload(
    setId: string,
    versionId: string,
    key: string,
  ): Promise<Record<string, unknown>> {
    if (this.db.isConfigured()) {
      const res = await this.db.query<{ payload: Record<string, unknown> }>(
        `SELECT payload FROM configuration_versions WHERE id = $1 AND set_id = $2;`,
        [versionId, setId],
      );
      if (!res.rows[0]) {
        throw new DomainException('NOT_FOUND', {
          message: `Source version '${versionId}' to copy from not found for key '${key}'.`,
        });
      }
      return res.rows[0].payload;
    }

    const memSet = this.memorySets.get(key);
    const ver = memSet?.versions.find((v) => v.id === versionId);
    if (!ver) {
      throw new DomainException('NOT_FOUND', {
        message: `Source version '${versionId}' to copy from not found for key '${key}'.`,
      });
    }
    return ver.payload;
  }

  private mapVersionView(row: {
    id: string;
    set_id: string;
    version: number;
    payload: Record<string, unknown>;
    state: 'draft' | 'published' | 'superseded';
    authored_by_staff_id: string;
    published_by_staff_id: string | null;
    published_at: string | null;
    restored_from_id: string | null;
    created_at: string;
  }): ConfigurationVersionView {
    return {
      id: row.id,
      setId: row.set_id,
      version: row.version,
      state: row.state,
      payload: row.payload,
      authoredByStaffId: row.authored_by_staff_id,
      publishedByStaffId: row.published_by_staff_id,
      publishedAt: row.published_at
        ? new Date(row.published_at).toISOString()
        : null,
      restoredFromId: row.restored_from_id,
      createdAt: new Date(row.created_at).toISOString(),
    };
  }

  private mapMemoryVersionView(v: InMemoryVersion): ConfigurationVersionView {
    return {
      id: v.id,
      setId: v.setId,
      version: v.version,
      state: v.state,
      payload: v.payload,
      authoredByStaffId: v.authoredByStaffId,
      publishedByStaffId: v.publishedByStaffId,
      publishedAt: v.publishedAt,
      restoredFromId: v.restoredFromId,
      createdAt: v.createdAt,
    };
  }

  private mapMemorySections(
    sections: InMemorySection[],
  ): HomepageSectionView[] {
    return sections.map((s) => ({
      id: s.id,
      configurationVersionId: s.configurationVersionId,
      sectionKey: s.sectionKey,
      type: s.type,
      title: { ...s.title },
      enabled: s.enabled,
      sortOrder: s.sortOrder,
      campaignId: s.campaignId,
      bannerAssetId: s.bannerAssetId,
      presentation: { ...s.presentation },
      targets: s.targets.map((t) => ({
        id: t.id,
        sectionId: s.id,
        kind: t.kind,
        targetId: t.targetId,
        sortOrder: t.sortOrder,
      })),
    }));
  }
}
