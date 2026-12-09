import { describe, it, expect, vi, beforeEach } from 'vitest';
import { randomUUID, createHash } from 'node:crypto';
import { validateConsentChangeInput } from '../../src/modules/privacy/privacy.dto.js';
import { PrivacyConsentService } from '../../src/modules/privacy/privacy-consent.service.js';
import type { DatabaseService } from '../../src/modules/platform/database/database.service.js';
import { DomainException } from '../../src/modules/platform/errors/domain-exception.js';

describe('PRV-001: Privacy Consent Ledger & Current-Use Gates (Unit Tests)', () => {
  describe('1. DTO Validation (validateConsentChangeInput)', () => {
    it('accepts valid consent change with single decision', () => {
      const input = {
        policyVersion: 'privacy-2026-10',
        decisions: {
          analytics: 'grant',
        },
      };
      const validated = validateConsentChangeInput(input);
      expect(validated.policyVersion).toBe('privacy-2026-10');
      expect(validated.decisions.analytics).toBe('grant');
    });

    it('accepts valid consent change with all 4 user purposes', () => {
      const input = {
        policyVersion: 'privacy-2026-10',
        decisions: {
          analytics: 'grant',
          marketing: 'withdraw',
          restock: 'grant',
          order_demographics: 'withdraw',
        },
      };
      const validated = validateConsentChangeInput(input);
      expect(validated.policyVersion).toBe('privacy-2026-10');
      expect(validated.decisions).toEqual({
        analytics: 'grant',
        marketing: 'withdraw',
        restock: 'grant',
        order_demographics: 'withdraw',
      });
    });

    it('rejects non-object input', () => {
      expect(() => validateConsentChangeInput(null)).toThrow(DomainException);
      expect(() => validateConsentChangeInput('string')).toThrow(
        DomainException,
      );
      expect(() => validateConsentChangeInput([])).toThrow(DomainException);
    });

    it('rejects missing or empty policyVersion', () => {
      expect(() =>
        validateConsentChangeInput({ decisions: { analytics: 'grant' } }),
      ).toThrow(DomainException);

      expect(() =>
        validateConsentChangeInput({
          policyVersion: '   ',
          decisions: { analytics: 'grant' },
        }),
      ).toThrow(DomainException);
    });

    it('rejects policyVersion exceeding 64 characters', () => {
      const longVersion = 'a'.repeat(65);
      expect(() =>
        validateConsentChangeInput({
          policyVersion: longVersion,
          decisions: { analytics: 'grant' },
        }),
      ).toThrow(DomainException);
    });

    it('rejects missing or non-object decisions', () => {
      expect(() =>
        validateConsentChangeInput({
          policyVersion: '2026-10-20',
        }),
      ).toThrow(DomainException);

      expect(() =>
        validateConsentChangeInput({
          policyVersion: '2026-10-20',
          decisions: 'grant',
        }),
      ).toThrow(DomainException);

      expect(() =>
        validateConsentChangeInput({
          policyVersion: '2026-10-20',
          decisions: [],
        }),
      ).toThrow(DomainException);
    });

    it('rejects empty decisions object', () => {
      expect(() =>
        validateConsentChangeInput({
          policyVersion: '2026-10-20',
          decisions: {},
        }),
      ).toThrow(DomainException);
    });

    it('rejects unapproved or non-user purposes', () => {
      expect(() =>
        validateConsentChangeInput({
          policyVersion: '2026-10-20',
          decisions: {
            terms_and_conditions: 'grant',
          },
        }),
      ).toThrow(DomainException);

      expect(() =>
        validateConsentChangeInput({
          policyVersion: '2026-10-20',
          decisions: {
            support: 'grant',
          },
        }),
      ).toThrow(DomainException);

      expect(() =>
        validateConsentChangeInput({
          policyVersion: '2026-10-20',
          decisions: {
            arbitrary_key: 'grant',
          },
        }),
      ).toThrow(DomainException);
    });

    it('rejects invalid decision values', () => {
      expect(() =>
        validateConsentChangeInput({
          policyVersion: '2026-10-20',
          decisions: {
            analytics: 'allow',
          },
        }),
      ).toThrow(DomainException);

      expect(() =>
        validateConsentChangeInput({
          policyVersion: '2026-10-20',
          decisions: {
            analytics: 'deny',
          },
        }),
      ).toThrow(DomainException);

      expect(() =>
        validateConsentChangeInput({
          policyVersion: '2026-10-20',
          decisions: {
            analytics: true,
          },
        }),
      ).toThrow(DomainException);
    });
  });

  describe('2. Consent Ledger State & Querying (PrivacyConsentService)', () => {
    let service: PrivacyConsentService;
    let mockDb: any;
    const consentRows: any[] = [];
    const orders: any[] = [];
    const auditEvents: any[] = [];

    beforeEach(() => {
      consentRows.length = 0;
      orders.length = 0;
      auditEvents.length = 0;

      mockDb = {
        query: vi
          .fn()
          .mockImplementation(async (sql: string, params: any[]) => {
            const norm = sql.replace(/\s+/g, ' ').trim();

            // SELECT DISTINCT ON (purpose)
            if (
              norm.includes('FROM consent_events') &&
              norm.includes('DISTINCT ON (purpose)')
            ) {
              const isCustomer = norm.includes('user_id = $1');
              const target = params[0];

              let matches = consentRows.filter((r) =>
                isCustomer
                  ? r.user_id === target
                  : r.anonymous_subject_hash === target,
              );

              // Sort by purpose, occurred_at DESC, created_at DESC, id DESC
              matches.sort((a, b) => {
                if (a.purpose !== b.purpose)
                  return a.purpose.localeCompare(b.purpose);
                if (b.occurred_at.getTime() !== a.occurred_at.getTime()) {
                  return b.occurred_at.getTime() - a.occurred_at.getTime();
                }
                if (b.created_at.getTime() !== a.created_at.getTime()) {
                  return b.created_at.getTime() - a.created_at.getTime();
                }
                return b.id.localeCompare(a.id);
              });

              // DISTINCT ON (purpose)
              const seenPurposes = new Set<string>();
              const distinct: any[] = [];
              for (const m of matches) {
                if (!seenPurposes.has(m.purpose)) {
                  seenPurposes.add(m.purpose);
                  distinct.push(m);
                }
              }

              return { rows: distinct, rowCount: distinct.length };
            }

            // Single purpose query for hasConsent
            if (
              norm.includes('FROM consent_events') &&
              norm.includes('purpose = $2')
            ) {
              const isCustomer = norm.includes('user_id = $1');
              const target = params[0];
              const purpose = params[1];

              const matches = consentRows.filter(
                (r) =>
                  (isCustomer
                    ? r.user_id === target
                    : r.anonymous_subject_hash === target) &&
                  r.purpose === purpose,
              );

              matches.sort((a, b) => {
                if (b.occurred_at.getTime() !== a.occurred_at.getTime()) {
                  return b.occurred_at.getTime() - a.occurred_at.getTime();
                }
                if (b.created_at.getTime() !== a.created_at.getTime()) {
                  return b.created_at.getTime() - a.created_at.getTime();
                }
                return b.id.localeCompare(a.id);
              });

              const top = matches[0];
              return {
                rows: top
                  ? [
                      {
                        decision: top.decision,
                        policy_version: top.policy_version,
                      },
                    ]
                  : [],
                rowCount: top ? 1 : 0,
              };
            }

            return { rows: [], rowCount: 0 };
          }),

        getClient: vi.fn().mockImplementation(async () => ({
          query: vi
            .fn()
            .mockImplementation(async (sql: string, params: any[]) => {
              const norm = sql.replace(/\s+/g, ' ').trim();
              if (
                norm.startsWith('BEGIN') ||
                norm.startsWith('COMMIT') ||
                norm.startsWith('ROLLBACK')
              ) {
                return { rows: [], rowCount: 0 };
              }

              if (norm.includes('INSERT INTO consent_events')) {
                const row = {
                  id: params[0],
                  user_id: params[1],
                  anonymous_subject_hash: params[2],
                  purpose: params[3],
                  decision: params[4],
                  policy_version: params[5],
                  occurred_at: params[6],
                  source: params[7],
                  created_at: new Date(),
                };
                consentRows.push(row);
                return { rows: [row], rowCount: 1 };
              }

              if (
                norm.includes('UPDATE orders') &&
                (norm.includes('SET demographic_snapshot = NULL') ||
                  norm.includes('demographic_snapshot ='))
              ) {
                const userId = params[1] ?? params[0];
                for (const o of orders) {
                  if (o.user_id === userId) {
                    o.demographic_snapshot = null;
                    o.demographic_consent_id = null;
                  }
                }
                return { rows: [], rowCount: 1 };
              }

              if (norm.includes('INSERT INTO audit_events')) {
                auditEvents.push({
                  id: params[0],
                  aggregate_id: params[1],
                  event_type: 'consent.changed',
                  payload: params[5],
                });
                return { rows: [], rowCount: 1 };
              }

              return { rows: [], rowCount: 0 };
            }),
          release: vi.fn(),
        })),
      };

      service = new PrivacyConsentService(mockDb as unknown as DatabaseService);
    });

    it('returns default unconsented state for new customer with no prior records', async () => {
      const customerId = randomUUID();
      const state = await service.getConsentState({
        type: 'customer',
        userId: customerId,
      });

      expect(state.decisions).toEqual({
        analytics: 'withdraw',
        marketing: 'withdraw',
        restock: 'withdraw',
        order_demographics: 'withdraw',
      });
      expect(state.policyVersion).toBe('2026-10-20');
      expect(state.updatedAt).toBeDefined();
    });

    it('records consent grants and updates effective decisions', async () => {
      const customerId = randomUUID();
      const changeRes = await service.changeConsent(
        { type: 'customer', userId: customerId },
        {
          policyVersion: '2026-10-20',
          decisions: {
            analytics: 'grant',
            marketing: 'grant',
          },
        },
        'web',
      );

      expect(changeRes.decisions.analytics).toBe('grant');
      expect(changeRes.decisions.marketing).toBe('grant');
      expect(changeRes.decisions.restock).toBe('withdraw');
      expect(changeRes.decisions.order_demographics).toBe('withdraw');
      expect(consentRows).toHaveLength(2);
      expect(auditEvents).toHaveLength(1);
    });

    it('supports anonymous browser subject hash ledger isolation', async () => {
      const guestHash = createHash('sha256')
        .update('anonymous-raw-cookie-secret')
        .digest('hex');
      const changeRes = await service.changeConsent(
        { type: 'guest', anonymousSubjectHash: guestHash },
        {
          policyVersion: '2026-10-20',
          decisions: {
            analytics: 'grant',
          },
        },
        'web',
      );

      expect(changeRes.decisions.analytics).toBe('grant');
      expect(consentRows[0].user_id).toBeNull();
      expect(consentRows[0].anonymous_subject_hash).toBe(guestHash);

      // Verify customer query does not see guest choices
      const customerId = randomUUID();
      const custState = await service.getConsentState({
        type: 'customer',
        userId: customerId,
      });
      expect(custState.decisions.analytics).toBe('withdraw');
    });

    it('respects equal-time tie-breaking on identical occurred_at', async () => {
      const customerId = randomUUID();
      const sameTime = new Date('2026-10-26T12:00:00Z');

      // First insert an earlier created row with decision grant
      consentRows.push({
        id: '11111111-1111-4111-8111-111111111111',
        user_id: customerId,
        anonymous_subject_hash: null,
        purpose: 'analytics',
        decision: 'grant',
        policy_version: '2026-10-20',
        occurred_at: sameTime,
        created_at: new Date('2026-10-26T12:00:00.000Z'),
      });

      // Second insert a later created row with decision withdraw at exact same occurred_at
      consentRows.push({
        id: '22222222-2222-4222-8222-222222222222',
        user_id: customerId,
        anonymous_subject_hash: null,
        purpose: 'analytics',
        decision: 'withdraw',
        policy_version: '2026-10-20',
        occurred_at: sameTime,
        created_at: new Date('2026-10-26T12:00:00.050Z'),
      });

      const state = await service.getConsentState({
        type: 'customer',
        userId: customerId,
      });
      expect(state.decisions.analytics).toBe('withdraw');
    });

    it('synchronously redacts demographic snapshots on order_demographics withdrawal', async () => {
      const customerId = randomUUID();
      orders.push({
        id: randomUUID(),
        user_id: customerId,
        demographic_snapshot: { ageBand: '25_34', gender: 'woman' },
        demographic_consent_id: randomUUID(),
      });

      const res = await service.changeConsent(
        { type: 'customer', userId: customerId },
        {
          policyVersion: '2026-10-20',
          decisions: {
            order_demographics: 'withdraw',
          },
        },
        'web',
      );

      expect(res.redaction?.status).toBe('complete');
      expect(orders[0].demographic_snapshot).toBeNull();
      expect(orders[0].demographic_consent_id).toBeNull();
    });
  });

  describe('3. Current-Use Gates (hasConsent & assertConsent)', () => {
    let service: PrivacyConsentService;
    let mockDb: any;
    const consentRows: any[] = [];

    beforeEach(() => {
      consentRows.length = 0;
      mockDb = {
        query: vi
          .fn()
          .mockImplementation(async (_sql: string, params: any[]) => {
            const target = params[0];
            const purpose = params[1];

            const matches = consentRows.filter(
              (r) =>
                (r.user_id === target || r.anonymous_subject_hash === target) &&
                r.purpose === purpose,
            );

            matches.sort(
              (a, b) => b.occurred_at.getTime() - a.occurred_at.getTime(),
            );
            const top = matches[0];
            return {
              rows: top
                ? [
                    {
                      decision: top.decision,
                      policy_version: top.policy_version,
                    },
                  ]
                : [],
              rowCount: top ? 1 : 0,
            };
          }),
      };
      service = new PrivacyConsentService(mockDb as unknown as DatabaseService);
    });

    it('hasConsent returns true for affirmative grant and matching policy version', async () => {
      const userId = randomUUID();
      consentRows.push({
        user_id: userId,
        anonymous_subject_hash: null,
        purpose: 'analytics',
        decision: 'grant',
        policy_version: 'v1.0',
        occurred_at: new Date(),
      });

      const granted = await service.hasConsent(
        { type: 'customer', userId },
        'analytics',
        'v1.0',
      );
      expect(granted).toBe(true);
    });

    it('hasConsent returns false when consent is withdrawn', async () => {
      const userId = randomUUID();
      consentRows.push({
        user_id: userId,
        anonymous_subject_hash: null,
        purpose: 'analytics',
        decision: 'withdraw',
        policy_version: 'v1.0',
        occurred_at: new Date(),
      });

      const granted = await service.hasConsent(
        { type: 'customer', userId },
        'analytics',
      );
      expect(granted).toBe(false);
    });

    it('hasConsent returns false when policy version is outdated', async () => {
      const userId = randomUUID();
      consentRows.push({
        user_id: userId,
        anonymous_subject_hash: null,
        purpose: 'marketing',
        decision: 'grant',
        policy_version: 'v1.0',
        occurred_at: new Date(),
      });

      // Operation requires v2.0
      const granted = await service.hasConsent(
        { type: 'customer', userId },
        'marketing',
        'v2.0',
      );
      expect(granted).toBe(false);
    });

    it('assertConsent throws PERMISSION_DENIED on missing or withdrawn consent', async () => {
      const userId = randomUUID();
      await expect(
        service.assertConsent({ type: 'customer', userId }, 'restock'),
      ).rejects.toThrow(DomainException);
    });

    it('assertConsent succeeds on active grant', async () => {
      const userId = randomUUID();
      consentRows.push({
        user_id: userId,
        anonymous_subject_hash: null,
        purpose: 'restock',
        decision: 'grant',
        policy_version: '2026-10-20',
        occurred_at: new Date(),
      });

      await expect(
        service.assertConsent({ type: 'customer', userId }, 'restock'),
      ).resolves.not.toThrow();
    });
  });
});
