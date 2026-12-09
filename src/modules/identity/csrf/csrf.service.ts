import { Injectable, Logger } from '@nestjs/common';
import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { DomainException } from '../../platform/errors/domain-exception.js';
import { loadSecurityConfig } from '../../platform/http/security.config.js';

export interface CsrfPayload {
  readonly aud: 'customer' | 'staff';
  readonly sid: string;
  readonly iat: number;
  readonly exp: number;
}

export interface CsrfContext {
  readonly csrfToken: string;
  readonly expiresAt: string;
  readonly audience: 'customer' | 'staff';
}

@Injectable()
export class CsrfService {
  private readonly logger = new Logger(CsrfService.name);
  private readonly secret: string;

  constructor() {
    const config = loadSecurityConfig();
    this.secret = config.csrfSecret;
  }

  /**
   * Generates a stateless signed CSRF token valid for up to 2 hours (7200 seconds).
   * Conforms strictly to API SPECIFICATION.md § 3.1 & § 3.3 (CsrfContext).
   */
  generateToken(
    audience: 'customer' | 'staff',
    ttlSeconds = 7200,
  ): CsrfContext {
    // Hard ceiling: max lifetime 2 hours
    const actualTtl = Math.min(Math.max(1, ttlSeconds), 7200);
    const nowSec = Math.floor(Date.now() / 1000);
    const expSec = nowSec + actualTtl;
    const sid = randomBytes(16).toString('base64url');

    const payload: CsrfPayload = {
      aud: audience,
      sid,
      iat: nowSec,
      exp: expSec,
    };

    const payloadStr = JSON.stringify(payload);
    const payloadEncoded = Buffer.from(payloadStr, 'utf-8').toString(
      'base64url',
    );
    const signature = createHmac('sha256', this.secret)
      .update(payloadEncoded)
      .digest('hex');

    const csrfToken = `${payloadEncoded}.${signature}`;
    const expiresAt = new Date(expSec * 1000).toISOString();

    return {
      csrfToken,
      expiresAt,
      audience,
    };
  }

  /**
   * Validates a signed CSRF token.
   *
   * Verifies HMAC signature, checks max 2-hour expiration, and verifies audience match.
   * Throws 403 CSRF_INVALID on any validation failure.
   */
  verifyToken(
    token: string,
    expectedAudience?: 'customer' | 'staff',
  ): CsrfPayload {
    if (!token || typeof token !== 'string') {
      throw new DomainException('CSRF_INVALID', {
        message: 'CSRF token is missing',
      });
    }

    const dotIndex = token.indexOf('.');
    if (dotIndex === -1) {
      throw new DomainException('CSRF_INVALID', {
        message: 'Malformed CSRF token structure',
      });
    }

    const payloadEncoded = token.slice(0, dotIndex);
    const signatureProvided = token.slice(dotIndex + 1);

    if (!payloadEncoded || !signatureProvided) {
      throw new DomainException('CSRF_INVALID', {
        message: 'Malformed CSRF token format',
      });
    }

    // Compute expected signature
    const signatureExpected = createHmac('sha256', this.secret)
      .update(payloadEncoded)
      .digest('hex');

    const bufProvided = Buffer.from(signatureProvided, 'hex');
    const bufExpected = Buffer.from(signatureExpected, 'hex');

    if (
      bufProvided.length !== bufExpected.length ||
      !timingSafeEqual(bufProvided, bufExpected)
    ) {
      this.logger.warn('CSRF token validation failed: signature mismatch');
      throw new DomainException('CSRF_INVALID', {
        message: 'Invalid CSRF token signature',
      });
    }

    let payload: CsrfPayload;
    try {
      const decodedStr = Buffer.from(payloadEncoded, 'base64url').toString(
        'utf-8',
      );
      payload = JSON.parse(decodedStr);
    } catch {
      throw new DomainException('CSRF_INVALID', {
        message: 'Invalid CSRF token payload',
      });
    }

    // Verify expiry
    const nowSec = Math.floor(Date.now() / 1000);
    if (!payload.exp || nowSec > payload.exp) {
      this.logger.warn('CSRF token validation failed: token has expired');
      throw new DomainException('CSRF_INVALID', {
        message: 'CSRF token has expired',
      });
    }

    // Verify audience
    if (expectedAudience && payload.aud !== expectedAudience) {
      this.logger.warn(
        `CSRF token validation failed: audience mismatch (expected ${expectedAudience}, got ${payload.aud})`,
      );
      throw new DomainException('CSRF_INVALID', {
        message: 'CSRF token audience mismatch',
      });
    }

    return payload;
  }
}
