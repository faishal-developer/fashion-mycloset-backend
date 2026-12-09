import { Injectable } from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import type pg from 'pg';
import { DatabaseService } from '../../platform/database/database.service.js';
import { DomainException } from '../../platform/errors/domain-exception.js';
import {
  MAX_HOMEPAGE_SECTIONS,
  MAX_HOMEPAGE_TARGETS,
} from './configuration-registry.js';
import type {
  HomepageSectionInput,
  HomepageSectionPresentation,
  HomepageSectionType,
  HomepageSectionView,
  HomepageTargetKind,
  HomepageTargetView,
  LocalizedText,
} from './configuration.types.js';

export interface InMemoryTarget {
  id: string;
  sectionId: string;
  kind: HomepageTargetKind;
  targetId: string;
  sortOrder: number;
}

export interface InMemorySection {
  id: string;
  configurationVersionId: string;
  sectionKey: string;
  type: HomepageSectionType;
  title: LocalizedText;
  enabled: boolean;
  sortOrder: number;
  campaignId: string | null;
  bannerAssetId: string | null;
  presentation: HomepageSectionPresentation;
  targets: InMemoryTarget[];
}

export interface Queryable {
  query<R extends pg.QueryResultRow = any>(
    queryText: string,
    values?: any[],
  ): Promise<pg.QueryResult<R>>;
}

@Injectable()
export class HomepageGraphService {
  /**
   * Persists draft homepage sections and targets inside a PostgreSQL database client or pool.
   * Atomically cleans up existing version draft entries and inserts new ones.
   */
  async saveDraftGraph(
    clientOrDb: Queryable,
    versionId: string,
    sections: HomepageSectionInput[],
  ): Promise<void> {
    try {
      // 1. Delete existing targets owned by this version's sections
      await clientOrDb.query(
        `DELETE FROM homepage_section_targets
         WHERE section_id IN (
           SELECT id FROM homepage_sections WHERE configuration_version_id = $1
         );`,
        [versionId],
      );

      // 2. Delete existing sections owned by this version
      await clientOrDb.query(
        `DELETE FROM homepage_sections
         WHERE configuration_version_id = $1;`,
        [versionId],
      );

      // 3. Insert new sections and targets
      for (const s of sections) {
        const sectionId = randomUUID();
        await clientOrDb.query(
          `INSERT INTO homepage_sections (
             id, configuration_version_id, campaign_id, banner_asset_id,
             section_key, section_type, title_i18n, enabled,
             sort_order, presentation
           ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10);`,
          [
            sectionId,
            versionId,
            s.campaignId ?? null,
            s.bannerAssetId ?? null,
            s.sectionKey,
            s.type,
            JSON.stringify(s.title),
            s.enabled,
            s.sortOrder,
            JSON.stringify(s.presentation ?? {}),
          ],
        );

        for (const t of s.targets ?? []) {
          const targetId = randomUUID();
          const productId = t.kind === 'product' ? t.targetId : null;
          const categoryId = t.kind === 'category' ? t.targetId : null;
          const collectionId = t.kind === 'collection' ? t.targetId : null;
          const reviewId = t.kind === 'review' ? t.targetId : null;

          await clientOrDb.query(
            `INSERT INTO homepage_section_targets (
               id, section_id, product_id, category_id,
               collection_id, review_id, sort_order
             ) VALUES ($1, $2, $3, $4, $5, $6, $7);`,
            [
              targetId,
              sectionId,
              productId,
              categoryId,
              collectionId,
              reviewId,
              t.sortOrder,
            ],
          );
        }
      }
    } catch (err: any) {
      if (err instanceof DomainException) {
        throw err;
      }
      if (err?.code === '23503') {
        throw new DomainException('VALIDATION_FAILED', {
          message: `Referenced entity does not exist: ${err.detail ?? err.message}`,
        });
      }
      if (err?.code === '23505') {
        throw new DomainException('VALIDATION_FAILED', {
          message: `Unique constraint violated on homepage section or target: ${err.detail ?? err.message}`,
        });
      }
      throw err;
    }
  }

  /**
   * Loads the complete homepage section and target graph for a configuration version.
   */
  async loadVersionGraph(
    clientOrDb: Queryable,
    versionId: string,
  ): Promise<HomepageSectionView[]> {
    const map = await this.loadMultipleVersionsGraph(clientOrDb, [versionId]);
    return map.get(versionId) ?? [];
  }

