import { describe, it, expect } from 'vitest';
import { DOMAIN_ERROR_CODES, ERROR_DEFINITIONS } from './error-catalog.js';
import { DomainException } from './domain-exception.js';

describe('Domain Error Catalog', () => {
  it('defines valid definitions for every canonical domain error code', () => {
    const codes = Object.values(DOMAIN_ERROR_CODES);
    expect(codes.length).toBeGreaterThanOrEqual(25);

    for (const code of codes) {
      const definition = ERROR_DEFINITIONS[code];
      expect(definition).toBeDefined();
      expect(definition.status).toBeGreaterThanOrEqual(400);
      expect(definition.status).toBeLessThan(600);
      expect(typeof definition.defaultMessage).toBe('string');
      expect(definition.defaultMessage.length).toBeGreaterThan(0);
      expect(typeof definition.retryable).toBe('boolean');
    }
  });

  describe('DomainException', () => {
    it('creates exception with default status, message, and retryable flag', () => {
      const exception = new DomainException(DOMAIN_ERROR_CODES.NOT_FOUND);

      expect(exception.code).toBe(DOMAIN_ERROR_CODES.NOT_FOUND);
      expect(exception.getStatus()).toBe(404);
      expect(exception.message).toBe('The requested resource was not found.');
      expect(exception.retryable).toBe(false);
      expect(exception.details).toBeUndefined();
    });

    it('allows overriding message, details, and retryable flag', () => {
      const details = [
        {
          field: 'categoryId',
          code: 'ROOT_CATEGORY_PROTECTED',
          message: 'Cannot delete root category.',
        },
      ];

      const exception = new DomainException(
        DOMAIN_ERROR_CODES.ROOT_CATEGORY_PROTECTED,
        {
          message: 'Custom root category message.',
          details,
          retryable: false,
        },
      );

      expect(exception.code).toBe(DOMAIN_ERROR_CODES.ROOT_CATEGORY_PROTECTED);
      expect(exception.getStatus()).toBe(422);
      expect(exception.message).toBe('Custom root category message.');
      expect(exception.details).toEqual(details);
      expect(exception.retryable).toBe(false);
    });

    it('marks retryable errors appropriately by default', () => {
      const rateLimited = new DomainException(DOMAIN_ERROR_CODES.RATE_LIMITED);
      expect(rateLimited.getStatus()).toBe(429);
      expect(rateLimited.retryable).toBe(true);

      const quoteChanged = new DomainException(
        DOMAIN_ERROR_CODES.QUOTE_CHANGED,
      );
      expect(quoteChanged.getStatus()).toBe(409);
      expect(quoteChanged.retryable).toBe(true);

      const maintenance = new DomainException(
        DOMAIN_ERROR_CODES.MAINTENANCE_ACTIVE,
      );
      expect(maintenance.getStatus()).toBe(503);
      expect(maintenance.retryable).toBe(true);
    });
  });
});
