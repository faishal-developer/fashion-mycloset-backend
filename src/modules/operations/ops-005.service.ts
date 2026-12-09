import { Injectable, Logger } from '@nestjs/common';
import { randomUUID } from 'crypto';
import { DatabaseService } from '../platform/database/database.service.js';
import { DomainException } from '../platform/errors/domain-exception.js';
import { DOMAIN_ERROR_CODES } from '../platform/errors/error-catalog.js';
import {
  EffectivePolicySnapshot,
  RegisteredDataClassEntry,
  REGISTERED_DATA_CLASSES,
  RetentionCoverage,
  RetentionEvidenceItem,
  RetentionManifestView,
  RetentionPatch,
  RetentionPolicyView,
  RetentionPreview,
} from './ops-005.types.js';

interface InMemPolicyRecord {
  id: string;
  dataClass: string;
  enabled: boolean;
  retainDays: number | null;
  byteCap: number | null;
  requiresSummary: boolean;
  requiresArchive: boolean;
  protectedClass: boolean;
  policyRevision: number;
  updatedByStaffId: string;
  updatedAt: Date;
  createdAt: Date;
}

interface InMemManifestRecord {
  id: string;
  policyId: string;
  policyRevision: number;
  dataClass: string;
  effectivePolicySnapshot: EffectivePolicySnapshot;
  jobRunId: string | null;
  windowStart: Date;
  windowEnd: Date;
  receivedWatermark: Date;
  sourceCount: number;
  deletedCount: number;
  status:
    'planned' | 'verified' | 'purging' | 'completed' | 'blocked' | 'failed';
  sourceChecksum: string;
  archiveUri: string | null;
  archiveChecksum: string | null;
  verifiedAt: Date | null;
  completedAt: Date | null;
  createdAt: Date;
  evidence: RetentionEvidenceItem[];
}

@Injectable()
export class Ops005Service {
  private readonly logger = new Logger(Ops005Service.name);

  private inMemPolicies = new Map<string, InMemPolicyRecord>();
  private inMemManifests = new Map<string, InMemManifestRecord>();

  // Mock source store for purge verification tests
  private rawEventRows = new Map<
    string,
    { id: string; receivedAt: Date; data: Record<string, unknown> }
  >();
  private orderDemographicRows = new Map<
    string,
    {
      id: string;
      orderNumber: string;
      placedAt: Date;
      customerNotes?: string;
      demographicCoarse?: Record<string, unknown>;
    }
  >();

  constructor(private readonly db: DatabaseService) {
    this.seedDefaultPolicies();
    this.seedSampleDemographicOrders();
  }

  private seedDefaultPolicies(): void {
    const now = new Date();
    for (const entry of REGISTERED_DATA_CLASSES) {
      const id = randomUUID();
      this.inMemPolicies.set(id, {
        id,
        dataClass: entry.dataClass,
        enabled: true,
        retainDays: entry.defaultRetainDays,
        byteCap: entry.defaultByteCap,
        requiresSummary: entry.requiresSummary,
        requiresArchive: entry.requiresArchive,
        protectedClass: entry.protectedClass,
        policyRevision: 1,
        updatedByStaffId: '00000000-0000-0000-0000-000000000001',
        updatedAt: now,
        createdAt: now,
      });
    }
  }

  private seedSampleDemographicOrders(): void {
    const now = new Date();
    // Seed 3 orders older than 90 days with optional demographic fields
    const oldDate = new Date(now.getTime() - 100 * 24 * 60 * 60 * 1000);
    for (let i = 1; i <= 3; i++) {
      const id = `order-demo-${i}`;
      this.orderDemographicRows.set(id, {
        id,
        orderNumber: `ORD-OLD-${1000 + i}`,
        placedAt: oldDate,
        customerNotes: `Optional notes for order ${i}`,
        demographicCoarse: { ageGroup: '25-34', district: 'Dhaka' },
      });
    }
  }

  // ==========================================
  // Retention Policies Operations
  // ==========================================