  /**
   * Loads homepage graphs for multiple version IDs in bulk (2 database queries total).
   */
  async loadMultipleVersionsGraph(
    clientOrDb: Queryable,
    versionIds: string[],
  ): Promise<Map<string, HomepageSectionView[]>> {
    const resultMap = new Map<string, HomepageSectionView[]>();
    for (const vid of versionIds) {
      resultMap.set(vid, []);
    }

    if (versionIds.length === 0) {
      return resultMap;
    }

    const sectionRes = await clientOrDb.query<{
      id: string;
      configuration_version_id: string;
      campaign_id: string | null;
      banner_asset_id: string | null;
      section_key: string;
      section_type: HomepageSectionType;
      title_i18n: LocalizedText | string;
      enabled: boolean;
      sort_order: number;
      presentation: HomepageSectionPresentation | string;
    }>(
      `SELECT id, configuration_version_id, campaign_id, banner_asset_id,
              section_key, section_type, title_i18n, enabled, sort_order, presentation
       FROM homepage_sections
       WHERE configuration_version_id = ANY($1)
       ORDER BY sort_order ASC, created_at ASC;`,
      [versionIds],
    );

    if (sectionRes.rows.length === 0) {
      return resultMap;
    }

    const sectionIds = sectionRes.rows.map((r: { id: string }) => r.id);
    const targetRes = await clientOrDb.query<{
      id: string;
      section_id: string;
      product_id: string | null;
      category_id: string | null;
      collection_id: string | null;
      review_id: string | null;
      sort_order: number;
    }>(
      `SELECT id, section_id, product_id, category_id, collection_id, review_id, sort_order
       FROM homepage_section_targets
       WHERE section_id = ANY($1)
       ORDER BY sort_order ASC, created_at ASC;`,
      [sectionIds],
    );

    const targetsBySection = new Map<string, HomepageTargetView[]>();
    for (const t of targetRes.rows) {
      const kind: HomepageTargetKind = t.product_id
        ? 'product'
        : t.category_id
          ? 'category'
          : t.collection_id
            ? 'collection'
            : 'review';
      const targetId =
        t.product_id ?? t.category_id ?? t.collection_id ?? t.review_id ?? '';

      const targetView: HomepageTargetView = {
        id: t.id,
        sectionId: t.section_id,
        kind,
        targetId,
        sortOrder: t.sort_order,
      };

      const list = targetsBySection.get(t.section_id) ?? [];
      list.push(targetView);
      targetsBySection.set(t.section_id, list);
    }

    for (const s of sectionRes.rows) {
      const title: LocalizedText =
        typeof s.title_i18n === 'string'
          ? JSON.parse(s.title_i18n)
          : s.title_i18n;
      const presentation: HomepageSectionPresentation =
        typeof s.presentation === 'string'
          ? JSON.parse(s.presentation)
          : (s.presentation ?? {});

      const secView: HomepageSectionView = {
        id: s.id,
        configurationVersionId: s.configuration_version_id,
        sectionKey: s.section_key,
        type: s.section_type,
        title,
        enabled: s.enabled,
        sortOrder: s.sort_order,
        campaignId: s.campaign_id,
        bannerAssetId: s.banner_asset_id,
        presentation,
        targets: targetsBySection.get(s.id) ?? [],
      };

      const list = resultMap.get(s.configuration_version_id) ?? [];
      list.push(secView);
      resultMap.set(s.configuration_version_id, list);
    }

    return resultMap;
  }

