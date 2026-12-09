import { Injectable } from '@nestjs/common';
import { DomainException } from '../platform/errors/domain-exception.js';
import { DOMAIN_ERROR_CODES } from '../platform/errors/error-catalog.js';
import type {
  OrderClaimInput,
  SupportOrderClaimInput,
} from './orders.types.js';

const ALLOWED_ORDER_CLAIM_FIELDS = new Set(['publicNumber', 'receiptToken']);

const ALLOWED_SUPPORT_CLAIM_FIELDS = new Set([
  'orderId',
  'method',
  'reason',
  'evidenceSummary',
]);

const UUID_REGEX =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

const PUBLIC_NUMBER_REGEX = /^CM-[2-9A-HJ-NP-Z]{8}$/;

@Injectable()
export class OrderClaimValidatorService {
  /**
   * Validates OrderClaimInput for POST /me/order-claims.
   * Rejects unknown fields with 422 VALIDATION_FAILED (UNKNOWN_FIELD).
   */
  public validateOrderClaimInput(raw: unknown): OrderClaimInput {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
      throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
        message: 'Request body must be a valid JSON object.',
        details: [
          {
            field: 'body',
            code: 'INVALID_TYPE',
            message: 'Expected JSON object',
          },
        ],
      });
    }

    const payload = raw as Record<string, unknown>;

    for (const key of Object.keys(payload)) {
      if (!ALLOWED_ORDER_CLAIM_FIELDS.has(key)) {
        throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
          message: `Unknown field '${key}' in order claim payload.`,
          details: [
            {
              field: key,
              code: 'UNKNOWN_FIELD',
              message: `Unknown field '${key}'`,
            },
          ],
        });
      }
    }

    // publicNumber
    if (
      typeof payload.publicNumber !== 'string' ||
      !payload.publicNumber.trim()
    ) {
      throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
        message: 'publicNumber is required and must be a string.',
        details: [
          {
            field: 'publicNumber',
            code: 'REQUIRED',
            message: 'publicNumber is required',
          },
        ],
      });
    }

    const trimmedPublicNumber = payload.publicNumber.trim().toUpperCase();
    if (!PUBLIC_NUMBER_REGEX.test(trimmedPublicNumber)) {
      throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
        message: 'publicNumber must match format CM-XXXXXXXX.',
        details: [
          {
            field: 'publicNumber',
            code: 'INVALID_FORMAT',
            message: 'Must match CM- followed by 8 alphanumeric characters',
          },
        ],
      });
    }

    // receiptToken
    if (
      typeof payload.receiptToken !== 'string' ||
      !payload.receiptToken.trim()
    ) {
      throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
        message: 'receiptToken is required and must be a non-empty string.',
        details: [
          {
            field: 'receiptToken',
            code: 'REQUIRED',
            message: 'receiptToken is required',
          },
        ],
      });
    }

    const trimmedToken = payload.receiptToken.trim();
    if (trimmedToken.length < 16 || trimmedToken.length > 128) {
      throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
        message: 'receiptToken length must be between 16 and 128 characters.',
        details: [
          {
            field: 'receiptToken',
            code: 'INVALID_LENGTH',
            message: 'receiptToken must be between 16 and 128 characters',
          },
        ],
      });
    }

    return {
      publicNumber: trimmedPublicNumber,
      receiptToken: trimmedToken,
    };
  }

  /**
   * Validates SupportOrderClaimInput for POST /admin/customers/:customerId/order-claims.
   */
  public validateSupportOrderClaimInput(raw: unknown): SupportOrderClaimInput {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
      throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
        message: 'Request body must be a valid JSON object.',
        details: [
          {
            field: 'body',
            code: 'INVALID_TYPE',
            message: 'Expected JSON object',
          },
        ],
      });
    }

    const payload = raw as Record<string, unknown>;

    for (const key of Object.keys(payload)) {
      if (!ALLOWED_SUPPORT_CLAIM_FIELDS.has(key)) {
        throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
          message: `Unknown field '${key}' in support claim payload.`,
          details: [
            {
              field: key,
              code: 'UNKNOWN_FIELD',
              message: `Unknown field '${key}'`,
            },
          ],
        });
      }
    }

    // orderId
    if (typeof payload.orderId !== 'string' || !payload.orderId.trim()) {
      throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
        message: 'orderId is required and must be a valid UUID.',
        details: [
          {
            field: 'orderId',
            code: 'REQUIRED',
            message: 'orderId is required',
          },
        ],
      });
    }

    const trimmedOrderId = payload.orderId.trim();
    if (!UUID_REGEX.test(trimmedOrderId)) {
      throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
        message: 'orderId must be a valid UUID.',
        details: [
          {
            field: 'orderId',
            code: 'INVALID_UUID',
            message: 'Invalid UUID format',
          },
        ],
      });
    }

    // method
    if (
      payload.method !== 'receipt_proof' &&
      payload.method !== 'support_review'
    ) {
      throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
        message: "method must be either 'receipt_proof' or 'support_review'.",
        details: [
          {
            field: 'method',
            code: 'INVALID_ENUM',
            message: "Must be 'receipt_proof' or 'support_review'",
          },
        ],
      });
    }

    // reason
    if (typeof payload.reason !== 'string' || !payload.reason.trim()) {
      throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
        message: 'reason is required and must be a non-empty string.',
        details: [
          {
            field: 'reason',
            code: 'REQUIRED',
            message: 'reason is required',
          },
        ],
      });
    }

    const trimmedReason = payload.reason.trim();
    if (trimmedReason.length > 255) {
      throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
        message: 'reason must not exceed 255 characters.',
        details: [
          {
            field: 'reason',
            code: 'MAX_LENGTH_EXCEEDED',
            message: 'Maximum length is 255 characters',
          },
        ],
      });
    }

    // evidenceSummary
    if (
      typeof payload.evidenceSummary !== 'string' ||
      !payload.evidenceSummary.trim()
    ) {
      throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
        message: 'evidenceSummary is required and must be a non-empty string.',
        details: [
          {
            field: 'evidenceSummary',
            code: 'REQUIRED',
            message: 'evidenceSummary is required',
          },
        ],
      });
    }

    const trimmedEvidence = payload.evidenceSummary.trim();
    if (trimmedEvidence.length > 1000) {
      throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
        message: 'evidenceSummary must not exceed 1000 characters.',
        details: [
          {
            field: 'evidenceSummary',
            code: 'MAX_LENGTH_EXCEEDED',
            message: 'Maximum length is 1000 characters',
          },
        ],
      });
    }

    return {
      orderId: trimmedOrderId,
      method: payload.method as 'receipt_proof' | 'support_review',
      reason: trimmedReason,
      evidenceSummary: trimmedEvidence,
    };
  }

  /**
   * Validates X-Guest-Order-Token header for private guest order reads.
   */
  public validateGuestOrderTokenHeader(
    raw: string | string[] | undefined,
  ): string {
    const val = Array.isArray(raw) ? raw[0] : raw;
    if (!val || typeof val !== 'string' || !val.trim()) {
      throw new DomainException(DOMAIN_ERROR_CODES.NOT_FOUND, {
        message: 'Receipt capability token is required.',
      });
    }
    return val.trim();
  }
}
