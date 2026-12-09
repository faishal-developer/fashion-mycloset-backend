import { HttpException } from '@nestjs/common';
import { type DomainErrorCode, ERROR_DEFINITIONS } from './error-catalog.js';
import type { ErrorDetail } from '../filters/global-exception.filter.js';

export interface DomainExceptionOptions {
  readonly message?: string;
  readonly details?: readonly ErrorDetail[];
  readonly retryable?: boolean;
}

/**
 * Standard typed domain exception representing canonical business and transport errors.
 * Automatically aligns with API SPECIFICATION.md § 2.3 response envelope.
 */
export class DomainException extends HttpException {
  public readonly code: DomainErrorCode;
  public readonly details?: readonly ErrorDetail[];
  public readonly retryable: boolean;

  constructor(code: DomainErrorCode, options?: DomainExceptionOptions) {
    const definition = ERROR_DEFINITIONS[code];
    const message = options?.message ?? definition.defaultMessage;
    const status = definition.status;
    const retryable = options?.retryable ?? definition.retryable;
    const details = options?.details;

    super(
      {
        code,
        message,
        details,
        retryable,
      },
      status,
    );

    this.code = code;
    this.message = message;
    this.details = details;
    this.retryable = retryable;
  }
}
