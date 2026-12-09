import { describe, it, expect, beforeEach } from 'vitest';
import {
  CANONICAL_CONFIGURATION_REGISTRY,
  MAX_CONFIGURATION_PAYLOAD_BYTES,
} from '../../src/modules/experience/configuration/configuration-registry.js';
import { ConfigurationValidatorService } from '../../src/modules/experience/configuration/configuration-validator.service.js';
import { DomainException } from '../../src/modules/platform/errors/domain-exception.js';

describe('CFG-001: Configuration Registry & Schema Validator', () => {
  let validator: ConfigurationValidatorService;

  beforeEach(() => {
    validator = new ConfigurationValidatorService();
  });

  describe('Canonical Configuration Registry', () => {
    it('defines all required owner-editable and administrative keys', () => {
      const registeredKeys = Object.keys(CANONICAL_CONFIGURATION_REGISTRY);

      expect(registeredKeys).toContain('business_identity');
      expect(registeredKeys).toContain('public_copy');
      expect(registeredKeys).toContain('policies');
      expect(registeredKeys).toContain('navigation');
      expect(registeredKeys).toContain('theme');
      expect(registeredKeys).toContain('homepage');
      expect(registeredKeys).toContain('notification_templates');
      expect(registeredKeys).toContain('support_hours');
      expect(registeredKeys).toContain('support_offline_notice');
      expect(registeredKeys).toContain('canned_replies');
      expect(registeredKeys).toContain('diagnostics.logging');
      expect(registeredKeys).toContain('settings.maintenance');
      expect(registeredKeys).toContain('jobs.maintenance_window');
    });

    it('ensures all default payloads are well within the 64 KiB budget', () => {
      for (const [_key, schema] of Object.entries(
        CANONICAL_CONFIGURATION_REGISTRY,
      )) {
        const json = JSON.stringify(schema.defaultPayload);
        const bytes = Buffer.byteLength(json, 'utf-8');
        expect(bytes).toBeLessThanOrEqual(MAX_CONFIGURATION_PAYLOAD_BYTES);
        expect(schema.currentSchemaVersion).toBe(1);
      }
    });

    it('throws NOT_FOUND when resolving an unregistered key', () => {
      expect(() => validator.resolveSchema('unknown_random_key')).toThrowError(
        DomainException,
      );
      try {
        validator.resolveSchema('unknown_random_key');
      } catch (err: any) {
        expect(err.code).toBe('NOT_FOUND');
      }
    });
  });

  describe('Schema & Payload Validation', () => {
    it('validates canonical default payloads successfully', () => {
      for (const [key, schema] of Object.entries(
        CANONICAL_CONFIGURATION_REGISTRY,
      )) {
        const validated = validator.validatePayload(
          key,
          schema.currentSchemaVersion,
          schema.defaultPayload,
        );
        expect(validated).toBeDefined();
      }
    });

    it('rejects schema version mismatch with VALIDATION_FAILED', () => {
      expect(() =>
        validator.validatePayload('theme', 2, {
          colors: {
            primary: '#1E40AF',
            secondary: '#0F766E',
            background: '#FFFFFF',
            text: '#111827',
            accent: '#F59E0B',
          },
        }),
      ).toThrowError(DomainException);

      try {
        validator.validatePayload('theme', 2, {});
      } catch (err: any) {
        expect(err.code).toBe('VALIDATION_FAILED');
      }
    });

    it('strictly rejects payloads exceeding 64 KiB (65,536 bytes)', () => {
      const largeString = 'A'.repeat(66 * 1024); // 66 KiB
      const oversizedPayload = {
        'copy.long_text': { bn: largeString, en: largeString },
      };

      expect(() =>
        validator.validatePayload('public_copy', 1, oversizedPayload),
      ).toThrowError(DomainException);

      try {
        validator.validatePayload('public_copy', 1, oversizedPayload);
      } catch (err: any) {
        expect(err.code).toBe('VALIDATION_FAILED');
        expect(err.message).toContain('exceeds maximum allowable limit');
      }
    });
  });

  describe('Markup Sanitization & Injection Prevention', () => {
    it('rejects script tags in any payload field', () => {
      const maliciousPayload = {
        about: {
          title: { bn: 'আমাদের সম্পর্কে', en: 'About Us' },
          body: {
            bn: '<script>alert("xss")</script>Welcome',
            en: 'Welcome',
          },
        },
      };

      expect(() =>
        validator.validatePayload('policies', 1, maliciousPayload),
      ).toThrowError(DomainException);

      try {
        validator.validatePayload('policies', 1, maliciousPayload);
      } catch (err: any) {
        expect(err.code).toBe('VALIDATION_FAILED');
        expect(err.message).toContain('Unsafe executable markup or script');
      }
    });

    it('rejects javascript: URIs', () => {
      const maliciousPayload = {
        contact: {
          email: 'javascript:stealCookies()',
        },
      };

      expect(() =>
        validator.validatePayload('business_identity', 1, maliciousPayload),
      ).toThrowError(DomainException);
    });

    it('rejects inline HTML event handlers (onload, onerror, etc.)', () => {
      const maliciousPayload = {
        delivery: {
          title: { bn: 'Delivery', en: 'Delivery' },
          body: {
            bn: '<img src="x" onerror="fetch(\'/steal\')"/>',
            en: 'Safe',
          },
        },
      };

      expect(() =>
        validator.validatePayload('policies', 1, maliciousPayload),
      ).toThrowError(DomainException);
    });

    it('rejects iframe tags', () => {
      const maliciousPayload = {
        terms: {
          title: { bn: 'Terms', en: 'Terms' },
          body: {
            bn: '<iframe src="https://evil.com"></iframe>',
            en: 'Terms',
          },
        },
      };

      expect(() =>
        validator.validatePayload('policies', 1, maliciousPayload),
      ).toThrowError(DomainException);
    });
  });

  describe('Theme Configuration Invariants', () => {
    it('rejects non-hex colors in theme', () => {
      const invalidTheme = {
        colors: {
          primary: 'blue', // Not #RRGGBB
          secondary: '#0F766E',
          background: '#FFFFFF',
          text: '#111827',
          accent: '#F59E0B',
        },
      };

      expect(() =>
        validator.validatePayload('theme', 1, invalidTheme),
      ).toThrowError(DomainException);
    });

    it('rejects borderRadius exceeding 24 px', () => {
      const invalidTheme = {
        colors: {
          primary: '#1E40AF',
          secondary: '#0F766E',
          background: '#FFFFFF',
          text: '#111827',
          accent: '#F59E0B',
        },
        borderRadius: 50,
      };

      expect(() =>
        validator.validatePayload('theme', 1, invalidTheme),
      ).toThrowError(DomainException);
    });

    it('rejects fontScale outside [0.8, 1.5]', () => {
      const invalidTheme = {
        colors: {
          primary: '#1E40AF',
          secondary: '#0F766E',
          background: '#FFFFFF',
          text: '#111827',
          accent: '#F59E0B',
        },
        fontScale: 2.5,
      };

      expect(() =>
        validator.validatePayload('theme', 1, invalidTheme),
      ).toThrowError(DomainException);
    });

    it('rejects unknown themeMode', () => {
      const invalidTheme = {
        colors: {
          primary: '#1E40AF',
          secondary: '#0F766E',
          background: '#FFFFFF',
          text: '#111827',
          accent: '#F59E0B',
        },
        themeMode: 'cyberpunk',
      };

      expect(() =>
        validator.validatePayload('theme', 1, invalidTheme),
      ).toThrowError(DomainException);
    });
  });

  describe('Notification Templates Invariants', () => {
    it('accepts {{otpCode}} on customer_registration_otp and password_reset_otp', () => {
      const validPayload = {
        templates: [
          {
            key: 'customer_registration_otp',
            channel: 'sms',
            body: { bn: 'Code: {{otpCode}}', en: 'Code: {{otpCode}}' },
            allowedVariables: ['otpCode'],
          },
          {
            key: 'password_reset_otp',
            channel: 'sms',
            body: { bn: 'Reset: {{otpCode}}', en: 'Reset: {{otpCode}}' },
            allowedVariables: ['otpCode'],
          },
        ],
      };

      const validated = validator.validatePayload(
        'notification_templates',
        1,
        validPayload,
      );
      expect(validated).toBeDefined();
    });

    it('strictly rejects {{otpCode}} on non-authentication templates', () => {
      const illegalPayload = {
        templates: [
          {
            key: 'order_placed_confirmation',
            channel: 'sms',
            body: {
              bn: 'অর্ডার নিশ্চিত হয়েছে, কোড: {{otpCode}}',
              en: 'Order confirmed, code: {{otpCode}}',
            },
            allowedVariables: ['otpCode', 'orderNumber'],
          },
        ],
      };

      expect(() =>
        validator.validatePayload('notification_templates', 1, illegalPayload),
      ).toThrowError(DomainException);

      try {
        validator.validatePayload('notification_templates', 1, illegalPayload);
      } catch (err: any) {
        expect(err.code).toBe('VALIDATION_FAILED');
        expect(err.message).toContain(
          "Variable '{{otpCode}}' is strictly forbidden",
        );
      }
    });

    it('rejects unauthorized or unknown template variables', () => {
      const illegalPayload = {
        templates: [
          {
            key: 'order_shipped_notification',
            channel: 'sms',
            body: {
              bn: 'অর্ডার পাঠানো হয়েছে: {{creditCardCVV}}',
              en: 'Order shipped: {{creditCardCVV}}',
            },
            allowedVariables: ['orderNumber', 'trackingNumber'],
          },
        ],
      };

      expect(() =>
        validator.validatePayload('notification_templates', 1, illegalPayload),
      ).toThrowError(DomainException);
    });
  });

  describe('Canned Replies & Navigation Invariants', () => {
    it('rejects canned replies exceeding 4000 characters', () => {
      const longReply = 'X'.repeat(4005);
      const invalidPayload = {
        replies: [
          {
            id: 'long',
            title: 'Too Long',
            content: { bn: longReply, en: 'Short' },
          },
        ],
      };

      expect(() =>
        validator.validatePayload('canned_replies', 1, invalidPayload),
      ).toThrowError(DomainException);
    });

    it('rejects navigation items with non-local external URLs', () => {
      const invalidPayload = {
        entries: [
          {
            label: { bn: 'Google', en: 'Google' },
            path: 'https://google.com/malicious',
          },
        ],
      };

      expect(() =>
        validator.validatePayload('navigation', 1, invalidPayload),
      ).toThrowError(DomainException);
    });
  });

  describe('Preview Generation', () => {
    it('generates sanitized preview and flags missing policy pages', () => {
      const partialPolicyPayload = {
        delivery: {
          title: { bn: 'ডেলিভারি', en: 'Delivery' },
          body: { bn: 'ঢাকা সিটিতে ২ দিন।', en: '2 days in Dhaka.' },
        },
      };

      const preview = validator.generatePreview(
        'policies',
        partialPolicyPayload,
        'bn',
      );
      expect(preview.sanitizedRenderData).toBeDefined();
      expect(preview.eligibilityWarnings.length).toBeGreaterThan(0);
      expect(
        preview.eligibilityWarnings.some((w) => w.includes('return')),
      ).toBe(true);
    });
  });
});
