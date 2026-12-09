import {
  ExceptionFilter,
  Catch,
  ArgumentsHost,
  HttpException,
  HttpStatus,
} from '@nestjs/common';
import type { FastifyReply, FastifyRequest } from 'fastify';
import { JsonParsingError } from '../http/json-parser.js';
import { DomainException } from '../errors/domain-exception.js';

export interface ErrorDetail {
  readonly field: string;
  readonly code: string;
  readonly message: string;
}

export interface ErrorResponseEnvelope {
  readonly error: {
    readonly code: string;
    readonly message: string;
    readonly requestId: string;
    readonly retryable: boolean;
    readonly details?: readonly ErrorDetail[];
  };
}

@Catch()
export class GlobalExceptionFilter implements ExceptionFilter {
  catch(exception: unknown, host: ArgumentsHost): void {
    const ctx = host.switchToHttp();
    const reply = ctx.getResponse<FastifyReply>();
    const request = ctx.getRequest<FastifyRequest>();

    const requestId =
      request?.requestId ??
      (request?.raw as unknown as { requestId?: string })?.requestId ??
      '00000000-0000-4000-8000-000000000000';

    let status = HttpStatus.INTERNAL_SERVER_ERROR;
    let code = 'INTERNAL_ERROR';
    let message = 'An unexpected internal server error occurred.';
    let details: ErrorDetail[] | undefined = undefined;
    let retryable = false;

    if (!(exception instanceof DomainException)) {
      console.error('[GlobalExceptionFilter] Caught exception:', exception);
    }

    if (exception instanceof DomainException) {
      status = exception.getStatus();
      code = exception.code;
      message = exception.message;
      details = exception.details as ErrorDetail[] | undefined;
      retryable = exception.retryable;
    } else if (exception instanceof JsonParsingError) {
      status = exception.statusCode;
      code = exception.code;
      message = exception.message;
    } else if (exception instanceof HttpException) {
      status = exception.getStatus();
      const response = exception.getResponse();

      if (typeof response === 'string') {
        message = response;
      } else if (typeof response === 'object' && response !== null) {
        const resObj = response as Record<string, unknown>;
        if (typeof resObj.code === 'string') {
          code = resObj.code;
        }
        if (typeof resObj.message === 'string') {
          message = resObj.message;
        } else if (Array.isArray(resObj.message)) {
          // NestJS validation pipe default error format
          message = 'Please correct the highlighted fields.';
          details = (resObj.message as unknown[]).map((item, index) => {
            if (typeof item === 'string') {
              return {
                field: `field_${index}`,
                code: 'INVALID_INPUT',
                message: item,
              };
            }
            const errObj =
              item && typeof item === 'object'
                ? (item as Record<string, unknown>)
                : {};
            const field =
              typeof errObj.field === 'string'
                ? errObj.field
                : `field_${index}`;
            const errCode =
              typeof errObj.code === 'string' ? errObj.code : 'INVALID_INPUT';
            const errMsg =
              typeof errObj.message === 'string'
                ? errObj.message
                : 'Invalid value.';
            return {
              field,
              code: errCode,
              message: errMsg,
            };
          });
        }
        if (Array.isArray(resObj.details)) {
          details = resObj.details as ErrorDetail[];
        }
        if (typeof resObj.retryable === 'boolean') {
          retryable = resObj.retryable;
        }
      }

      // Map status codes to default canonical codes if code was not customized
      if (code === 'INTERNAL_ERROR') {
        code = this.mapStatusToCode(status);
      }
    } else if (typeof exception === 'object' && exception !== null) {
      const err = exception as Record<string, unknown>;
      // Check Fastify specific error codes
      if (err.code === 'FST_ERR_CTP_BODY_TOO_LARGE') {
        status = HttpStatus.PAYLOAD_TOO_LARGE;
        code = 'PAYLOAD_TOO_LARGE';
        message = 'Request payload exceeds allowed limit.';
      } else if (err.code === 'FST_ERR_CTP_INVALID_MEDIA_TYPE') {
        status = HttpStatus.UNSUPPORTED_MEDIA_TYPE;
        code = 'UNSUPPORTED_MEDIA_TYPE';
        message =
          'Unsupported media type. Content-Type must be application/json.';
      } else if (typeof err.statusCode === 'number') {
        status = err.statusCode;
        code = this.mapStatusToCode(status);
        if (typeof err.message === 'string' && status < 500) {
          message = err.message;
        }
      }
    }

    // Safety: Redact unhandled internal server errors
    if (status >= 500 && !(exception instanceof DomainException)) {
      code = status === 503 ? 'SERVICE_UNAVAILABLE' : 'INTERNAL_ERROR';
      if (status !== 503) {
        message = 'An unexpected internal server error occurred.';
        details = undefined;
      }
    }

    const payload: ErrorResponseEnvelope = {
      error: {
        code,
        message,
        requestId,
        retryable,
        ...(details && details.length > 0 ? { details } : {}),
      },
    };

    // Ensure headers are sent
    reply.header('x-request-id', requestId);
    if (!reply.hasHeader('cache-control')) {
      reply.header('cache-control', 'private, no-store');
    }
    reply.header('x-content-type-options', 'nosniff');

    void reply.status(status).send(payload);
  }

  private mapStatusToCode(status: number): string {
    switch (status) {
      case HttpStatus.BAD_REQUEST:
        return 'MALFORMED_JSON';
      case HttpStatus.UNAUTHORIZED:
        return 'AUTH_REQUIRED';
      case HttpStatus.FORBIDDEN:
        return 'PERMISSION_DENIED';
      case HttpStatus.NOT_FOUND:
        return 'NOT_FOUND';
      case HttpStatus.CONFLICT:
        return 'IDEMPOTENCY_CONFLICT';
      case HttpStatus.GONE:
        return 'RESOURCE_EXPIRED';
      case HttpStatus.PRECONDITION_FAILED:
        return 'EDIT_CONFLICT';
      case HttpStatus.PAYLOAD_TOO_LARGE:
        return 'PAYLOAD_TOO_LARGE';
      case HttpStatus.UNSUPPORTED_MEDIA_TYPE:
        return 'UNSUPPORTED_MEDIA_TYPE';
      case HttpStatus.UNPROCESSABLE_ENTITY:
        return 'VALIDATION_FAILED';
      case HttpStatus.PRECONDITION_REQUIRED:
        return 'PRECONDITION_REQUIRED';
      case HttpStatus.TOO_MANY_REQUESTS:
        return 'RATE_LIMITED';
      case HttpStatus.SERVICE_UNAVAILABLE:
        return 'SERVICE_UNAVAILABLE';
      default:
        return status >= 500 ? 'INTERNAL_ERROR' : 'REQUEST_FAILED';
    }
  }
}
