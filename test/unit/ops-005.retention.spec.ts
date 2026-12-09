import { describe, it, expect, beforeEach } from 'vitest';
import { Ops005Service } from '../../src/modules/operations/ops-005.service.js';
import { DatabaseService } from '../../src/modules/platform/database/database.service.js';
import { DomainException } from '../../src/modules/platform/errors/domain-exception.js';
import { DOMAIN_ERROR_CODES } from '../../src/modules/platform/errors/error-catalog.js';

describe('OPS-005: Verified Retention Manifests and Optional-Field Cleanup Unit Tests', () => {
  let retentionService: Ops005Service;

  beforeEach(() => {
    const mockDb = {
      isConfigured: () => false,
      query: async () => ({ rows: [] }),
    } as unknown as DatabaseService;
    retentionService = new Ops005Service(mockDb);
  });

  describe('Policy Catalog & Constraints', () => {
    it('seeds and lists all 13 canonical retention data classes', () => {
      const { items, total } = retentionService.listPolicies();
      expect(total).toBe(13);
      expect(items).toHaveLength(13);

      const classes = items.map((p) => p.dataClass);
      expect(classes).toContain('analytics.visitor_events');
      expect(classes).toContain('analytics.web_vitals');
      expect(classes).toContain('analytics.sessions');
      expect(classes).toContain('orders.demographic_snapshots');
      expect(classes).toContain('operations.application_logs');
      expect(classes).toContain('operations.audit_security_events');
    });

    it('enforces minRetainDays >= 7 on raw behavioral and web-vital classes', () => {
      const { items } = retentionService.listPolicies();
      const visitorPolicy = items.find(
        (p) => p.dataClass === 'analytics.visitor_events',
      )!;
      expect(visitorPolicy.constraints.minRetainDays).toBe(7);
      expect(visitorPolicy.constraints.fixedIntakeHorizonHours).toBe(72);
      expect(visitorPolicy.protectedClass).toBe(true);
      expect(visitorPolicy.requiresSummary).toBe(true);

      const webVitalPolicy = items.find(
        (p) => p.dataClass === 'analytics.web_vitals',
      )!;
      expect(webVitalPolicy.constraints.minRetainDays).toBe(7);
      expect(webVitalPolicy.protectedClass).toBe(true);
    });
  });

  describe('Policy Preview', () => {
    it('previews proposed policy changes without persisting modifications', () => {
      const { items } = retentionService.listPolicies();
      const policy = items.find(
        (p) => p.dataClass === 'analytics.visitor_events',
      )!;

      const preview = retentionService.previewPolicy(policy.id, {
        retainDays: 20,
        reason: 'Preview 20-day retention',
      });

      expect(preview.blockedReasons).toHaveLength(0);
      expect(preview.approximate).toBe(true);
      expect(preview.estimatedRows).toBeGreaterThan(0);

      // Verify original policy was NOT mutated
      const { policy: refreshed } = retentionService.getPolicyById(policy.id);
      expect(refreshed.retainDays).toBe(30);
      expect(refreshed.policyRevision).toBe(1);
    });

    it('identifies floor violation in preview when proposed retainDays < 7', () => {
      const { items } = retentionService.listPolicies();
      const policy = items.find(
        (p) => p.dataClass === 'analytics.visitor_events',
      )!;

      const preview = retentionService.previewPolicy(policy.id, {
        retainDays: 3, // Below 7-day floor
        reason: 'Attempt aggressive cleanup',
      });

      expect(preview.blockedReasons.length).toBeGreaterThan(0);
      expect(preview.blockedReasons[0]).toContain(
        'below the mandatory floor of 7 days',
      );
      expect(preview.estimatedRows).toBe(0);
    });
  });

  describe('Policy Patching & Protection Invariants', () => {
    it('patches retainDays safely above floor, increments revision and updates ETag', () => {
      const { items } = retentionService.listPolicies();
      const policy = items.find(
        (p) => p.dataClass === 'analytics.visitor_events',
      )!;

      const { policy: updated, etag } = retentionService.patchPolicy(
        policy.id,
        {
          retainDays: 21,
          reason: 'Shorten visitor event retention to 21 days',
        },
        'staff-1',
      );

      expect(updated.retainDays).toBe(21);
      expect(updated.policyRevision).toBe(2);
      expect(etag).toBe(`W/"ret-pol-${policy.id}-2"`);
    });

    it('rejects lowering retainDays below 7-day safety floor with RETENTION_FLOOR_VIOLATION', () => {
      const { items } = retentionService.listPolicies();
      const policy = items.find(
        (p) => p.dataClass === 'analytics.visitor_events',
      )!;

      try {
        retentionService.patchPolicy(
          policy.id,
          {
            retainDays: 5, // Below 7-day floor
            reason: 'Attempt 5-day retention',
          },
          'staff-1',
        );
        expect.unreachable('Should have thrown RETENTION_FLOOR_VIOLATION');
      } catch (err: any) {
        expect(err).toBeInstanceOf(DomainException);
        expect(err.code).toBe(DOMAIN_ERROR_CODES.RETENTION_FLOOR_VIOLATION);
      }
    });

    it('rejects disabling requiresSummary on protected data classes', () => {
      const { items } = retentionService.listPolicies();
      const policy = items.find(
        (p) => p.dataClass === 'analytics.visitor_events',
      )!;

      expect(() =>
        retentionService.patchPolicy(
          policy.id,
          {
            requiresSummary: false,
            reason: 'Disable summary requirement',
          },
          'staff-1',
        ),
      ).toThrow(DomainException);
    });

    it('enforces If-Match ETag concurrency validation', () => {
      const { items } = retentionService.listPolicies();
      const policy = items.find(
        (p) => p.dataClass === 'analytics.visitor_events',
      )!;

      expect(() =>
        retentionService.patchPolicy(
          policy.id,
          {
            retainDays: 25,
            reason: 'Concurrent patch',
          },
          'staff-1',
          'W/"ret-pol-stale-tag"',
        ),
      ).toThrow(DomainException);
    });
  });

  describe('Retention Coverage', () => {
    it('returns coverage windows with 72-hour intake horizon and verified watermarks', () => {
      const coverage = retentionService.getRetentionCoverage();
      expect(coverage.intakeHorizonHours).toBe(72);
      expect(coverage.windows.length).toBe(13);

      const visitorCov = coverage.windows.find(
        (w) => w.dataClass === 'analytics.visitor_events',
      )!;
      expect(visitorCov.activeHolds).toContain('intake_horizon_72h_hold');
      expect(visitorCov.activeHolds).toContain('summary_prerequisite_verified');
    });
  });

  describe('Manifest Creation & Frozen Policy Snapshot', () => {
    it('creates verified manifest with frozen policy snapshot under 2048 bytes', () => {
      const now = new Date();
      const windowStart = new Date(now.getTime() - 30 * 86400000);
      const windowEnd = new Date(now.getTime() - 10 * 86400000); // 10 days ago (older than 7d floor)

      const manifest = retentionService.createManifest(
        'analytics.visitor_events',
        {
          windowStart,
          windowEnd,
        },
      );

      expect(manifest.dataClass).toBe('analytics.visitor_events');
      expect(manifest.status).toBe('verified');
      expect(manifest.evidence).toHaveLength(1);

      // Verify all 11 required keys in snapshot
      const snap = manifest.effectivePolicySnapshot;
      expect(snap.schema_version).toBe('1');
      expect(snap).toHaveProperty('policy_revision');
      expect(snap).toHaveProperty('data_class', 'analytics.visitor_events');
      expect(snap).toHaveProperty('enabled');
      expect(snap).toHaveProperty('retain_days');
      expect(snap).toHaveProperty('byte_cap');
      expect(snap).toHaveProperty('requires_summary');
      expect(snap).toHaveProperty('requires_archive');
      expect(snap).toHaveProperty('protected_class');
      expect(snap).toHaveProperty('cutoff_basis');
      expect(snap).toHaveProperty('ingestion_contract_version');

      const byteLength = Buffer.byteLength(JSON.stringify(snap), 'utf8');
      expect(byteLength).toBeLessThanOrEqual(2048);
    });

    it('rejects manifest window end breaching the 7-day floor with RETENTION_FLOOR_VIOLATION', () => {
      const now = new Date();
      const windowStart = new Date(now.getTime() - 10 * 86400000);
      const windowEnd = new Date(now.getTime() - 2 * 86400000); // 2 days ago (breaches 7d floor!)

      try {
        retentionService.createManifest('analytics.visitor_events', {
          windowStart,
          windowEnd,
        });
        expect.unreachable('Should have thrown RETENTION_FLOOR_VIOLATION');
      } catch (err: any) {
        expect(err).toBeInstanceOf(DomainException);
        expect(err.code).toBe(DOMAIN_ERROR_CODES.RETENTION_FLOOR_VIOLATION);
      }
    });
  });

  describe('Demographic Redaction vs Order Row Deletion Invariant', () => {
    it('redacts optional demographic fields on orders without deleting the order rows', () => {
      // Confirm seeded demographic order exists with optional fields
      const before = retentionService.getDemographicOrder('order-demo-1');
      expect(before).toBeDefined();
      expect(before?.customerNotes).toBe('Optional notes for order 1');
      expect(before?.demographicCoarse).toBeDefined();

      const now = new Date();
      const windowStart = new Date(now.getTime() - 120 * 86400000);
      const windowEnd = new Date(now.getTime() - 95 * 86400000);

      const manifest = retentionService.createManifest(
        'orders.demographic_snapshots',
        {
          windowStart,
          windowEnd,
        },
      );

      const completed = retentionService.executeManifestPurge(
        manifest.id,
        'staff-operator',
      );

      expect(completed.status).toBe('completed');
      expect(completed.deletedCount).toBe(3); // 3 orders redacted

      // Verify order row still exists with orderNumber intact, but demographic fields are redacted
      const after = retentionService.getDemographicOrder('order-demo-1');
      expect(after).toBeDefined();
      expect(after?.orderNumber).toBe('ORD-OLD-1001');
      expect(after?.placedAt).toBeDefined();
      expect(after?.customerNotes).toBeUndefined(); // Redacted!
      expect(after?.demographicCoarse).toBeUndefined(); // Redacted!
    });
  });
});
