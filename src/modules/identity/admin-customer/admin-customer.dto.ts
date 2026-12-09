import { DomainException } from '../../platform/errors/domain-exception.js';
import type { ErrorDetail } from '../../platform/filters/global-exception.filter.js';

export interface AdminCustomerOrderSummary {
  totalOrders: number;
  lastOrderAt: string | null;
}

export interface AdminCustomerVerifiedContacts {
  email?: string;
  phone?: string;
}

export interface AdminCustomerResponse {
  id: string;
  userId: string;
  displayName: string;
  locale: string;
  status: string;
  verifiedContacts: AdminCustomerVerifiedContacts;
  createdAt: string;
  orderSummary: AdminCustomerOrderSummary;
}

export interface AdminCustomerStatusInput {
  status: 'active' | 'disabled';
  reason: string;
}

export interface AdminCustomerQueryInput {
  cursor?: string;
  q?: string;
  status?: 'active' | 'disabled' | 'pending_registration';
  limit?: number;
}

const ALLOWED_ADMIN_STATUS_TRANSITIONS = new Set(['active', 'disabled']);
const ALLOWED_QUERY_STATUSES = new Set([
  'active',
  'disabled',
  'pending_registration',
]);

/**
 * Validates admin customer status transition payload conforming to
 * API SPECIFICATION.md § 12.1:
 * - status: 'active' | 'disabled'
 * - reason: string (5..500 chars)
 */
export function validateAdminCustomerStatusInput(
  data: unknown,
): AdminCustomerStatusInput {
  const details: ErrorDetail[] = [];

  if (!data || typeof data !== 'object' || Array.isArray(data)) {
    throw new DomainException('VALIDATION_FAILED', {
      message: 'Request body must be a valid JSON object.',
      details: [
        {
          field: 'body',
          code: 'INVALID_BODY',
          message: 'Expected a non-array JSON object',
        },
      ],
    });
  }

  const raw = data as Record<string, unknown>;
  const keys = Object.keys(raw);

  for (const key of keys) {
    if (key !== 'status' && key !== 'reason') {
      details.push({
        field: key,
        code: 'UNKNOWN_FIELD',
        message: `Unknown field '${key}' is not allowed in status change payload`,
      });
    }
  }

  let status: 'active' | 'disabled' | undefined;
  if (!('status' in raw) || typeof raw.status !== 'string') {
    details.push({
      field: 'status',
      code: 'REQUIRED_FIELD',
      message: 'status is required and must be either "active" or "disabled"',
    });
  } else {
    const normStatus = raw.status.trim().toLowerCase();
    if (!ALLOWED_ADMIN_STATUS_TRANSITIONS.has(normStatus)) {
      details.push({
        field: 'status',
        code: 'INVALID_STATUS',
        message: 'status must be either "active" or "disabled"',
      });
    } else {
      status = normStatus as 'active' | 'disabled';
    }
  }

  let reason = '';
  if (!('reason' in raw) || typeof raw.reason !== 'string') {
    details.push({
      field: 'reason',
      code: 'REQUIRED_FIELD',
      message:
        'reason is required and must be a string explaining the status change',
    });
  } else {
    reason = raw.reason.trim();
    if (reason.length < 5 || reason.length > 500) {
      details.push({
        field: 'reason',
        code: 'INVALID_LENGTH',
        message: 'reason must be between 5 and 500 characters',
      });
    }
  }

  if (details.length > 0 || !status) {
    throw new DomainException('VALIDATION_FAILED', {
      message: 'Admin customer status change validation failed',
      details,
    });
  }

  return { status, reason };
}

/**
 * Validates query parameters for GET /admin/customers.
 */
export function validateAdminCustomerQueryInput(
  query: Record<string, unknown>,
): AdminCustomerQueryInput {
  const result: AdminCustomerQueryInput = {};

  if (typeof query.cursor === 'string' && query.cursor.trim()) {
    result.cursor = query.cursor.trim();
  }

  if (typeof query.q === 'string' && query.q.trim()) {
    const trimmed = query.q.trim();
    if (trimmed.length > 100) {
      throw new DomainException('VALIDATION_FAILED', {
        message: 'Search query parameter "q" cannot exceed 100 characters',
        details: [
          {
            field: 'q',
            code: 'QUERY_TOO_LONG',
            message: 'Search query parameter "q" cannot exceed 100 characters',
          },
        ],
      });
    }
    result.q = trimmed;
  }

  if (typeof query.status === 'string' && query.status.trim()) {
    const norm = query.status.trim().toLowerCase();
    if (
      !ALLOWED_QUERY_STATUSES.has(
        norm as 'active' | 'disabled' | 'pending_registration',
      )
    ) {
      throw new DomainException('VALIDATION_FAILED', {
        message: `Status filter must be one of: ${Array.from(ALLOWED_QUERY_STATUSES).join(', ')}`,
        details: [
          {
            field: 'status',
            code: 'INVALID_FILTER',
            message: `Status filter must be one of: ${Array.from(ALLOWED_QUERY_STATUSES).join(', ')}`,
          },
        ],
      });
    }
    result.status = norm as 'active' | 'disabled' | 'pending_registration';
  }

  if (query.limit !== undefined) {
    const parsedLimit = Number(query.limit);
    if (
      !Number.isInteger(parsedLimit) ||
      parsedLimit < 1 ||
      parsedLimit > 100
    ) {
      throw new DomainException('VALIDATION_FAILED', {
        message: 'limit parameter must be an integer between 1 and 100',
        details: [
          {
            field: 'limit',
            code: 'INVALID_LIMIT',
            message: 'limit parameter must be an integer between 1 and 100',
          },
        ],
      });
    }
    result.limit = parsedLimit;
  }

  return result;
}