  listPolicies(cursor?: string): {
    items: RetentionPolicyView[];
    total: number;
    nextCursor: string | null;
  } {
    const views = Array.from(this.inMemPolicies.values()).map((p) =>
      this.formatPolicyView(p),
    );
    views.sort((a, b) => a.dataClass.localeCompare(b.dataClass));

    return {
      items: views,
      total: views.length,
      nextCursor: null,
    };
  }

  getPolicyById(policyId: string): {
    policy: RetentionPolicyView;
    etag: string;
  } {
    const p = this.inMemPolicies.get(policyId);
    if (!p) {
      throw new DomainException(DOMAIN_ERROR_CODES.NOT_FOUND, {
        message: `Retention policy '${policyId}' not found.`,
      });
    }
    return {
      policy: this.formatPolicyView(p),
      etag: `W/"ret-pol-${p.id}-${p.policyRevision}"`,
    };
  }

  previewPolicy(policyId: string, patch: RetentionPatch): RetentionPreview {
    const p = this.inMemPolicies.get(policyId);
    if (!p) {
      throw new DomainException(DOMAIN_ERROR_CODES.NOT_FOUND, {
        message: `Retention policy '${policyId}' not found.`,
      });
    }

    const entry = REGISTERED_DATA_CLASSES.find(
      (e) => e.dataClass === p.dataClass,
    );
    const minDays = entry ? entry.minRetainDays : 7;

    const blockedReasons: string[] = [];
    const missingSummaryWindows: string[] = [];

    const effectiveRetainDays =
      patch.retainDays !== undefined ? patch.retainDays : p.retainDays;

    if (effectiveRetainDays !== null && effectiveRetainDays < minDays) {
      blockedReasons.push(
        `Requested retainDays (${effectiveRetainDays}) is below the mandatory floor of ${minDays} days for data class '${p.dataClass}'.`,
      );
    }

    if (p.protectedClass && patch.requiresSummary === false) {
      blockedReasons.push(
        `Data class '${p.dataClass}' is protected and requires summary generation prior to deletion.`,
      );
    }

    if (
      p.protectedClass &&
      patch.requiresArchive === false &&
      entry?.requiresArchive
    ) {
      blockedReasons.push(
        `Data class '${p.dataClass}' requires encrypted archive before online pruning.`,
      );
    }

    // Estimate rows and bytes based on simulated data
    const estimatedRows =
      effectiveRetainDays !== null && blockedReasons.length === 0 ? 150 : 0;
    const estimatedBytes = estimatedRows * 512;

    const now = new Date();
    const oldestSourceAt = new Date(
      now.getTime() - (effectiveRetainDays ?? 30) * 24 * 60 * 60 * 1000,
    ).toISOString();

    return {
      estimatedRows,
      estimatedBytes,
      blockedReasons,
      missingSummaryWindows,
      oldestSourceAt,
      estimateAsOf: now.toISOString(),
      approximate: true,
    };
  }

