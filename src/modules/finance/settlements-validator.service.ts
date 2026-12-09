import { Injectable } from '@nestjs/common';
import { DomainException } from '../platform/errors/domain-exception.js';
import { DOMAIN_ERROR_CODES } from '../platform/errors/error-catalog.js';
import type {
  SettlementInput,
  SettlementAllocationInput,
  ReplaceAllocationsInput,
  SettlementListQuery,
  SettlementStatus,
} from './settlements.types.js';

const UUID_REGEX =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const NONNEGATIVE_INT_REGEX = /^\d+$/;
const SIGNED_INT_REGEX = /^-?\d+$/;

const ALLOWED_SETTLEMENT_STATUSES: readonly SettlementStatus[] = [
  'imported',
  'partially_matched',
  'matched',
  'disputed',
];

@Injectable()
export class SettlementsValidatorService {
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

  validateSettlementId(raw: unknown): string {
    return this.validateId(raw, 'settlementId');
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
   * Validates nonnegative money string (e.g. '0', '100', '150000').
   */
  validateNonnegativeMoney(raw: unknown, fieldName: string): string {
    if (typeof raw !== 'string' || !NONNEGATIVE_INT_REGEX.test(raw.trim())) {
      throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
        message: `${fieldName} must be a valid nonnegative integer minor string.`,
      });
    }
    return raw.trim();
  }

  /**
   * Validates signed money string (e.g. '-500', '0', '1000').
   */
  validateSignedMoney(raw: unknown, fieldName: string): string {
    if (typeof raw !== 'string' || !SIGNED_INT_REGEX.test(raw.trim())) {
      throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
        message: `${fieldName} must be a valid signed integer minor string.`,
      });
    }
    return raw.trim();
  }

  /**
   * Validates ISO 8601 timestamp string.
   */
  validateIsoDate(raw: unknown, fieldName: string): string {
    if (typeof raw !== 'string') {
      throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
        message: `${fieldName} must be a valid ISO 8601 date string.`,
      });
    }
    const parsed = Date.parse(raw);
    if (isNaN(parsed)) {
      throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
        message: `${fieldName} must be a valid ISO 8601 date string.`,
      });
    }
    return new Date(parsed).toISOString();
  }

  /**
   * Validates SettlementInput payload.
   */
  validateSettlementInput(raw: unknown): SettlementInput {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
      throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
        message: 'Request payload must be a JSON object.',
      });
    }

    const payload = raw as Record<string, unknown>;
    const allowedFields = new Set([
      'provider',
      'merchantAccount',
      'externalReference',
      'grossMinor',
      'feesMinor',
      'adjustmentsMinor',
      'netMinor',
      'settledAt',
      'currency',
    ]);

    for (const key of Object.keys(payload)) {
      if (!allowedFields.has(key)) {
        throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
          message: `Unknown property '${key}' in payload.`,
        });
      }
    }

    // Required fields check
    const requiredFields = [
      'provider',
      'merchantAccount',
      'externalReference',
      'grossMinor',
      'feesMinor',
      'adjustmentsMinor',
      'netMinor',
      'settledAt',
    ];
    for (const field of requiredFields) {
      if (payload[field] === undefined || payload[field] === null) {
        throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
          message: `Field '${field}' is required.`,
        });
      }
    }

    // Provider (1..100)
    if (
      typeof payload.provider !== 'string' ||
      payload.provider.trim().length === 0 ||
      payload.provider.trim().length > 100
    ) {
      throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
        message:
          'provider must be a non-empty string with maximum 100 characters.',
      });
    }

    // Merchant Account (1..100)
    if (
      typeof payload.merchantAccount !== 'string' ||
      payload.merchantAccount.trim().length === 0 ||
      payload.merchantAccount.trim().length > 100
    ) {
      throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
        message:
          'merchantAccount must be a non-empty string with maximum 100 characters.',
      });
    }

    // External Reference (1..160)
    if (
      typeof payload.externalReference !== 'string' ||
      payload.externalReference.trim().length === 0 ||
      payload.externalReference.trim().length > 160
    ) {
      throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
        message:
          'externalReference must be a non-empty string with maximum 160 characters.',
      });
    }

    // Currency
    if (payload.currency !== undefined && payload.currency !== null) {
      if (
        typeof payload.currency !== 'string' ||
        payload.currency.trim().toUpperCase() !== 'BDT'
      ) {
        throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
          message: "currency must be 'BDT'.",
        });
      }
    }

    const grossMinorStr = this.validateNonnegativeMoney(
      payload.grossMinor,
      'grossMinor',
    );
    const feesMinorStr = this.validateNonnegativeMoney(
      payload.feesMinor,
      'feesMinor',
    );
    const adjustmentsMinorStr = this.validateSignedMoney(
      payload.adjustmentsMinor,
      'adjustmentsMinor',
    );
    const netMinorStr = this.validateSignedMoney(payload.netMinor, 'netMinor');
    const settledAtStr = this.validateIsoDate(payload.settledAt, 'settledAt');

    // Conservation Equation: netMinor = grossMinor - feesMinor + adjustmentsMinor
    const gross = BigInt(grossMinorStr);
    const fees = BigInt(feesMinorStr);
    const adjustments = BigInt(adjustmentsMinorStr);
    const net = BigInt(netMinorStr);

    if (net !== gross - fees + adjustments) {
      throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
        message: `Settlement netMinor (${netMinorStr}) does not equal grossMinor (${grossMinorStr}) - feesMinor (${feesMinorStr}) + adjustmentsMinor (${adjustmentsMinorStr}).`,
      });
    }

    return {
      provider: payload.provider.trim(),
      merchantAccount: payload.merchantAccount.trim(),
      externalReference: payload.externalReference.trim(),
      grossMinor: grossMinorStr,
      feesMinor: feesMinorStr,
      adjustmentsMinor: adjustmentsMinorStr,
      netMinor: netMinorStr,
      settledAt: settledAtStr,
      currency: 'BDT',
    };
  }

  /**
   * Validates ReplaceAllocationsInput payload.
   */
  validateReplaceAllocationsInput(raw: unknown): ReplaceAllocationsInput {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
      throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
        message: 'Request payload must be a JSON object.',
      });
    }

    const payload = raw as Record<string, unknown>;
    const allowedFields = new Set(['allocations', 'reason']);

    for (const key of Object.keys(payload)) {
      if (!allowedFields.has(key)) {
        throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
          message: `Unknown property '${key}' in payload.`,
        });
      }
    }

    // Reason (5..500)
    if (
      typeof payload.reason !== 'string' ||
      payload.reason.trim().length < 5 ||
      payload.reason.trim().length > 500
    ) {
      throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
        message: 'reason must be a string between 5 and 500 characters.',
      });
    }

    // Allocations array (0..200)
    if (!Array.isArray(payload.allocations)) {
      throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
        message: 'allocations must be an array.',
      });
    }

    if (payload.allocations.length > 200) {
      throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
        message:
          'allocations array cannot exceed the maximum limit of 200 items.',
      });
    }

    const validatedAllocations: SettlementAllocationInput[] = [];
    const seenLineReferences = new Set<string>();

    const lineAllowedFields = new Set([
      'externalLineReference',
      'paymentAttemptId',
      'grossMinor',
      'feesMinor',
      'adjustmentsMinor',
      'netMinor',
      'shipmentId',
    ]);

    for (let i = 0; i < payload.allocations.length; i++) {
      const lineRaw = payload.allocations[i];
      if (!lineRaw || typeof lineRaw !== 'object' || Array.isArray(lineRaw)) {
        throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
          message: `allocations[${i}] must be a JSON object.`,
        });
      }

      const line = lineRaw as Record<string, unknown>;
      for (const key of Object.keys(line)) {
        if (!lineAllowedFields.has(key)) {
          throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
            message: `Unknown property '${key}' in allocations[${i}].`,
          });
        }
      }

      // externalLineReference (1..160)
      if (
        typeof line.externalLineReference !== 'string' ||
        line.externalLineReference.trim().length === 0 ||
        line.externalLineReference.trim().length > 160
      ) {
        throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
          message: `allocations[${i}].externalLineReference must be a non-empty string with maximum 160 characters.`,
        });
      }

      const externalLineRef = line.externalLineReference.trim();
      if (seenLineReferences.has(externalLineRef)) {
        throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
          message: `Duplicate externalLineReference '${externalLineRef}' found in allocations.`,
        });
      }
      seenLineReferences.add(externalLineRef);

      // paymentAttemptId (mandatory UUID)
      if (
        line.paymentAttemptId === undefined ||
        line.paymentAttemptId === null
      ) {
        throw new DomainException(
          DOMAIN_ERROR_CODES.PAYMENT_COLLECTION_REQUIRED,
          {
            message: `allocations[${i}].paymentAttemptId is required. Shipment-only allocations are forbidden.`,
          },
        );
      }
      const paymentAttemptId = this.validateId(
        line.paymentAttemptId,
        `allocations[${i}].paymentAttemptId`,
      );

      // Optional shipmentId
      let shipmentId: string | undefined;
      if (line.shipmentId !== undefined && line.shipmentId !== null) {
        shipmentId = this.validateId(
          line.shipmentId,
          `allocations[${i}].shipmentId`,
        );
      }

      // Money fields
      const grossMinorStr = this.validateNonnegativeMoney(
        line.grossMinor,
        `allocations[${i}].grossMinor`,
      );
      const feesMinorStr = this.validateNonnegativeMoney(
        line.feesMinor,
        `allocations[${i}].feesMinor`,
      );
      const adjustmentsMinorStr = this.validateSignedMoney(
        line.adjustmentsMinor,
        `allocations[${i}].adjustmentsMinor`,
      );
      const netMinorStr = this.validateSignedMoney(
        line.netMinor,
        `allocations[${i}].netMinor`,
      );

      // Conservation equation on line
      const gross = BigInt(grossMinorStr);
      const fees = BigInt(feesMinorStr);
      const adjustments = BigInt(adjustmentsMinorStr);
      const net = BigInt(netMinorStr);

      if (net !== gross - fees + adjustments) {
        throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
          message: `allocations[${i}].netMinor (${netMinorStr}) does not equal grossMinor (${grossMinorStr}) - feesMinor (${feesMinorStr}) + adjustmentsMinor (${adjustmentsMinorStr}).`,
        });
      }

      validatedAllocations.push({
        externalLineReference: externalLineRef,
        paymentAttemptId,
        grossMinor: grossMinorStr,
        feesMinor: feesMinorStr,
        adjustmentsMinor: adjustmentsMinorStr,
        netMinor: netMinorStr,
        shipmentId,
      });
    }

    return {
      allocations: validatedAllocations,
      reason: payload.reason.trim(),
    };
  }

  /**
   * Validates SettlementListQuery parameters.
   */
  validateListQuery(raw: Record<string, unknown>): SettlementListQuery {
    const result: SettlementListQuery = {};

    if (raw.status !== undefined && raw.status !== null) {
      if (
        typeof raw.status !== 'string' ||
        !ALLOWED_SETTLEMENT_STATUSES.includes(raw.status as SettlementStatus)
      ) {
        throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
          message: `status must be one of: ${ALLOWED_SETTLEMENT_STATUSES.join(', ')}.`,
        });
      }
      result.status = raw.status as SettlementStatus;
    }

    if (raw.dateFrom !== undefined && raw.dateFrom !== null) {
      result.dateFrom = this.validateIsoDate(raw.dateFrom, 'dateFrom');
    }

    if (raw.dateTo !== undefined && raw.dateTo !== null) {
      result.dateTo = this.validateIsoDate(raw.dateTo, 'dateTo');
    }

    if (raw.limit !== undefined && raw.limit !== null) {
      const parsedLimit = Number(raw.limit);
      if (
        !Number.isInteger(parsedLimit) ||
        parsedLimit < 1 ||
        parsedLimit > 100
      ) {
        throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
          message: 'limit must be an integer between 1 and 100.',
        });
      }
      result.limit = parsedLimit;
    }

    if (raw.cursor !== undefined && raw.cursor !== null) {
      if (typeof raw.cursor !== 'string' || raw.cursor.trim().length === 0) {
        throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
          message: 'cursor must be a non-empty string.',
        });
      }
      result.cursor = raw.cursor.trim();
    }

    return result;
  }
}
