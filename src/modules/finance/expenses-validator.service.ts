import { Injectable } from '@nestjs/common';
import { DomainException } from '../platform/errors/domain-exception.js';
import { DOMAIN_ERROR_CODES } from '../platform/errors/error-catalog.js';
import type {
  ExpenseCategory,
  ExpenseStatus,
  ExpenseInput,
  PatchExpenseInput,
  PostExpenseInput,
  ReverseExpenseInput,
  ExpenseListQuery,
  CampaignSpendInput,
  CampaignSpendListQuery,
} from './expenses.types.js';

const UUID_REGEX =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const DATE_REGEX = /^\d{4}-\d{2}-\d{2}$/;
const POSITIVE_INT_REGEX = /^[1-9]\d*$/;
const NONNEGATIVE_INT_REGEX = /^\d+$/;

export const ALLOWED_EXPENSE_CATEGORIES: readonly ExpenseCategory[] = [
  'advertising',
  'delivery',
  'packaging',
  'salaries',
  'rent',
  'utilities',
  'provider_fees',
  'taxes',
  'other',
];

export const ALLOWED_EXPENSE_STATUSES: readonly ExpenseStatus[] = [
  'draft',
  'posted',
  'reversed',
];

@Injectable()
export class ExpensesValidatorService {
  /**
   * Validates a UUID identifier.
   */
  validateId(raw: unknown, fieldName: string): string {
    if (typeof raw !== 'string' || !UUID_REGEX.test(raw.trim())) {
      throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
        message: `${fieldName} must be a valid UUID.`,
      });
    }
    return raw.trim();
  }

  validateExpenseId(raw: unknown): string {
    return this.validateId(raw, 'expenseId');
  }

  /**
   * Validates mandatory If-Match header for mutating routes.
   */
  validateIfMatch(raw: unknown): string {
    if (typeof raw !== 'string' || raw.trim().length === 0) {
      throw new DomainException(DOMAIN_ERROR_CODES.PRECONDITION_REQUIRED, {
        message: 'This mutating operation requires an If-Match header.',
      });
    }
    return raw.trim();
  }

  /**
   * Validates ISO date format YYYY-MM-DD.
   */
  validateDate(raw: unknown, fieldName: string): string {
    if (typeof raw !== 'string' || !DATE_REGEX.test(raw.trim())) {
      throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
        message: `${fieldName} must be a valid date in YYYY-MM-DD format.`,
      });
    }
    const trimmed = raw.trim();
    const d = new Date(trimmed);
    if (isNaN(d.getTime())) {
      throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
        message: `${fieldName} is not a valid calendar date.`,
      });
    }
    return trimmed;
  }

  /**
   * Validates ISO 8601 timestamp string.
   */
  validateIsoTimestamp(raw: unknown, fieldName: string): string {
    if (typeof raw !== 'string' || raw.trim().length === 0) {
      throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
        message: `${fieldName} must be a valid ISO 8601 timestamp string.`,
      });
    }
    const d = new Date(raw.trim());
    if (isNaN(d.getTime())) {
      throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
        message: `${fieldName} must be a valid parseable date-time.`,
      });
    }
    return d.toISOString();
  }

  /**
   * Validates positive integer money (> 0).
   */
  validatePositiveMoney(raw: unknown, fieldName: string): string {
    if (typeof raw === 'number') {
      if (!Number.isSafeInteger(raw) || raw <= 0) {
        throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
          message: `${fieldName} must be a positive integer minor amount.`,
        });
      }
      return raw.toString();
    }
    if (typeof raw !== 'string' || !POSITIVE_INT_REGEX.test(raw.trim())) {
      throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
        message: `${fieldName} must be a positive integer minor amount string.`,
      });
    }
    return raw.trim();
  }

  /**
   * Validates non-negative integer money (>= 0).
   */
  validateNonnegativeMoney(raw: unknown, fieldName: string): string {
    if (typeof raw === 'number') {
      if (!Number.isSafeInteger(raw) || raw < 0) {
        throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
          message: `${fieldName} must be a nonnegative integer minor amount.`,
        });
      }
      return raw.toString();
    }
    if (typeof raw !== 'string' || !NONNEGATIVE_INT_REGEX.test(raw.trim())) {
      throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
        message: `${fieldName} must be a nonnegative integer minor amount string.`,
      });
    }
    return raw.trim();
  }

  /**
   * Validates ExpenseInput.
   */
  validateExpenseInput(raw: unknown): ExpenseInput {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
      throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
        message: 'Request body must be a JSON object.',
      });
    }

    const payload = raw as Record<string, unknown>;
    const allowedKeys = new Set([
      'category',
      'amountMinor',
      'currency',
      'incurredOn',
      'description',
      'paidAt',
      'campaignId',
      'orderId',
      'reference',
    ]);

    for (const key of Object.keys(payload)) {
      if (!allowedKeys.has(key)) {
        throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
          message: `Unknown or unexpected payload property '${key}'.`,
        });
      }
    }

    // Category
    if (
      typeof payload.category !== 'string' ||
      !ALLOWED_EXPENSE_CATEGORIES.includes(payload.category as ExpenseCategory)
    ) {
      throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
        message: `category must be one of: ${ALLOWED_EXPENSE_CATEGORIES.join(', ')}.`,
      });
    }
    const category = payload.category as ExpenseCategory;

    // Amount Minor > 0
    const amountMinor = this.validatePositiveMoney(
      payload.amountMinor,
      'amountMinor',
    );

    // Currency
    let currency = 'BDT';
    if (payload.currency !== undefined && payload.currency !== null) {
      if (
        typeof payload.currency !== 'string' ||
        payload.currency.trim().toUpperCase() !== 'BDT'
      ) {
        throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
          message: 'currency must be BDT.',
        });
      }
      currency = 'BDT';
    }

    // Incurred On
    const incurredOn = this.validateDate(payload.incurredOn, 'incurredOn');

    // Description <= 2000
    if (
      typeof payload.description !== 'string' ||
      payload.description.trim().length === 0
    ) {
      throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
        message: 'description is required and cannot be empty.',
      });
    }
    const description = payload.description.trim();
    if (description.length > 2000) {
      throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
        message: 'description cannot exceed 2000 characters.',
      });
    }

    // Optional paidAt
    let paidAt: string | null = null;
    if (payload.paidAt !== undefined && payload.paidAt !== null) {
      paidAt = this.validateIsoTimestamp(payload.paidAt, 'paidAt');
    }

    // Optional campaignId
    let campaignId: string | null = null;
    if (payload.campaignId !== undefined && payload.campaignId !== null) {
      campaignId = this.validateId(payload.campaignId, 'campaignId');
    }

    // Optional orderId
    let orderId: string | null = null;
    if (payload.orderId !== undefined && payload.orderId !== null) {
      orderId = this.validateId(payload.orderId, 'orderId');
    }

    // Optional reference <= 160
    let reference: string | null = null;
    if (payload.reference !== undefined && payload.reference !== null) {
      if (typeof payload.reference !== 'string') {
        throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
          message: 'reference must be a string.',
        });
      }
      const trimmedRef = payload.reference.trim();
      if (trimmedRef.length > 160) {
        throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
          message: 'reference cannot exceed 160 characters.',
        });
      }
      reference = trimmedRef.length > 0 ? trimmedRef : null;
    }

    return {
      category,
      amountMinor,
      currency,
      incurredOn,
      description,
      paidAt,
      campaignId,
      orderId,
      reference,
    };
  }

  /**
   * Validates partial ExpenseInput for PATCH.
   */
  validatePatchExpenseInput(raw: unknown): PatchExpenseInput {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
      throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
        message: 'Request body must be a JSON object.',
      });
    }

    const payload = raw as Record<string, unknown>;
    const allowedKeys = new Set([
      'category',
      'amountMinor',
      'currency',
      'incurredOn',
      'description',
      'paidAt',
      'campaignId',
      'orderId',
      'reference',
    ]);

    const keys = Object.keys(payload);
    if (keys.length === 0) {
      throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
        message: 'At least one field must be provided to update an expense.',
      });
    }

    for (const key of keys) {
      if (!allowedKeys.has(key)) {
        throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
          message: `Unknown or unexpected payload property '${key}'.`,
        });
      }
    }

    const result: PatchExpenseInput = {};

    if (payload.category !== undefined) {
      if (
        typeof payload.category !== 'string' ||
        !ALLOWED_EXPENSE_CATEGORIES.includes(
          payload.category as ExpenseCategory,
        )
      ) {
        throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
          message: `category must be one of: ${ALLOWED_EXPENSE_CATEGORIES.join(', ')}.`,
        });
      }
      result.category = payload.category as ExpenseCategory;
    }

    if (payload.amountMinor !== undefined) {
      result.amountMinor = this.validatePositiveMoney(
        payload.amountMinor,
        'amountMinor',
      );
    }

    if (payload.currency !== undefined && payload.currency !== null) {
      if (
        typeof payload.currency !== 'string' ||
        payload.currency.trim().toUpperCase() !== 'BDT'
      ) {
        throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
          message: 'currency must be BDT.',
        });
      }
      result.currency = 'BDT';
    }

    if (payload.incurredOn !== undefined) {
      result.incurredOn = this.validateDate(payload.incurredOn, 'incurredOn');
    }

    if (payload.description !== undefined) {
      if (
        typeof payload.description !== 'string' ||
        payload.description.trim().length === 0
      ) {
        throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
          message: 'description cannot be empty.',
        });
      }
      const desc = payload.description.trim();
      if (desc.length > 2000) {
        throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
          message: 'description cannot exceed 2000 characters.',
        });
      }
      result.description = desc;
    }

    if (payload.paidAt !== undefined) {
      result.paidAt =
        payload.paidAt === null
          ? null
          : this.validateIsoTimestamp(payload.paidAt, 'paidAt');
    }

    if (payload.campaignId !== undefined) {
      result.campaignId =
        payload.campaignId === null
          ? null
          : this.validateId(payload.campaignId, 'campaignId');
    }

    if (payload.orderId !== undefined) {
      result.orderId =
        payload.orderId === null
          ? null
          : this.validateId(payload.orderId, 'orderId');
    }

    if (payload.reference !== undefined) {
      if (payload.reference === null) {
        result.reference = null;
      } else {
        if (typeof payload.reference !== 'string') {
          throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
            message: 'reference must be a string.',
          });
        }
        const trimmedRef = payload.reference.trim();
        if (trimmedRef.length > 160) {
          throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
            message: 'reference cannot exceed 160 characters.',
          });
        }
        result.reference = trimmedRef.length > 0 ? trimmedRef : null;
      }
    }

    return result;
  }

  /**
   * Validates PostExpenseInput.
   */
  validatePostExpenseInput(raw: unknown): PostExpenseInput {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
      return {};
    }
    const payload = raw as Record<string, unknown>;
    const allowedKeys = new Set(['reason']);
    for (const key of Object.keys(payload)) {
      if (!allowedKeys.has(key)) {
        throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
          message: `Unknown or unexpected payload property '${key}'.`,
        });
      }
    }
    let reason: string | undefined = undefined;
    if (payload.reason !== undefined && payload.reason !== null) {
      if (typeof payload.reason !== 'string') {
        throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
          message: 'reason must be a string.',
        });
      }
      reason = payload.reason.trim();
    }
    return { reason };
  }

  /**
   * Validates ReverseExpenseInput.
   */
  validateReverseExpenseInput(raw: unknown): ReverseExpenseInput {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
      throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
        message: 'Request body must be a JSON object.',
      });
    }
    const payload = raw as Record<string, unknown>;
    const allowedKeys = new Set(['reason']);
    for (const key of Object.keys(payload)) {
      if (!allowedKeys.has(key)) {
        throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
          message: `Unknown or unexpected payload property '${key}'.`,
        });
      }
    }
    if (
      typeof payload.reason !== 'string' ||
      payload.reason.trim().length === 0
    ) {
      throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
        message: 'Reversal reason is mandatory and cannot be empty.',
      });
    }
    const reason = payload.reason.trim();
    if (reason.length > 500) {
      throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
        message: 'Reversal reason cannot exceed 500 characters.',
      });
    }
    return { reason };
  }

  /**
   * Validates CampaignSpendInput.
   */
  validateCampaignSpendInput(raw: unknown): CampaignSpendInput {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
      throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
        message: 'Request body must be a JSON object.',
      });
    }
    const payload = raw as Record<string, unknown>;
    const allowedKeys = new Set([
      'campaignId',
      'expenseId',
      'spendDate',
      'amountMinor',
      'source',
      'externalKey',
    ]);
    for (const key of Object.keys(payload)) {
      if (!allowedKeys.has(key)) {
        throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
          message: `Unknown or unexpected payload property '${key}'.`,
        });
      }
    }

    const campaignId = this.validateId(payload.campaignId, 'campaignId');
    const expenseId = this.validateId(payload.expenseId, 'expenseId');
    const spendDate = this.validateDate(payload.spendDate, 'spendDate');
    const amountMinor = this.validateNonnegativeMoney(
      payload.amountMinor,
      'amountMinor',
    );

    if (
      typeof payload.source !== 'string' ||
      payload.source.trim().length === 0
    ) {
      throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
        message: 'source is required and cannot be empty.',
      });
    }
    const source = payload.source.trim();
    if (source.length > 100) {
      throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
        message: 'source cannot exceed 100 characters.',
      });
    }

    if (
      typeof payload.externalKey !== 'string' ||
      payload.externalKey.trim().length === 0
    ) {
      throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
        message: 'externalKey is required and cannot be empty.',
      });
    }
    const externalKey = payload.externalKey.trim();
    if (externalKey.length > 160) {
      throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
        message: 'externalKey cannot exceed 160 characters.',
      });
    }

    return {
      campaignId,
      expenseId,
      spendDate,
      amountMinor,
      source,
      externalKey,
    };
  }

  /**
   * Validates query parameters for GET /admin/expenses.
   */
  validateExpenseListQuery(raw: Record<string, unknown>): ExpenseListQuery {
    const query: ExpenseListQuery = {};

    if (raw.cursor !== undefined && raw.cursor !== null) {
      if (typeof raw.cursor !== 'string' || raw.cursor.trim().length === 0) {
        throw new DomainException(DOMAIN_ERROR_CODES.INVALID_CURSOR, {
          message: 'cursor must be a non-empty string.',
        });
      }
      query.cursor = raw.cursor.trim();
    }

    if (raw.limit !== undefined && raw.limit !== null) {
      const parsed = Number(raw.limit);
      if (!Number.isInteger(parsed) || parsed < 1 || parsed > 100) {
        throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
          message: 'limit must be an integer between 1 and 100.',
        });
      }
      query.limit = parsed;
    }

    if (raw.category !== undefined && raw.category !== null) {
      if (
        typeof raw.category !== 'string' ||
        !ALLOWED_EXPENSE_CATEGORIES.includes(raw.category as ExpenseCategory)
      ) {
        throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
          message: `category must be one of: ${ALLOWED_EXPENSE_CATEGORIES.join(', ')}.`,
        });
      }
      query.category = raw.category as ExpenseCategory;
    }

    if (raw.status !== undefined && raw.status !== null) {
      if (
        typeof raw.status !== 'string' ||
        !ALLOWED_EXPENSE_STATUSES.includes(raw.status as ExpenseStatus)
      ) {
        throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
          message: `status must be one of: ${ALLOWED_EXPENSE_STATUSES.join(', ')}.`,
        });
      }
      query.status = raw.status as ExpenseStatus;
    }

    const fromDateCandidate = raw.incurredFrom ?? raw.dateFrom;
    if (fromDateCandidate !== undefined && fromDateCandidate !== null) {
      query.incurredFrom = this.validateDate(fromDateCandidate, 'incurredFrom');
    }

    const toDateCandidate = raw.incurredTo ?? raw.dateTo;
    if (toDateCandidate !== undefined && toDateCandidate !== null) {
      query.incurredTo = this.validateDate(toDateCandidate, 'incurredTo');
    }

    return query;
  }

  /**
   * Validates query parameters for GET /admin/campaign-spend.
   */
  validateCampaignSpendListQuery(
    raw: Record<string, unknown>,
  ): CampaignSpendListQuery {
    const query: CampaignSpendListQuery = {};

    if (raw.cursor !== undefined && raw.cursor !== null) {
      if (typeof raw.cursor !== 'string' || raw.cursor.trim().length === 0) {
        throw new DomainException(DOMAIN_ERROR_CODES.INVALID_CURSOR, {
          message: 'cursor must be a non-empty string.',
        });
      }
      query.cursor = raw.cursor.trim();
    }

    if (raw.limit !== undefined && raw.limit !== null) {
      const parsed = Number(raw.limit);
      if (!Number.isInteger(parsed) || parsed < 1 || parsed > 100) {
        throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
          message: 'limit must be an integer between 1 and 100.',
        });
      }
      query.limit = parsed;
    }

    if (raw.campaignId !== undefined && raw.campaignId !== null) {
      query.campaignId = this.validateId(raw.campaignId, 'campaignId');
    }

    const fromDateCandidate = raw.spendDateFrom ?? raw.dateFrom;
    if (fromDateCandidate !== undefined && fromDateCandidate !== null) {
      query.spendDateFrom = this.validateDate(
        fromDateCandidate,
        'spendDateFrom',
      );
    }

    const toDateCandidate = raw.spendDateTo ?? raw.dateTo;
    if (toDateCandidate !== undefined && toDateCandidate !== null) {
      query.spendDateTo = this.validateDate(toDateCandidate, 'spendDateTo');
    }

    return query;
  }
}