  /**
   * Clones all sections and targets from a source configuration version to a target version
   * with new IDs and remapped foreign keys. Enforces launch caps (50 sections, 2000 targets).
   */
  async cloneGraph(
    client: Queryable,
    sourceVersionId: string,
    targetVersionId: string,
  ): Promise<{ sectionCount: number; targetCount: number }> {
    try {
      const sourceSectionsRes = await client.query<{
        id: string;
        campaign_id: string | null;
        banner_asset_id: string | null;
        section_key: string;
        section_type: string;
        title_i18n: any;
        enabled: boolean;
        sort_order: number;
        presentation: any;
      }>(
        `SELECT id, campaign_id, banner_asset_id, section_key, section_type,
                title_i18n, enabled, sort_order, presentation
         FROM homepage_sections
         WHERE configuration_version_id = $1
         ORDER BY sort_order ASC;`,
        [sourceVersionId],
      );

      const sourceSections = sourceSectionsRes.rows;
      if (sourceSections.length > MAX_HOMEPAGE_SECTIONS) {
        throw new DomainException('VALIDATION_FAILED', {
          message: `Source version exceeds maximum allowable homepage sections limit (${MAX_HOMEPAGE_SECTIONS}). Got ${sourceSections.length}.`,
        });
      }

      if (sourceSections.length === 0) {
        return { sectionCount: 0, targetCount: 0 };
      }

      const sourceSectionIds = sourceSections.map((s: { id: string }) => s.id);
      const sourceTargetsRes = await client.query<{
        id: string;
        section_id: string;
        product_id: string | null;
        category_id: string | null;
        collection_id: string | null;
        review_id: string | null;
        sort_order: number;
      }>(
        `SELECT id, section_id, product_id, category_id, collection_id, review_id, sort_order
         FROM homepage_section_targets
         WHERE section_id = ANY($1)
         ORDER BY sort_order ASC;`,
        [sourceSectionIds],
      );

      const sourceTargets = sourceTargetsRes.rows;
      if (sourceTargets.length > MAX_HOMEPAGE_TARGETS) {
        throw new DomainException('VALIDATION_FAILED', {
          message: `Source version exceeds maximum allowable homepage targets limit (${MAX_HOMEPAGE_TARGETS}). Got ${sourceTargets.length}.`,
        });
      }

      const sectionIdMap = new Map<string, string>();
      for (const s of sourceSections) {
        const newSecId = randomUUID();
        sectionIdMap.set(s.id, newSecId);
        await client.query(
          `INSERT INTO homepage_sections (
             id, configuration_version_id, campaign_id, banner_asset_id,
             section_key, section_type, title_i18n, enabled,
             sort_order, presentation
           ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10);`,
          [
            newSecId,
            targetVersionId,
            s.campaign_id,
            s.banner_asset_id,
            s.section_key,
            s.section_type,
            typeof s.title_i18n === 'string'
              ? s.title_i18n
              : JSON.stringify(s.title_i18n),
            s.enabled,
            s.sort_order,
            typeof s.presentation === 'string'
              ? s.presentation
              : JSON.stringify(s.presentation),
          ],
        );
      }

      for (const t of sourceTargets) {
        const newTgtId = randomUUID();
        const newSecId = sectionIdMap.get(t.section_id);
        if (!newSecId) {
          throw new DomainException('VALIDATION_FAILED', {
            message: `Corrupt target section mapping during restore: source section '${t.section_id}' not found in cloned map.`,
          });
        }

        await client.query(
          `INSERT INTO homepage_section_targets (
             id, section_id, product_id, category_id,
             collection_id, review_id, sort_order
           ) VALUES ($1, $2, $3, $4, $5, $6, $7);`,
          [
            newTgtId,
            newSecId,
            t.product_id,
            t.category_id,
            t.collection_id,
            t.review_id,
            t.sort_order,
          ],
        );
      }

      return {
        sectionCount: sourceSections.length,
        targetCount: sourceTargets.length,
      };
    } catch (err: any) {
      if (err instanceof DomainException) {
        throw err;
      }
      if (err?.code === '23503') {
        throw new DomainException('VALIDATION_FAILED', {
          message: `Foreign key constraint failure during homepage graph clone: ${err.detail ?? err.message}`,
        });
      }
      throw err;
    }
  }

