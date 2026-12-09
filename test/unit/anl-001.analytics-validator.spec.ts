import { describe, it, expect, beforeEach } from 'vitest';
import { AnalyticsValidatorService } from '../../src/modules/analytics/analytics-validator.service.js';
import { DomainException } from '../../src/modules/platform/errors/domain-exception.js';
import { DOMAIN_ERROR_CODES } from '../../src/modules/platform/errors/error-catalog.js';
import { randomUUID } from 'node:crypto';

describe('ANL-001 Unit: AnalyticsValidatorService', () => {
  let validator: AnalyticsValidatorService;

  beforeEach(() => {
    validator = new AnalyticsValidatorService();
  });

  describe('validateTrackingSessionInput', () => {
    it('accepts valid input with landingPath and deviceClass', () => {
      const result = validator.validateTrackingSessionInput({
        landingPath: '/products/panjabi-summer',
        deviceClass: 'mobile',
      });
      expect(result.landingPath).toBe('/products/panjabi-summer');
      expect(result.deviceClass).toBe('mobile');
      expect(result.campaignCode).toBeUndefined();
    });

    it('accepts optional campaignCode and normalizes landingPath missing leading slash', () => {
      const result = validator.validateTrackingSessionInput({
        landingPath: 'collections/eid-2026?source=promo',
        deviceClass: 'Desktop',
        campaignCode: 'SUMMER26',
      });
      expect(result.landingPath).toBe('/collections/eid-2026?source=promo');
      expect(result.deviceClass).toBe('desktop');
      expect(result.campaignCode).toBe('SUMMER26');
    });

    it('sanitizes sensitive query params from landingPath', () => {
      const result = validator.validateTrackingSessionInput({
        landingPath: '/checkout?token=secret123&utm_source=facebook&apiKey=abc',
        deviceClass: 'tablet',
      });
      expect(result.landingPath).toBe('/checkout?utm_source=facebook');
    });

    it('rejects unknown payload keys with VALIDATION_FAILED (422)', () => {
      expect(() =>
        validator.validateTrackingSessionInput({
          landingPath: '/',
          deviceClass: 'desktop',
          unexpectedKey: 'malicious',
        }),
      ).toThrowError(DomainException);

      try {
        validator.validateTrackingSessionInput({
          landingPath: '/',
          deviceClass: 'desktop',
          unexpectedKey: 'malicious',
        });
      } catch (err: any) {
        expect(err.code).toBe(DOMAIN_ERROR_CODES.VALIDATION_FAILED);
      }
    });

    it('rejects missing or empty landingPath', () => {
      expect(() =>
        validator.validateTrackingSessionInput({
          landingPath: '   ',
          deviceClass: 'desktop',
        }),
      ).toThrow(DomainException);
    });

    it('rejects missing or empty deviceClass', () => {
      expect(() =>
        validator.validateTrackingSessionInput({
          landingPath: '/home',
          deviceClass: '',
        }),
      ).toThrow(DomainException);
    });

    it('rejects non-object payload', () => {
      expect(() => validator.validateTrackingSessionInput(null)).toThrow(
        DomainException,
      );
      expect(() => validator.validateTrackingSessionInput(['invalid'])).toThrow(
        DomainException,
      );
      expect(() => validator.validateTrackingSessionInput('string')).toThrow(
        DomainException,
      );
    });
  });

  describe('validateEventBatchEnvelope', () => {
    it('accepts valid envelope with 1 to 20 events', () => {
      const result = validator.validateEventBatchEnvelope({
        events: [
          {
            eventKey: `${Date.now()}:${randomUUID()}`,
            type: 'product_view',
            occurredAt: new Date().toISOString(),
          },
        ],
      });
      expect(result.events.length).toBe(1);
    });

    it('rejects empty events array', () => {
      expect(() =>
        validator.validateEventBatchEnvelope({ events: [] }),
      ).toThrow(DomainException);
    });

    it('rejects batch exceeding 20 events', () => {
      const events = Array.from({ length: 21 }, () => ({
        eventKey: `${Date.now()}:${randomUUID()}`,
        type: 'product_view',
        occurredAt: new Date().toISOString(),
      }));
      expect(() => validator.validateEventBatchEnvelope({ events })).toThrow(
        DomainException,
      );
    });

    it('rejects unknown envelope properties with VALIDATION_FAILED', () => {
      expect(() =>
        validator.validateEventBatchEnvelope({
          events: [
            {
              eventKey: `${Date.now()}:${randomUUID()}`,
              type: 'product_view',
              occurredAt: new Date().toISOString(),
            },
          ],
          extraField: 'not_allowed',
        }),
      ).toThrow(DomainException);
    });

    it('rejects raw body size exceeding 16 KiB (16384 bytes)', () => {
      try {
        validator.validateEventBatchEnvelope(
          {
            events: [
              {
                eventKey: `${Date.now()}:${randomUUID()}`,
                type: 'product_view',
                occurredAt: new Date().toISOString(),
              },
            ],
          },
          16385,
        );
        expect.unreachable();
      } catch (err: any) {
        expect(err.code).toBe(DOMAIN_ERROR_CODES.PAYLOAD_TOO_LARGE);
      }
    });
  });

  describe('validateEventItem', () => {
    it('accepts valid event item matching key and occurredAt', () => {
      const now = new Date();
      const eventKey = `${now.getTime()}:${randomUUID()}`;
      const item = {
        eventKey,
        type: 'product_view',
        occurredAt: now.toISOString(),
        properties: { category: 'sharee', pageNumber: 1 },
      };

      const result = validator.validateEventItem(item as any, now.getTime());
      expect(result.isValid).toBe(true);
      expect(result.occurredEpochMs).toBe(now.getTime());
      expect(result.sanitizedProperties).toEqual({
        category: 'sharee',
        pageNumber: 1,
      });
    });

    it('rejects malformed eventKey format', () => {
      const now = new Date();
      const item = {
        eventKey: 'not-a-valid-key',
        type: 'product_view',
        occurredAt: now.toISOString(),
      };
      const result = validator.validateEventItem(item as any, now.getTime());
      expect(result.isValid).toBe(false);
      expect(result.code).toBe('INVALID_EVENT_KEY_FORMAT');
    });

    it('rejects key epoch and occurredAt mismatch', () => {
      const now = new Date();
      const eventKey = `${now.getTime() - 5000}:${randomUUID()}`;
      const item = {
        eventKey,
        type: 'product_view',
        occurredAt: now.toISOString(),
      };
      const result = validator.validateEventItem(item as any, now.getTime());
      expect(result.isValid).toBe(false);
      expect(result.code).toBe('TIMESTAMP_KEY_MISMATCH');
    });

    it('rejects stale events older than 72 hours (259200000 ms)', () => {
      const receivedAt = Date.now();
      const pastEpoch = receivedAt - (72 * 60 * 60 * 1000 + 10000);
      const pastDate = new Date(pastEpoch);
      const item = {
        eventKey: `${pastEpoch}:${randomUUID()}`,
        type: 'landing_page_view',
        occurredAt: pastDate.toISOString(),
      };
      const result = validator.validateEventItem(item as any, receivedAt);
      expect(result.isValid).toBe(false);
      expect(result.code).toBe('STALE_TIMESTAMP');
    });

    it('rejects future events skewed more than 5 minutes ahead (300000 ms)', () => {
      const receivedAt = Date.now();
      const futureEpoch = receivedAt + (5 * 60 * 1000 + 5000);
      const futureDate = new Date(futureEpoch);
      const item = {
        eventKey: `${futureEpoch}:${randomUUID()}`,
        type: 'cart_updated',
        occurredAt: futureDate.toISOString(),
      };
      const result = validator.validateEventItem(item as any, receivedAt);
      expect(result.isValid).toBe(false);
      expect(result.code).toBe('FUTURE_TIMESTAMP');
    });

    it('rejects prohibited financial event types (purchase, order_paid, refund)', () => {
      const now = new Date();
      const key = `${now.getTime()}:${randomUUID()}`;

      for (const prohibited of [
        'purchase',
        'order_paid',
        'refund',
        'PURCHASE',
      ]) {
        const item = {
          eventKey: key,
          type: prohibited,
          occurredAt: now.toISOString(),
        };
        const result = validator.validateEventItem(item as any, now.getTime());
        expect(result.isValid).toBe(false);
        expect(result.code).toBe('PROHIBITED_FINANCIAL_EVENT');
      }
    });

    it('rejects unknown event types outside allowed launch catalog', () => {
      const now = new Date();
      const item = {
        eventKey: `${now.getTime()}:${randomUUID()}`,
        type: 'some_unregistered_event',
        occurredAt: now.toISOString(),
      };
      const result = validator.validateEventItem(item as any, now.getTime());
      expect(result.isValid).toBe(false);
      expect(result.code).toBe('UNKNOWN_EVENT_TYPE');
    });

    it('scrubs PII fields from event properties', () => {
      const now = new Date();
      const item = {
        eventKey: `${now.getTime()}:${randomUUID()}`,
        type: 'product_view',
        occurredAt: now.toISOString(),
        properties: {
          productId: 'prod-123',
          password: 'super-secret-pw',
          userEmail: 'customer@clothmart.com',
          accessToken: 'jwt.token.here',
          clientIp: '192.168.1.1',
          safeColor: 'navy',
        },
      };

      const result = validator.validateEventItem(item as any, now.getTime());
      expect(result.isValid).toBe(true);
      expect(result.sanitizedProperties).toEqual({
        productId: 'prod-123',
        safeColor: 'navy',
      });
      expect(result.sanitizedProperties?.password).toBeUndefined();
      expect(result.sanitizedProperties?.userEmail).toBeUndefined();
      expect(result.sanitizedProperties?.accessToken).toBeUndefined();
      expect(result.sanitizedProperties?.clientIp).toBeUndefined();
    });

    it('rejects properties exceeding 1 KiB (1024 bytes)', () => {
      const now = new Date();
      const largeData = 'x'.repeat(1100);
      const item = {
        eventKey: `${now.getTime()}:${randomUUID()}`,
        type: 'product_view',
        occurredAt: now.toISOString(),
        properties: {
          payload: largeData,
        },
      };
      const result = validator.validateEventItem(item as any, now.getTime());
      expect(result.isValid).toBe(false);
      expect(result.code).toBe('PROPERTIES_TOO_LARGE');
    });
  });

  describe('validateBrowserDiagnosticBatch', () => {
    it('accepts valid diagnostic batch and scrubs sensitive fields', () => {
      const result = validator.validateBrowserDiagnosticBatch({
        events: [
          {
            metric: 'LCP',
            value: 1250,
            unit: 'ms',
            targetElement: 'img.hero',
            password: 'scrub-me',
          },
        ],
      });

      expect(result.events.length).toBe(1);
      expect(result.events[0].metric).toBe('LCP');
      expect(result.events[0].value).toBe(1250);
      expect(result.events[0].password).toBeUndefined();
    });

    it('rejects empty diagnostic events array', () => {
      expect(() =>
        validator.validateBrowserDiagnosticBatch({ events: [] }),
      ).toThrow(DomainException);
    });

    it('rejects diagnostic batch with unknown keys', () => {
      expect(() =>
        validator.validateBrowserDiagnosticBatch({
          events: [{ metric: 'FID', value: 12 }],
          bogusKey: true,
        }),
      ).toThrow(DomainException);
    });
  });
});
