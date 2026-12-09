import { HttpStatus } from '@nestjs/common';

/**
 * Canonical domain error codes strictly conforming to:
 * - API SPECIFICATION.md § 2.3 (Success and error bodies)
 */
export const DOMAIN_ERROR_CODES = {
  // 400 Bad Request
  MALFORMED_JSON: 'MALFORMED_JSON',
  INVALID_CURSOR: 'INVALID_CURSOR',
  INVALID_FORMAT: 'INVALID_FORMAT',

  // 401 Unauthorized
  AUTH_REQUIRED: 'AUTH_REQUIRED',
  TOKEN_EXPIRED: 'TOKEN_EXPIRED',
  SESSION_REVOKED: 'SESSION_REVOKED',
  INVALID_CREDENTIALS: 'INVALID_CREDENTIALS',

  // 403 Forbidden
  PERMISSION_DENIED: 'PERMISSION_DENIED',
  CSRF_INVALID: 'CSRF_INVALID',
  CUSTOMER_REQUIRED: 'CUSTOMER_REQUIRED',
  CONSENT_REQUIRED: 'CONSENT_REQUIRED',

  // 404 Not Found
  NOT_FOUND: 'NOT_FOUND',
  RESOURCE_NOT_FOUND: 'NOT_FOUND',
  ORDER_NOT_FOUND: 'NOT_FOUND',

  // 409 Conflict
  CART_ALREADY_CONVERTED: 'CART_ALREADY_CONVERTED',
  IDEMPOTENCY_CONFLICT: 'IDEMPOTENCY_CONFLICT',
  STOCK_UNAVAILABLE: 'STOCK_UNAVAILABLE',
  QUOTE_CHANGED: 'QUOTE_CHANGED',
  INVALID_TRANSITION: 'INVALID_TRANSITION',
  COUPON_LIMIT_REACHED: 'COUPON_LIMIT_REACHED',
  DEPENDENCY_NOT_READY: 'DEPENDENCY_NOT_READY',
  RESOURCE_IN_USE: 'RESOURCE_IN_USE',
  DELIVERY_COST_NOT_POSTED: 'DELIVERY_COST_NOT_POSTED',
  CONFLICT: 'CONFLICT',

  // 410 Gone
  QUOTE_EXPIRED: 'QUOTE_EXPIRED',
  EXPORT_EXPIRED: 'EXPORT_EXPIRED',
  RESOURCE_EXPIRED: 'RESOURCE_EXPIRED',

  // 412 Precondition Failed
  EDIT_CONFLICT: 'EDIT_CONFLICT',

  // 413 Payload Too Large
  PAYLOAD_TOO_LARGE: 'PAYLOAD_TOO_LARGE',

  // 415 Unsupported Media Type
  UNSUPPORTED_MEDIA_TYPE: 'UNSUPPORTED_MEDIA_TYPE',

  // 422 Unprocessable Entity
  VALIDATION_FAILED: 'VALIDATION_FAILED',
  WEIGHT_REQUIRED: 'WEIGHT_REQUIRED',
  PAYMENT_COLLECTION_REQUIRED: 'PAYMENT_COLLECTION_REQUIRED',
  CATEGORY_DEPTH_EXCEEDED: 'CATEGORY_DEPTH_EXCEEDED',
  ROOT_CATEGORY_PROTECTED: 'ROOT_CATEGORY_PROTECTED',
  PAYMENT_METHOD_UNAVAILABLE: 'PAYMENT_METHOD_UNAVAILABLE',
  UNSAFE_MEDIA_URL: 'UNSAFE_MEDIA_URL',
  RETENTION_FLOOR_VIOLATION: 'RETENTION_FLOOR_VIOLATION',

  // 428 Precondition Required
  PRECONDITION_REQUIRED: 'PRECONDITION_REQUIRED',

  // 429 Too Many Requests
  RATE_LIMITED: 'RATE_LIMITED',

  // 500 Internal Server Error
  INTERNAL_ERROR: 'INTERNAL_ERROR',

  // 503 Service Unavailable
  MAINTENANCE_ACTIVE: 'MAINTENANCE_ACTIVE',
  SERVICE_UNAVAILABLE: 'SERVICE_UNAVAILABLE',
  CAPACITY_LIMIT: 'CAPACITY_LIMIT',
} as const;

export type DomainErrorCode =
  (typeof DOMAIN_ERROR_CODES)[keyof typeof DOMAIN_ERROR_CODES];

export interface ErrorDefinition {
  readonly status: number;
  readonly defaultMessage: string;
  readonly retryable: boolean;
}

