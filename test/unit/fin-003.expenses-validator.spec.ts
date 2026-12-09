import { describe, it, expect, beforeEach } from 'vitest';
import { randomUUID } from 'node:crypto';
import {
  ExpensesValidatorService,
  ALLOWED_EXPENSE_CATEGORIES,
} from '../../src/modules/finance/expenses-validator.service.js';
import { DomainException } from '../../src/modules/platform/errors/domain-exception.js';

describe('FIN-003: ExpensesValidatorService Unit Tests', () => {
  let validator: ExpensesValidatorService;

  beforeEach(() => {
    validator = new ExpensesValidatorService();
  });

  describe('validateExpenseInput', () => {
    it('accepts valid expense input with all mandatory fields', () => {
      const valid = {
        category: 'salaries',
        amountMinor: '2500000',
        incurredOn: '2026-10-15',
        description: 'Operations team monthly salaries',
      };
      const res = validator.validateExpenseInput(valid);
      expect(res.category).toBe('salaries');
      expect(res.amountMinor).toBe('2500000');
      expect(res.currency).toBe('BDT');
      expect(res.incurredOn).toBe('2026-10-15');
      expect(res.description).toBe('Operations team monthly salaries');
      expect(res.paidAt).toBeNull();
      expect(res.campaignId).toBeNull();
      expect(res.orderId).toBeNull();
      expect(res.reference).toBeNull();
    });

    it('accepts valid optional fields: paidAt, campaignId, orderId, reference', () => {
      const campaignId = randomUUID();
      const orderId = randomUUID();
      const valid = {
        category: 'advertising',
        amountMinor: '150000',
        currency: 'BDT',
        incurredOn: '2026-10-20',
        description: 'Special ad promotion',
        paidAt: '2026-10-20T14:30:00.000Z',
        campaignId,
        orderId,
        reference: 'REF-AD-101',
      };
      const res = validator.validateExpenseInput(valid);
      expect(res.paidAt).toBe('2026-10-20T14:30:00.000Z');
      expect(res.campaignId).toBe(campaignId);
      expect(res.orderId).toBe(orderId);
      expect(res.reference).toBe('REF-AD-101');
    });

    it('rejects unknown payload keys with VALIDATION_FAILED', () => {
      const payload = {
        category: 'rent',
        amountMinor: '100000',
        incurredOn: '2026-10-01',
        description: 'Office rent',
        extraField: 'unexpected',
      };
      expect(() => validator.validateExpenseInput(payload)).toThrowError(
        DomainException,
      );
    });

    it('rejects invalid category', () => {
      const payload = {
        category: 'crypto_investment',
        amountMinor: '100000',
        incurredOn: '2026-10-01',
        description: 'Invalid category',
      };
      expect(() => validator.validateExpenseInput(payload)).toThrowError(
        DomainException,
      );
    });

    it('rejects zero or negative amountMinor', () => {
      expect(() =>
        validator.validateExpenseInput({
          category: 'other',
          amountMinor: '0',
          incurredOn: '2026-10-01',
          description: 'Zero amount',
        }),
      ).toThrowError(DomainException);

      expect(() =>
        validator.validateExpenseInput({
          category: 'other',
          amountMinor: '-100',
          incurredOn: '2026-10-01',
          description: 'Negative amount',
        }),
      ).toThrowError(DomainException);
    });

    it('rejects decimal amounts', () => {
      expect(() =>
        validator.validateExpenseInput({
          category: 'other',
          amountMinor: '123.45',
          incurredOn: '2026-10-01',
          description: 'Decimal amount',
        }),
      ).toThrowError(DomainException);
    });

    it('rejects non-BDT currency', () => {
      expect(() =>
        validator.validateExpenseInput({
          category: 'other',
          amountMinor: '1000',
          currency: 'EUR',
          incurredOn: '2026-10-01',
          description: 'Euro expense',
        }),
      ).toThrowError(DomainException);
    });

    it('rejects description longer than 2000 characters', () => {
      expect(() =>
        validator.validateExpenseInput({
          category: 'other',
          amountMinor: '1000',
          incurredOn: '2026-10-01',
          description: 'a'.repeat(2001),
        }),
      ).toThrowError(DomainException);
    });

    it('rejects reference longer than 160 characters', () => {
      expect(() =>
        validator.validateExpenseInput({
          category: 'other',
          amountMinor: '1000',
          incurredOn: '2026-10-01',
          description: 'Valid description',
          reference: 'x'.repeat(161),
        }),
      ).toThrowError(DomainException);
    });
  });

  describe('validatePatchExpenseInput', () => {
    it('accepts partial update payload', () => {
      const res = validator.validatePatchExpenseInput({
        description: 'New updated description',
        amountMinor: '350000',
      });
      expect(res.description).toBe('New updated description');
      expect(res.amountMinor).toBe('350000');
      expect(res.category).toBeUndefined();
    });

    it('rejects empty object update', () => {
      expect(() => validator.validatePatchExpenseInput({})).toThrowError(
        DomainException,
      );
    });

    it('rejects unknown payload keys', () => {
      expect(() =>
        validator.validatePatchExpenseInput({
          status: 'posted', // Cannot patch status via PATCH!
        }),
      ).toThrowError(DomainException);
    });
  });

  describe('validatePostExpenseInput and validateReverseExpenseInput', () => {
    it('post accepts optional reason', () => {
      const res1 = validator.validatePostExpenseInput({});
      expect(res1.reason).toBeUndefined();

      const res2 = validator.validatePostExpenseInput({
        reason: 'Approved by auditor',
      });
      expect(res2.reason).toBe('Approved by auditor');
    });

    it('reverse requires mandatory non-empty reason', () => {
      expect(() => validator.validateReverseExpenseInput({})).toThrowError(
        DomainException,
      );
      expect(() =>
        validator.validateReverseExpenseInput({ reason: '' }),
      ).toThrowError(DomainException);
      expect(() =>
        validator.validateReverseExpenseInput({ reason: '   ' }),
      ).toThrowError(DomainException);

      const valid = validator.validateReverseExpenseInput({
        reason: 'Duplicate courier invoice',
      });
      expect(valid.reason).toBe('Duplicate courier invoice');
    });

    it('reverse rejects reason longer than 500 characters', () => {
      expect(() =>
        validator.validateReverseExpenseInput({
          reason: 'r'.repeat(501),
        }),
      ).toThrowError(DomainException);
    });
  });

  describe('validateCampaignSpendInput', () => {
    it('accepts valid campaign spend input', () => {
      const campaignId = randomUUID();
      const expenseId = randomUUID();
      const res = validator.validateCampaignSpendInput({
        campaignId,
        expenseId,
        spendDate: '2026-10-18',
        amountMinor: '450000',
        source: 'manual',
        externalKey: 'FACEBOOK-OCT-18-CAMPAIGN',
      });
      expect(res.campaignId).toBe(campaignId);
      expect(res.expenseId).toBe(expenseId);
      expect(res.spendDate).toBe('2026-10-18');
      expect(res.amountMinor).toBe('450000');
      expect(res.source).toBe('manual');
      expect(res.externalKey).toBe('FACEBOOK-OCT-18-CAMPAIGN');
    });

    it('accepts zero amountMinor for campaign spend (>= 0 check)', () => {
      const campaignId = randomUUID();
      const expenseId = randomUUID();
      const res = validator.validateCampaignSpendInput({
        campaignId,
        expenseId,
        spendDate: '2026-10-18',
        amountMinor: '0',
        source: 'manual',
        externalKey: 'ZERO-SPEND-KEY',
      });
      expect(res.amountMinor).toBe('0');
    });

    it('rejects negative amountMinor for campaign spend', () => {
      const campaignId = randomUUID();
      const expenseId = randomUUID();
      expect(() =>
        validator.validateCampaignSpendInput({
          campaignId,
          expenseId,
          spendDate: '2026-10-18',
          amountMinor: '-500',
          source: 'manual',
          externalKey: 'NEG-KEY',
        }),
      ).toThrowError(DomainException);
    });

    it('rejects non-UUID campaignId or expenseId', () => {
      expect(() =>
        validator.validateCampaignSpendInput({
          campaignId: 'not-a-uuid',
          expenseId: randomUUID(),
          spendDate: '2026-10-18',
          amountMinor: '1000',
          source: 'manual',
          externalKey: 'KEY',
        }),
      ).toThrowError(DomainException);
    });
  });

  describe('validateIfMatch', () => {
    it('accepts valid If-Match token', () => {
      expect(validator.validateIfMatch('"valid-etag"')).toBe('"valid-etag"');
      expect(validator.validateIfMatch('*')).toBe('*');
    });

    it('throws PRECONDITION_REQUIRED on missing or whitespace header', () => {
      expect(() => validator.validateIfMatch(undefined)).toThrowError(
        DomainException,
      );
      expect(() => validator.validateIfMatch('')).toThrowError(DomainException);
      expect(() => validator.validateIfMatch('   ')).toThrowError(
        DomainException,
      );
    });
  });
});