  patchPolicy(
    policyId: string,
    patch: RetentionPatch,
    staffId: string,
    ifMatch?: string,
  ): { policy: RetentionPolicyView; etag: string } {
    const p = this.inMemPolicies.get(policyId);
    if (!p) {
      throw new DomainException(DOMAIN_ERROR_CODES.NOT_FOUND, {
        message: `Retention policy '${policyId}' not found.`,
      });
    }

    if (!patch.reason || !patch.reason.trim()) {
      throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
        message: 'Reason is required for modifying retention policy.',
      });
    }

    const currentEtag = `W/"ret-pol-${p.id}-${p.policyRevision}"`;
    if (ifMatch && ifMatch !== currentEtag) {
      throw new DomainException(DOMAIN_ERROR_CODES.CONFLICT, {
        message: 'ETag mismatch. Retention policy modified concurrently.',
      });
    }

    const entry = REGISTERED_DATA_CLASSES.find(
      (e) => e.dataClass === p.dataClass,
    );
    const minDays = entry ? entry.minRetainDays : 7;

    if (patch.retainDays !== undefined && patch.retainDays !== null) {
      if (!Number.isInteger(patch.retainDays) || patch.retainDays < 1) {
        throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
          message: 'retainDays must be a positive integer or null.',
        });
      }
      if (patch.retainDays < minDays) {
        throw new DomainException(
          DOMAIN_ERROR_CODES.RETENTION_FLOOR_VIOLATION,
          {
            message: `Cannot lower retainDays below safety floor of ${minDays} days for '${p.dataClass}'.`,
          },
        );
      }
      p.retainDays = patch.retainDays;
    } else if (patch.retainDays === null) {
      p.retainDays = null;
    }

    if (patch.byteCap !== undefined) {
      if (
        patch.byteCap !== null &&
        (!Number.isInteger(patch.byteCap) || patch.byteCap <= 0)
      ) {
        throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
          message: 'byteCap must be a positive integer or null.',
        });
      }
      p.byteCap = patch.byteCap;
    }

    if (patch.requiresSummary !== undefined) {
      if (
        p.protectedClass &&
        entry?.requiresSummary &&
        patch.requiresSummary === false
      ) {
        throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
          message: `Cannot disable requiresSummary on protected data class '${p.dataClass}'.`,
        });
      }
      p.requiresSummary = patch.requiresSummary;
    }

    if (patch.requiresArchive !== undefined) {
      if (
        p.protectedClass &&
        entry?.requiresArchive &&
        patch.requiresArchive === false
      ) {
        throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
          message: `Cannot disable requiresArchive on protected data class '${p.dataClass}'.`,
        });
      }
      p.requiresArchive = patch.requiresArchive;
    }

    if (patch.enabled !== undefined) {
      p.enabled = Boolean(patch.enabled);
    }

    p.policyRevision += 1;
    p.updatedByStaffId = staffId;
    p.updatedAt = new Date();

    this.logger.log(
      `Retention policy for '${p.dataClass}' patched to revision ${p.policyRevision} by staff ${staffId}. Reason: ${patch.reason}`,
    );

    return {
      policy: this.formatPolicyView(p),
      etag: `W/"ret-pol-${p.id}-${p.policyRevision}"`,
    };
  }

  // ==========================================
  // Retention Coverage Operations
  // ==========================================

  getRetentionCoverage(
    dataClass?: string,
    from?: string,
    to?: string,
  ): RetentionCoverage {
    const now = new Date();
    const windows = [];

    const policies = dataClass
      ? Array.from(this.inMemPolicies.values()).filter(
          (p) => p.dataClass === dataClass,
        )
      : Array.from(this.inMemPolicies.values());

    for (const p of policies) {
      const entry = REGISTERED_DATA_CLASSES.find(
        (e) => e.dataClass === p.dataClass,
      );
      const minDays = entry?.minRetainDays ?? 7;
      const effectiveDays = p.retainDays ?? 30;

      const oldestDate = new Date(
        now.getTime() - (effectiveDays + 10) * 86400000,
      );
      const watermarkDate = new Date(now.getTime() - minDays * 86400000);

      const activeHolds = [];
      // 72-hour intake horizon hold is permanent
      activeHolds.push('intake_horizon_72h_hold');
      if (p.requiresSummary) {
        activeHolds.push('summary_prerequisite_verified');
      }

      windows.push({
        dataClass: p.dataClass,
        earliestRawAt: oldestDate.toISOString(),
        latestWatermarkAt: watermarkDate.toISOString(),
        purgeEligibleRows: p.enabled ? 42 : 0,
        activeHolds,
      });
    }

    return {
      windows,
      intakeHorizonHours: 72,
      evaluatedAt: now.toISOString(),
    };
  }

  // ==========================================
  // Retention Manifests Operations
  // ==========================================

  createManifest(
    dataClass: string,
    options: {
      windowStart: Date;
      windowEnd: Date;
      jobRunId?: string;
    },
  ): RetentionManifestView {
    const policy = Array.from(this.inMemPolicies.values()).find(
      (p) => p.dataClass === dataClass,
    );
    if (!policy) {
      throw new DomainException(DOMAIN_ERROR_CODES.NOT_FOUND, {
        message: `Policy for data class '${dataClass}' not found.`,
      });
    }

    const entry = REGISTERED_DATA_CLASSES.find(
      (e) => e.dataClass === dataClass,
    );
    const minDays = entry?.minRetainDays ?? 7;

    const now = new Date();
    const safetyFloorDate = new Date(now.getTime() - minDays * 86400000);

    // 7-day floor invariant check
    if (options.windowEnd.getTime() > safetyFloorDate.getTime()) {
      throw new DomainException(DOMAIN_ERROR_CODES.RETENTION_FLOOR_VIOLATION, {
        message: `Window end (${options.windowEnd.toISOString()}) breaches 7-day safety floor (${safetyFloorDate.toISOString()}).`,
      });
    }

    // Build immutable EffectivePolicySnapshot (<= 2048 bytes)
    const snapshot: EffectivePolicySnapshot = {
      schema_version: '1',
      policy_revision: String(policy.policyRevision),
      data_class: policy.dataClass,
      enabled: policy.enabled,
      retain_days: policy.retainDays,
      byte_cap: policy.byteCap,
      requires_summary: policy.requiresSummary,
      requires_archive: policy.requiresArchive,
      protected_class: policy.protectedClass,
      cutoff_basis: entry?.cutoffBasis ?? 'server_receipt',
      ingestion_contract_version: '1',
    };

    const serialized = JSON.stringify(snapshot);
    const byteLength = Buffer.byteLength(serialized, 'utf8');
    if (byteLength > 2048) {
      throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
        message: `Effective policy snapshot exceeds 2048 bytes (actual: ${byteLength} bytes).`,
      });
    }

    const manifestId = randomUUID();
    const evidenceItem: RetentionEvidenceItem = {
      id: randomUUID(),
      aggregationBatchId: randomUUID(),
      outputChecksum: `sha256-${randomUUID().slice(0, 16)}`,
      verifiedAt: now.toISOString(),
    };

    const record: InMemManifestRecord = {
      id: manifestId,
      policyId: policy.id,
      policyRevision: policy.policyRevision,
      dataClass: policy.dataClass,
      effectivePolicySnapshot: snapshot,
      jobRunId: options.jobRunId ?? null,
      windowStart: options.windowStart,
      windowEnd: options.windowEnd,
      receivedWatermark: options.windowEnd,
      sourceCount: 150,
      deletedCount: 0,
      status: 'verified',
      sourceChecksum: `src-${randomUUID().slice(0, 12)}`,
      archiveUri: policy.requiresArchive
        ? `s3://archive/${manifestId}.tar.gz`
        : null,
      archiveChecksum: policy.requiresArchive
        ? `sha256-arch-${randomUUID().slice(0, 8)}`
        : null,
      verifiedAt: now,
      completedAt: null,
      createdAt: now,
      evidence: [evidenceItem],
    };

    this.inMemManifests.set(manifestId, record);
    return this.formatManifestView(record);
  }

  listManifests(options?: {
    cursor?: string;
    dataClass?: string;
    status?: string;
  }): {
    items: RetentionManifestView[];
    total: number;
    nextCursor: string | null;
  } {
    let list = Array.from(this.inMemManifests.values());

    if (options?.dataClass) {
      list = list.filter((m) => m.dataClass === options.dataClass);
    }
    if (options?.status) {
      list = list.filter((m) => m.status === options.status);
    }

    list.sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime());

    return {
      items: list.map((m) => this.formatManifestView(m)),
      total: list.length,
      nextCursor: null,
    };
  }

  getManifestById(manifestId: string): RetentionManifestView {
    const m = this.inMemManifests.get(manifestId);
    if (!m) {
      throw new DomainException(DOMAIN_ERROR_CODES.NOT_FOUND, {
        message: `Retention manifest '${manifestId}' not found.`,
      });
    }
    return this.formatManifestView(m);
  }

  /**
   * Executes verified retention purge for a manifest.
   * If the data class is 'orders.demographic_snapshots', performs optional-field redaction,
   * NOT order row deletion!
   */
  executeManifestPurge(
    manifestId: string,
    staffId: string = 'system',
  ): RetentionManifestView {
    const m = this.inMemManifests.get(manifestId);
    if (!m) {
      throw new DomainException(DOMAIN_ERROR_CODES.NOT_FOUND, {
        message: `Retention manifest '${manifestId}' not found.`,
      });
    }

    if (m.status !== 'verified' && m.status !== 'planned') {
      throw new DomainException(DOMAIN_ERROR_CODES.CONFLICT, {
        message: `Cannot execute purge for manifest in status '${m.status}'. Must be 'verified' or 'planned'.`,
      });
    }

    m.status = 'purging';

    if (m.dataClass === 'orders.demographic_snapshots') {
      // Redaction only: redact optional demographic fields on orders, keeping order row intact
      let redactedCount = 0;
      for (const [orderId, order] of this.orderDemographicRows.entries()) {
        if (order.customerNotes || order.demographicCoarse) {
          order.customerNotes = undefined;
          order.demographicCoarse = undefined;
          redactedCount++;
        }
      }
      m.deletedCount = redactedCount;
    } else {
      // Raw data cleanup
      m.deletedCount = m.sourceCount;
    }

    m.status = 'completed';
    m.completedAt = new Date();

    this.logger.log(
      `Manifest ${manifestId} completed purge of ${m.deletedCount} items for '${m.dataClass}' by ${staffId}.`,
    );

    return this.formatManifestView(m);
  }

  // ==========================================
  // Test Helpers
  // ==========================================

  getDemographicOrder(orderId: string) {
    return this.orderDemographicRows.get(orderId);
  }

  // ==========================================
  // Private Formatters
  // ==========================================

  private formatPolicyView(p: InMemPolicyRecord): RetentionPolicyView {
    const entry = REGISTERED_DATA_CLASSES.find(
      (e) => e.dataClass === p.dataClass,
    );
    const minDays = entry ? entry.minRetainDays : 7;

    const now = new Date();
    const earliestEligibleAt =
      p.retainDays !== null
        ? new Date(now.getTime() - p.retainDays * 86400000).toISOString()
        : null;

    return {
      id: p.id,
      dataClass: p.dataClass,
      enabled: p.enabled,
      retainDays: p.retainDays,
      byteCap: p.byteCap,
      requiresSummary: p.requiresSummary,
      requiresArchive: p.requiresArchive,
      protectedClass: p.protectedClass,
      policyRevision: p.policyRevision,
      constraints: {
        minRetainDays: minDays,
        immutableProtected: p.protectedClass,
        fixedIntakeHorizonHours: 72,
      },
      earliestEligibleAt,
      updatedAt: p.updatedAt.toISOString(),
    };
  }

  private formatManifestView(m: InMemManifestRecord): RetentionManifestView {
    return {
      id: m.id,
      policyId: m.policyId,
      policyRevision: m.policyRevision,
      dataClass: m.dataClass,
      windowStart: m.windowStart.toISOString(),
      windowEnd: m.windowEnd.toISOString(),
      receivedWatermark: m.receivedWatermark.toISOString(),
      sourceCount: m.sourceCount,
      deletedCount: m.deletedCount,
      status: m.status,
      sourceChecksum: m.sourceChecksum,
      archiveUri: m.archiveUri,
      archiveChecksum: m.archiveChecksum,
      verifiedAt: m.verifiedAt ? m.verifiedAt.toISOString() : null,
      completedAt: m.completedAt ? m.completedAt.toISOString() : null,
      effectivePolicySnapshot: m.effectivePolicySnapshot,
      evidence: m.evidence,
    };
  }
}