export const ERROR_DEFINITIONS: Record<DomainErrorCode, ErrorDefinition> = {
  // 400
  [DOMAIN_ERROR_CODES.MALFORMED_JSON]: {
    status: HttpStatus.BAD_REQUEST,
    defaultMessage: 'Malformed JSON in request body.',
    retryable: false,
  },
  [DOMAIN_ERROR_CODES.INVALID_CURSOR]: {
    status: HttpStatus.BAD_REQUEST,
    defaultMessage: 'The provided pagination cursor is invalid or malformed.',
    retryable: false,
  },
  [DOMAIN_ERROR_CODES.INVALID_FORMAT]: {
    status: HttpStatus.BAD_REQUEST,
    defaultMessage: 'Request parameters are in an invalid format.',
    retryable: false,
  },

  // 401
  [DOMAIN_ERROR_CODES.AUTH_REQUIRED]: {
    status: HttpStatus.UNAUTHORIZED,
    defaultMessage: 'Authentication is required to access this resource.',
    retryable: false,
  },
  [DOMAIN_ERROR_CODES.TOKEN_EXPIRED]: {
    status: HttpStatus.UNAUTHORIZED,
    defaultMessage: 'Access token has expired. Please refresh your session.',
    retryable: true,
  },
  [DOMAIN_ERROR_CODES.SESSION_REVOKED]: {
    status: HttpStatus.UNAUTHORIZED,
    defaultMessage: 'Your session has been revoked. Please log in again.',
    retryable: false,
  },
  [DOMAIN_ERROR_CODES.INVALID_CREDENTIALS]: {
    status: HttpStatus.UNAUTHORIZED,
    defaultMessage: 'Invalid credentials provided.',
    retryable: false,
  },

  // 403
  [DOMAIN_ERROR_CODES.PERMISSION_DENIED]: {
    status: HttpStatus.FORBIDDEN,
    defaultMessage: 'You do not have permission to perform this action.',
    retryable: false,
  },
  [DOMAIN_ERROR_CODES.CSRF_INVALID]: {
    status: HttpStatus.FORBIDDEN,
    defaultMessage: 'Invalid or missing CSRF token.',
    retryable: false,
  },
  [DOMAIN_ERROR_CODES.CUSTOMER_REQUIRED]: {
    status: HttpStatus.FORBIDDEN,
    defaultMessage:
      'A registered customer account is required for this operation.',
    retryable: false,
  },
  [DOMAIN_ERROR_CODES.CONSENT_REQUIRED]: {
    status: HttpStatus.FORBIDDEN,
    defaultMessage: 'Explicit customer consent is required for this action.',
    retryable: false,
  },

  // 404
  [DOMAIN_ERROR_CODES.NOT_FOUND]: {
    status: HttpStatus.NOT_FOUND,
    defaultMessage: 'The requested resource was not found.',
    retryable: false,
  },

  // 409
  [DOMAIN_ERROR_CODES.CART_ALREADY_CONVERTED]: {
    status: HttpStatus.CONFLICT,
    defaultMessage: 'This cart has already been converted to an order.',
    retryable: false,
  },
  [DOMAIN_ERROR_CODES.IDEMPOTENCY_CONFLICT]: {
    status: HttpStatus.CONFLICT,
    defaultMessage:
      'A request with this idempotency key already exists with different payload.',
    retryable: false,
  },
  [DOMAIN_ERROR_CODES.STOCK_UNAVAILABLE]: {
    status: HttpStatus.CONFLICT,
    defaultMessage:
      'One or more items in your cart are no longer available in the requested quantity.',
    retryable: false,
  },
  [DOMAIN_ERROR_CODES.QUOTE_CHANGED]: {
    status: HttpStatus.CONFLICT,
    defaultMessage:
      'Prices, promotions, or delivery fees changed since the quote was created.',
    retryable: true,
  },
  [DOMAIN_ERROR_CODES.INVALID_TRANSITION]: {
    status: HttpStatus.CONFLICT,
    defaultMessage: 'The requested state transition is not allowed.',
    retryable: false,
  },
  [DOMAIN_ERROR_CODES.COUPON_LIMIT_REACHED]: {
    status: HttpStatus.CONFLICT,
    defaultMessage: 'The usage limit for this coupon has been reached.',
    retryable: false,
  },
  [DOMAIN_ERROR_CODES.DEPENDENCY_NOT_READY]: {
    status: HttpStatus.CONFLICT,
    defaultMessage:
      'Required dependency or prerequisite record is not yet ready.',
    retryable: true,
  },
  [DOMAIN_ERROR_CODES.RESOURCE_IN_USE]: {
    status: HttpStatus.CONFLICT,
    defaultMessage:
      'The resource cannot be modified or removed because it is in active use.',
    retryable: false,
  },
  [DOMAIN_ERROR_CODES.DELIVERY_COST_NOT_POSTED]: {
    status: HttpStatus.CONFLICT,
    defaultMessage: 'Shipment delivery cost has not been posted yet.',
    retryable: false,
  },
  [DOMAIN_ERROR_CODES.CONFLICT]: {
    status: HttpStatus.CONFLICT,
    defaultMessage: 'The request conflicts with current domain resource state.',
    retryable: false,
  },

  // 410
  [DOMAIN_ERROR_CODES.QUOTE_EXPIRED]: {
    status: HttpStatus.GONE,
    defaultMessage:
      'The checkout quote has expired. Please recalculate totals.',
    retryable: true,
  },
  [DOMAIN_ERROR_CODES.EXPORT_EXPIRED]: {
    status: HttpStatus.GONE,
    defaultMessage:
      'The requested export file has expired and is no longer available.',
    retryable: false,
  },
  [DOMAIN_ERROR_CODES.RESOURCE_EXPIRED]: {
    status: HttpStatus.GONE,
    defaultMessage: 'The requested transient resource has expired.',
    retryable: false,
  },

  // 412
  [DOMAIN_ERROR_CODES.EDIT_CONFLICT]: {
    status: HttpStatus.PRECONDITION_FAILED,
    defaultMessage:
      'The resource has been modified since it was loaded. Please refetch and reconcile.',
    retryable: false,
  },

  // 413
  [DOMAIN_ERROR_CODES.PAYLOAD_TOO_LARGE]: {
    status: HttpStatus.PAYLOAD_TOO_LARGE,
    defaultMessage: 'Request payload exceeds the maximum allowed ceiling.',
    retryable: false,
  },

  // 415
  [DOMAIN_ERROR_CODES.UNSUPPORTED_MEDIA_TYPE]: {
    status: HttpStatus.UNSUPPORTED_MEDIA_TYPE,
    defaultMessage:
      'Unsupported media type. Content-Type must be application/json.',
    retryable: false,
  },

  // 422
  [DOMAIN_ERROR_CODES.VALIDATION_FAILED]: {
    status: HttpStatus.UNPROCESSABLE_ENTITY,
    defaultMessage: 'Please correct the highlighted fields.',
    retryable: false,
  },
  [DOMAIN_ERROR_CODES.WEIGHT_REQUIRED]: {
    status: HttpStatus.UNPROCESSABLE_ENTITY,
    defaultMessage:
      'Product variant weight is required for weight-based delivery rates.',
    retryable: false,
  },
  [DOMAIN_ERROR_CODES.PAYMENT_COLLECTION_REQUIRED]: {
    status: HttpStatus.UNPROCESSABLE_ENTITY,
    defaultMessage: 'Payment collection must be completed or reconciled.',
    retryable: false,
  },
  [DOMAIN_ERROR_CODES.CATEGORY_DEPTH_EXCEEDED]: {
    status: HttpStatus.UNPROCESSABLE_ENTITY,
    defaultMessage:
      'Categories cannot exceed the maximum permitted depth of 3 levels.',
    retryable: false,
  },
  [DOMAIN_ERROR_CODES.ROOT_CATEGORY_PROTECTED]: {
    status: HttpStatus.UNPROCESSABLE_ENTITY,
    defaultMessage:
      'Root categories cannot be deleted, reparented, or archived.',
    retryable: false,
  },
  [DOMAIN_ERROR_CODES.PAYMENT_METHOD_UNAVAILABLE]: {
    status: HttpStatus.UNPROCESSABLE_ENTITY,
    defaultMessage: 'The selected payment method is not available.',
    retryable: false,
  },
  [DOMAIN_ERROR_CODES.UNSAFE_MEDIA_URL]: {
    status: HttpStatus.UNPROCESSABLE_ENTITY,
    defaultMessage:
      'The media link does not conform to approved HTTPS domain allowlist.',
    retryable: false,
  },
  [DOMAIN_ERROR_CODES.RETENTION_FLOOR_VIOLATION]: {
    status: HttpStatus.UNPROCESSABLE_ENTITY,
    defaultMessage:
      'Retention period cannot be set below mandatory minimum floor.',
    retryable: false,
  },

  // 428
  [DOMAIN_ERROR_CODES.PRECONDITION_REQUIRED]: {
    status: HttpStatus.PRECONDITION_REQUIRED,
    defaultMessage:
      'This mutating operation requires an If-Match header with a current ETag.',
    retryable: false,
  },

  // 429
  [DOMAIN_ERROR_CODES.RATE_LIMITED]: {
    status: HttpStatus.TOO_MANY_REQUESTS,
    defaultMessage: 'Too many requests. Please wait before retrying.',
    retryable: true,
  },

  // 500
  [DOMAIN_ERROR_CODES.INTERNAL_ERROR]: {
    status: HttpStatus.INTERNAL_SERVER_ERROR,
    defaultMessage: 'An unexpected internal server error occurred.',
    retryable: false,
  },

  // 503
  [DOMAIN_ERROR_CODES.MAINTENANCE_ACTIVE]: {
    status: HttpStatus.SERVICE_UNAVAILABLE,
    defaultMessage:
      'The store is currently undergoing maintenance. Please check back shortly.',
    retryable: true,
  },
  [DOMAIN_ERROR_CODES.SERVICE_UNAVAILABLE]: {
    status: HttpStatus.SERVICE_UNAVAILABLE,
    defaultMessage: 'The requested service is temporarily unavailable.',
    retryable: true,
  },
  [DOMAIN_ERROR_CODES.CAPACITY_LIMIT]: {
    status: HttpStatus.SERVICE_UNAVAILABLE,
    defaultMessage:
      'Server capacity limit reached. Please retry after a brief delay.',
    retryable: true,
  },
};