  /**
   * Resolves entity eligibility and produces preview render data and warnings.
   */
  async resolvePreviewGraph(
    clientOrDb: Queryable,
    sections: HomepageSectionView[],
    locale: 'bn' | 'en' = 'bn',
  ): Promise<{
    sanitizedRenderData: Record<string, unknown>;
    eligibilityWarnings: string[];
  }> {
    const warnings: string[] = [];

    const productIds: string[] = [];
    const reviewIds: string[] = [];
    const categoryIds: string[] = [];
    const collectionIds: string[] = [];

    for (const sec of sections) {
      for (const tgt of sec.targets) {
        if (tgt.kind === 'product') productIds.push(tgt.targetId);
        else if (tgt.kind === 'review') reviewIds.push(tgt.targetId);
        else if (tgt.kind === 'category') categoryIds.push(tgt.targetId);
        else if (tgt.kind === 'collection') collectionIds.push(tgt.targetId);
      }
    }

    if (productIds.length > 0) {
      const prodRes = await clientOrDb.query<{
        id: string;
        name: string;
        status: string;
        is_archived: boolean;
      }>(
        `SELECT id, name, status, is_archived
         FROM products
         WHERE id = ANY($1);`,
        [productIds],
      );
      const prodMap = new Map(prodRes.rows.map((p) => [p.id, p]));

      for (const pid of productIds) {
        const p = prodMap.get(pid);
        if (!p) {
          warnings.push(`Target product '${pid}' was not found in catalog.`);
        } else if (p.status !== 'published' || p.is_archived) {
          warnings.push(
            `Product '${pid}' (${p.name}) is archived or not published.`,
          );
        }
      }
    }

    if (reviewIds.length > 0) {
      const revRes = await clientOrDb.query<{
        id: string;
        status: string;
        consent_withdrawn_at: string | null;
      }>(
        `SELECT id, status, consent_withdrawn_at
         FROM reviews
         WHERE id = ANY($1);`,
        [reviewIds],
      );
      const revMap = new Map(revRes.rows.map((r) => [r.id, r]));

      for (const rid of reviewIds) {
        const r = revMap.get(rid);
        if (!r) {
          warnings.push(`Target review '${rid}' was not found.`);
        } else if (r.status !== 'approved' || r.consent_withdrawn_at) {
          warnings.push(
            `Review '${rid}' is not approved or customer consent was withdrawn.`,
          );
        }
      }
    }

    if (categoryIds.length > 0) {
      const catRes = await clientOrDb.query<{
        id: string;
        name: string;
        status: string;
      }>(
        `SELECT id, name, status
         FROM categories
         WHERE id = ANY($1);`,
        [categoryIds],
      );
      const catMap = new Map(catRes.rows.map((c) => [c.id, c]));

      for (const cid of categoryIds) {
        const c = catMap.get(cid);
        if (!c) {
          warnings.push(`Target category '${cid}' was not found.`);
        } else if (c.status !== 'active') {
          warnings.push(`Category '${cid}' (${c.name}) is not active.`);
        }
      }
    }

    if (collectionIds.length > 0) {
      const colRes = await clientOrDb.query<{
        id: string;
        name: string;
        status: string;
      }>(
        `SELECT id, name, status
         FROM collections
         WHERE id = ANY($1);`,
        [collectionIds],
      );
      const colMap = new Map(colRes.rows.map((c) => [c.id, c]));

      for (const cid of collectionIds) {
        const c = colMap.get(cid);
        if (!c) {
          warnings.push(`Target collection '${cid}' was not found.`);
        } else if (c.status !== 'published') {
          warnings.push(`Collection '${cid}' (${c.name}) is not published.`);
        }
      }
    }

    const sanitizedSections = sections.map((sec) => ({
      sectionKey: sec.sectionKey,
      type: sec.type,
      title: sec.title[locale] ?? sec.title.bn ?? sec.title.en ?? '',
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
      sanitizedRenderData: { sections: sanitizedSections },
      eligibilityWarnings: warnings,
    };
  }

  /**
   * In-memory cloning helper for testing environments without a live PostgreSQL harness.
   */
  cloneInMemorySections(
    sourceSections: InMemorySection[],
    targetVersionId: string,
  ): InMemorySection[] {
    if (sourceSections.length > MAX_HOMEPAGE_SECTIONS) {
      throw new DomainException('VALIDATION_FAILED', {
        message: `Maximum of ${MAX_HOMEPAGE_SECTIONS} homepage sections exceeded. Got ${sourceSections.length}.`,
      });
    }

    const totalTargets = sourceSections.reduce(
      (sum, s) => sum + s.targets.length,
      0,
    );
    if (totalTargets > MAX_HOMEPAGE_TARGETS) {
      throw new DomainException('VALIDATION_FAILED', {
        message: `Total homepage targets count (${totalTargets}) exceeds maximum allowable limit of ${MAX_HOMEPAGE_TARGETS}.`,
      });
    }

    const cloned: InMemorySection[] = [];
    for (const sec of sourceSections) {
      const newSecId = randomUUID();
      const newTargets: InMemoryTarget[] = sec.targets.map((t) => ({
        id: randomUUID(),
        sectionId: newSecId,
        kind: t.kind,
        targetId: t.targetId,
        sortOrder: t.sortOrder,
      }));

      cloned.push({
        id: newSecId,
        configurationVersionId: targetVersionId,
        sectionKey: sec.sectionKey,
        type: sec.type,
        title: { ...sec.title },
        enabled: sec.enabled,
        sortOrder: sec.sortOrder,
        campaignId: sec.campaignId,
        bannerAssetId: sec.bannerAssetId,
        presentation: { ...sec.presentation },
        targets: newTargets,
      });
    }

    return cloned;
  }
}
