import { Injectable } from '@nestjs/common';
import { DomainException } from '../platform/errors/domain-exception.js';
import { DOMAIN_ERROR_CODES } from '../platform/errors/error-catalog.js';
import {
  ALLOWED_LAUNCH_EVENT_TYPES,
  PROHIBITED_FINANCIAL_EVENT_TYPES,
  MAX_EVENT_BATCH_COUNT,
  MAX_EVENT_BATCH_BYTES,
  MAX_PROPERTIES_BYTES,
  EVENT_LATENESS_WINDOW_MS,
  EVENT_FUTURE_SKEW_WINDOW_MS,
  EVENT_KEY_REGEX,
  SENSITIVE_PROPERTY_KEYS,
  type AllowedLaunchEventType,
} from './analytics.constants.js';
import type {
  TrackingSessionInput,
  EventBatchInput,
  RawTelemetryEvent,
  BrowserDiagnosticBatchInput,
} from './analytics.types.js';

@Injectable()
export class AnalyticsValidatorService {
  /**
   * Validates tracking session input (POST /tracking/session).
   */
  validateTrackingSessionInput(raw: unknown): TrackingSessionInput {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
      throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
        message: 'Request body must be a JSON object.',
      });
    }

    const payload = raw as Record<string, unknown>;
    const allowedKeys = new Set(['campaignCode', 'landingPath', 'deviceClass']);

    for (const key of Object.keys(payload)) {
      if (!allowedKeys.has(key)) {
        throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
          message: `Unknown or unexpected payload property '${key}'.`,
        });
      }
    }

    // landingPath
    if (
      typeof payload.landingPath !== 'string' ||
      payload.landingPath.trim().length === 0
    ) {
      throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
        message: 'landingPath is required and cannot be empty.',
      });
    }
    let landingPath = payload.landingPath.trim();
    if (!landingPath.startsWith('/')) {
      landingPath = `/${landingPath}`;
    }
    if (landingPath.length > 500) {
      throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
        message: 'landingPath cannot exceed 500 characters.',
      });
    }
    landingPath = this.sanitizeUrlPath(landingPath);

    // deviceClass
    if (
      typeof payload.deviceClass !== 'string' ||
      payload.deviceClass.trim().length === 0
    ) {
      throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
        message: 'deviceClass is required and cannot be empty.',
      });
    }
    const deviceClass = payload.deviceClass.trim().toLowerCase();
    if (deviceClass.length > 50) {
      throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
        message: 'deviceClass cannot exceed 50 characters.',
      });
    }

    // optional campaignCode
    let campaignCode: string | undefined = undefined;
    if (payload.campaignCode !== undefined && payload.campaignCode !== null) {
      if (typeof payload.campaignCode !== 'string') {
        throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
          message: 'campaignCode must be a string.',
        });
      }
      const trimmed = payload.campaignCode.trim();
      if (trimmed.length > 100) {
        throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
          message: 'campaignCode cannot exceed 100 characters.',
        });
      }
      campaignCode = trimmed.length > 0 ? trimmed : undefined;
    }

    return {
      campaignCode,
      landingPath,
      deviceClass,
    };
  }

  /**
   * Validates outer event batch envelope (POST /tracking/events).
   */
  validateEventBatchEnvelope(
    raw: unknown,
    rawBodyBytes?: number,
  ): EventBatchInput {
    if (rawBodyBytes !== undefined && rawBodyBytes > MAX_EVENT_BATCH_BYTES) {
      throw new DomainException(DOMAIN_ERROR_CODES.PAYLOAD_TOO_LARGE, {
        message: `Event batch exceeds the maximum allowed ceiling of ${MAX_EVENT_BATCH_BYTES} bytes.`,
      });
    }

    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
      throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
        message:
          'Request body must be a JSON object containing an events array.',
      });
    }

    const payload = raw as Record<string, unknown>;
    const allowedKeys = new Set(['events']);

    for (const key of Object.keys(payload)) {
      if (!allowedKeys.has(key)) {
        throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
          message: `Unknown or unexpected payload property '${key}'.`,
        });
      }
    }

    if (!Array.isArray(payload.events)) {
      throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
        message: 'events property must be an array.',
      });
    }

    if (
      payload.events.length < 1 ||
      payload.events.length > MAX_EVENT_BATCH_COUNT
    ) {
      throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
        message: `Event batch must contain between 1 and ${MAX_EVENT_BATCH_COUNT} events. Received: ${payload.events.length}.`,
      });
    }

    return {
      events: payload.events as RawTelemetryEvent[],
    };
  }

  /**
   * Performs item-level structure, timestamp, and skew validation for a telemetry event.
   */
  validateEventItem(
    event: RawTelemetryEvent,
    receivedAtMs: number,
  ): {
    isValid: boolean;
    code?: string;
    occurredEpochMs?: number;
    occurredDate?: Date;
    sanitizedProperties?: Record<string, unknown>;
  } {
    if (!event || typeof event !== 'object') {
      return { isValid: false, code: 'MALFORMED_EVENT' };
    }

    // 1. eventKey structure & format
    if (
      typeof event.eventKey !== 'string' ||
      event.eventKey.length > 64 ||
      !EVENT_KEY_REGEX.test(event.eventKey)
    ) {
      return { isValid: false, code: 'INVALID_EVENT_KEY_FORMAT' };
    }

    const [keyEpochStr] = event.eventKey.split(':');
    const keyEpoch = Number(keyEpochStr);

    // 2. occurredAt date
    if (typeof event.occurredAt !== 'string') {
      return { isValid: false, code: 'INVALID_TIMESTAMP' };
    }
    const occurredDate = new Date(event.occurredAt);
    const occurredEpochMs = occurredDate.getTime();
    if (isNaN(occurredEpochMs)) {
      return { isValid: false, code: 'INVALID_TIMESTAMP' };
    }

    // 3. Immutable timestamp match
    if (keyEpoch !== occurredEpochMs) {
      return { isValid: false, code: 'TIMESTAMP_KEY_MISMATCH' };
    }

    // 4. Lateness check: at most 72 hours late
    if (occurredEpochMs < receivedAtMs - EVENT_LATENESS_WINDOW_MS) {
      return { isValid: false, code: 'STALE_TIMESTAMP' };
    }

    // 5. Future skew check: at most 5 minutes ahead of server clock
    if (occurredEpochMs > receivedAtMs + EVENT_FUTURE_SKEW_WINDOW_MS) {
      return { isValid: false, code: 'FUTURE_TIMESTAMP' };
    }

    // 6. Prohibited financial event check
    if (
      typeof event.type === 'string' &&
      PROHIBITED_FINANCIAL_EVENT_TYPES.includes(event.type.toLowerCase() as any)
    ) {
      return { isValid: false, code: 'PROHIBITED_FINANCIAL_EVENT' };
    }

    // 7. Allowed launch event types check
    if (
      typeof event.type !== 'string' ||
      !ALLOWED_LAUNCH_EVENT_TYPES.includes(event.type as AllowedLaunchEventType)
    ) {
      return { isValid: false, code: 'UNKNOWN_EVENT_TYPE' };
    }

    // 8. Properties size & PII scrubbing
    const { sanitized, isTooLarge } = this.sanitizeEventProperties(
      event.properties,
    );
    if (isTooLarge) {
      return { isValid: false, code: 'PROPERTIES_TOO_LARGE' };
    }

    return {
      isValid: true,
      occurredEpochMs,
      occurredDate,
      sanitizedProperties: sanitized,
    };
  }

  /**
   * Scrubs PII and bounds event properties size to <= 1 KiB.
   */
  sanitizeEventProperties(rawProperties: unknown): {
    sanitized: Record<string, unknown>;
    isTooLarge: boolean;
  } {
    if (
      !rawProperties ||
      typeof rawProperties !== 'object' ||
      Array.isArray(rawProperties)
    ) {
      return { sanitized: {}, isTooLarge: false };
    }

    // Check raw properties byte size first
    let rawJsonStr = '';
    try {
      rawJsonStr = JSON.stringify(rawProperties);
    } catch {
      return { sanitized: {}, isTooLarge: false };
    }

    if (Buffer.byteLength(rawJsonStr, 'utf8') > MAX_PROPERTIES_BYTES) {
      return { sanitized: {}, isTooLarge: true };
    }

    const input = rawProperties as Record<string, unknown>;
    const sanitized: Record<string, unknown> = {};

    for (const [key, val] of Object.entries(input)) {
      const lower = key.toLowerCase();
      // Skip sensitive denylist and PII keys
      if (
        SENSITIVE_PROPERTY_KEYS.has(lower) ||
        lower.includes('password') ||
        lower.includes('secret') ||
        lower.includes('token') ||
        lower.includes('email') ||
        lower.includes('phone') ||
        lower.includes('credit_card') ||
        lower.includes('auth') ||
        lower.endsWith('ip') ||
        lower.startsWith('ip_')
      ) {
        continue;
      }

      // Sanitize string values
      if (typeof val === 'string') {
        sanitized[key] = val.length > 500 ? val.substring(0, 500) : val;
      } else if (
        typeof val === 'number' ||
        typeof val === 'boolean' ||
        val === null
      ) {
        sanitized[key] = val;
      }
    }

    return { sanitized, isTooLarge: false };
  }

  /**
   * Sanitizes URL path stripping sensitive query params.
   */
  sanitizeUrlPath(path: string): string {
    const qIdx = path.indexOf('?');
    if (qIdx === -1) {
      return path;
    }
    const cleanPath = path.substring(0, qIdx);
    const queryString = path.substring(qIdx + 1);
    const params = new URLSearchParams(queryString);
    const cleanParams = new URLSearchParams();

    for (const [key, value] of params.entries()) {
      const lower = key.toLowerCase();
      if (
        !SENSITIVE_PROPERTY_KEYS.has(lower) &&
        !lower.includes('token') &&
        !lower.includes('secret') &&
        !lower.includes('key')
      ) {
        cleanParams.append(
          key,
          value.length > 100 ? value.substring(0, 100) : value,
        );
      }
    }

    const cleanQuery = cleanParams.toString();
    return cleanQuery ? `${cleanPath}?${cleanQuery}` : cleanPath;
  }

  /**
   * Validates browser diagnostic batch input (POST /diagnostics/browser-events).
   */
  validateBrowserDiagnosticBatch(raw: unknown): BrowserDiagnosticBatchInput {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
      throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
        message:
          'Request body must be a JSON object containing an events array.',
      });
    }

    const payload = raw as Record<string, unknown>;
    const allowedKeys = new Set(['events']);

    for (const key of Object.keys(payload)) {
      if (!allowedKeys.has(key)) {
        throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
          message: `Unknown or unexpected payload property '${key}'.`,
        });
      }
    }

    if (!Array.isArray(payload.events)) {
      throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
        message: 'events property must be an array.',
      });
    }

    if (
      payload.events.length < 1 ||
      payload.events.length > MAX_EVENT_BATCH_COUNT
    ) {
      throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
        message: `Diagnostic batch must contain between 1 and ${MAX_EVENT_BATCH_COUNT} events.`,
      });
    }

    const sanitizedEvents: Record<string, unknown>[] = [];
    for (const item of payload.events) {
      const { sanitized } = this.sanitizeEventProperties(item);
      sanitizedEvents.push(sanitized);
    }

    return {
      events: sanitizedEvents,
    };
  }
}
