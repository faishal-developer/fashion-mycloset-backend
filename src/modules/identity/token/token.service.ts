import { Injectable, Logger } from '@nestjs/common';
import { createHmac, randomUUID, timingSafeEqual } from 'node:crypto';
import { DomainException } from '../../platform/errors/domain-exception.js';
import type {
  AccessJwtClaims,
  AuthAudience,
  RefreshJwtClaims,
  TokenConfig,
  TokenPair,
  TokenType,
} from './token.types.js';

const DEFAULT_JWT_ISSUER = 'clothmart-backend';
const DEFAULT_ACCESS_TTL_SECONDS = 600; // 10 minutes
const DEFAULT_CUSTOMER_REFRESH_TTL_SECONDS = 604800; // 7 days
const DEFAULT_STAFF_REFRESH_TTL_SECONDS = 43200; // 12 hours
const DEFAULT_CLOCK_SKEW_SECONDS = 5;

function base64UrlEncode(input: string | Buffer): string {
  const buf = typeof input === 'string' ? Buffer.from(input, 'utf8') : input;
  return buf.toString('base64url');
}

function base64UrlDecode(input: string): string {
  return Buffer.from(input, 'base64url').toString('utf8');
}

@Injectable()
export class TokenService {
  private readonly logger = new Logger(TokenService.name);
  private readonly config: TokenConfig;

  constructor() {
    const rawSigningKey =
      process.env.JWT_SIGNING_KEY?.trim() ||
      process.env.JWT_SECRET?.trim();

    if (!rawSigningKey && process.env.NODE_ENV === 'production') {
      throw new Error(
        'Security configuration error: JWT_SIGNING_KEY or JWT_SECRET must be configured in production.',
      );
    }

    const signingKey =
      process.env.JWT_SIGNING_KEY?.trim() ||
      process.env.JWT_SECRET?.trim() ||
      rawSigningKey ||
      'dev-jwt-signing-secret-key-must-be-at-least-32-chars-long';

    const verificationKeysRaw = process.env.JWT_VERIFICATION_KEYS?.trim();
    const verificationKeys = verificationKeysRaw
      ? verificationKeysRaw.split(',').map((k) => k.trim()).filter(Boolean)
      : [];

    this.config = Object.freeze({
      issuer: process.env.JWT_ISSUER?.trim() || DEFAULT_JWT_ISSUER,
      signingKey,
      verificationKeys: Object.freeze(verificationKeys),
      accessTtlSeconds: DEFAULT_ACCESS_TTL_SECONDS,
      customerRefreshTtlSeconds: DEFAULT_CUSTOMER_REFRESH_TTL_SECONDS,
      staffRefreshTtlSeconds: DEFAULT_STAFF_REFRESH_TTL_SECONDS,
      clockSkewSeconds: DEFAULT_CLOCK_SKEW_SECONDS,
    });
  }

  /**
   * Encodes and cryptographically signs a JWT with the fixed HS256 algorithm.
   */
  signJwt(payload: Record<string, unknown>, signingKey = this.config.signingKey): string {
    const header = { alg: 'HS256', typ: 'JWT' };
    const headerB64 = base64UrlEncode(JSON.stringify(header));
    const payloadB64 = base64UrlEncode(JSON.stringify(payload));
    const signatureInput = `${headerB64}.${payloadB64}`;

    const signature = createHmac('sha256', signingKey)
      .update(signatureInput)
      .digest('base64url');

    return `${signatureInput}.${signature}`;
  }

  /**
   * Issues both access and refresh JWTs for a given session.
   */
  issueTokenPair(params: {
    userId: string;
    sessionId?: string;
    audience: AuthAudience;
    authRevision: number;
    staffId?: string;
    permissionRevision?: number;
    absoluteExpiresAt?: Date;
  }): TokenPair {
    const now = Math.floor(Date.now() / 1000);
    const sessionId = params.sessionId ?? randomUUID();
    const accessJti = randomUUID();
    const refreshJti = randomUUID();

    let refreshExpiresAtEpoch: number;
    let absoluteExpiresAt: Date;

    if (params.absoluteExpiresAt) {
      absoluteExpiresAt = params.absoluteExpiresAt;
      refreshExpiresAtEpoch = Math.floor(params.absoluteExpiresAt.getTime() / 1000);
    } else {
      const refreshTtlSeconds =
        params.audience === 'customer'
          ? this.config.customerRefreshTtlSeconds
          : this.config.staffRefreshTtlSeconds;
      refreshExpiresAtEpoch = now + refreshTtlSeconds;
      absoluteExpiresAt = new Date(refreshExpiresAtEpoch * 1000);
    }

    // Access expires at either 10 minutes from now or capped at the session's absolute expiry
    const accessExpiresAtEpoch = Math.min(
      now + this.config.accessTtlSeconds,
      refreshExpiresAtEpoch,
    );

    const accessClaims: AccessJwtClaims = {
      iss: this.config.issuer,
      aud: params.audience,
      type: 'access',
      sub: params.userId,
      sid: sessionId,
      jti: accessJti,
      iat: now,
      exp: accessExpiresAtEpoch,
      rev: params.authRevision,
      ...(params.audience === 'staff' && params.staffId
        ? {
          staff_id: params.staffId,
          perm_rev: params.permissionRevision ?? 1,
        }
        : {}),
    };

    const refreshClaims: RefreshJwtClaims = {
      iss: this.config.issuer,
      aud: params.audience,
      type: 'refresh',
      sub: params.userId,
      sid: sessionId,
      jti: refreshJti,
      iat: now,
      exp: refreshExpiresAtEpoch,
      rev: params.authRevision,
    };

    const accessToken = this.signJwt(accessClaims as unknown as Record<string, unknown>);
    const refreshToken = this.signJwt(refreshClaims as unknown as Record<string, unknown>);

    return {
      accessToken,
      refreshToken,
      accessExpiresAt: new Date(accessExpiresAtEpoch * 1000),
      absoluteExpiresAt,
      sessionId,
      jti: accessJti,
    };
  }

  /**
   * Verifies and validates an incoming JWT strictly per API § 3.1 & Technical § 8.1.
   *
   * Enforces:
   * 1. Fixed HS256 algorithm allowlist (rejects "none", "RS256", and unsupported algorithms)
   * 2. Constant-time signature verification against current and rotated verification keys
   * 3. Exact issuer, audience, and token type validation
   * 4. Expiration check with small clock-skew leeway
   * 5. Mandatory presence of sub, sid, jti, and rev claims
   */
  verifyToken<T extends AccessJwtClaims | RefreshJwtClaims>(
    token: string,
    expectedAudience?: AuthAudience,
    expectedType?: TokenType,
  ): T {
    if (!token || typeof token !== 'string') {
      throw new DomainException('AUTH_REQUIRED', {
        message: 'Authentication token is required',
      });
    }

    const parts = token.split('.');
    if (parts.length !== 3) {
      throw new DomainException('AUTH_REQUIRED', {
        message: 'Malformed JWT structure',
      });
    }

    const [headerB64, payloadB64, signatureB64] = parts;

    // 1. Parse and validate header
    let header: { alg?: string; typ?: string };
    try {
      header = JSON.parse(base64UrlDecode(headerB64));
    } catch {
      throw new DomainException('AUTH_REQUIRED', {
        message: 'Invalid JWT header format',
      });
    }

    // Strict algorithm allowlist: ONLY HS256 permitted
    if (header.alg !== 'HS256') {
      throw new DomainException('AUTH_REQUIRED', {
        message: `Unsupported JWT algorithm: ${String(header.alg)} (only HS256 is accepted)`,
      });
    }

    if (header.typ !== 'JWT') {
      throw new DomainException('AUTH_REQUIRED', {
        message: 'Invalid JWT type header',
      });
    }

    // 2. Validate cryptographic signature
    const signatureInput = `${headerB64}.${payloadB64}`;
    const providedSigBuffer = Buffer.from(signatureB64, 'base64url');

    const candidateKeys = [this.config.signingKey, ...this.config.verificationKeys];
    let signatureValid = false;

    for (const key of candidateKeys) {
      const expectedSig = createHmac('sha256', key)
        .update(signatureInput)
        .digest('base64url');
      const expectedSigBuffer = Buffer.from(expectedSig, 'base64url');

      if (
        providedSigBuffer.length === expectedSigBuffer.length &&
        timingSafeEqual(providedSigBuffer, expectedSigBuffer)
      ) {
        signatureValid = true;
        break;
      }
    }

    if (!signatureValid) {
      throw new DomainException('AUTH_REQUIRED', {
        message: 'Invalid JWT signature',
      });
    }

    // 3. Parse and validate payload claims
    let payload: Record<string, unknown>;
    try {
      payload = JSON.parse(base64UrlDecode(payloadB64));
    } catch {
      throw new DomainException('AUTH_REQUIRED', {
        message: 'Invalid JWT payload format',
      });
    }

    // Issuer validation
    if (payload.iss !== this.config.issuer) {
      throw new DomainException('AUTH_REQUIRED', {
        message: 'Invalid JWT issuer',
      });
    }

    // Audience validation
    if (expectedAudience && payload.aud !== expectedAudience) {
      throw new DomainException('AUTH_REQUIRED', {
        message: `Invalid token audience: expected ${expectedAudience}, got ${String(payload.aud)}`,
      });
    }

    // Type validation
    if (expectedType && payload.type !== expectedType) {
      throw new DomainException('AUTH_REQUIRED', {
        message: `Invalid token type: expected ${expectedType}, got ${String(payload.type)}`,
      });
    }

    const now = Math.floor(Date.now() / 1000);

    // Expiration check
    if (typeof payload.exp !== 'number' || payload.exp < now - this.config.clockSkewSeconds) {
      throw new DomainException('TOKEN_EXPIRED', {
        message: 'Authentication token has expired',
      });
    }

    // Premature token check (future iat)
    if (typeof payload.iat !== 'number' || payload.iat > now + this.config.clockSkewSeconds) {
      throw new DomainException('AUTH_REQUIRED', {
        message: 'Token issued in the future',
      });
    }

    // Subject, Session ID, JTI, Revision checks
    if (!payload.sub || typeof payload.sub !== 'string') {
      throw new DomainException('AUTH_REQUIRED', {
        message: 'Missing or invalid sub claim',
      });
    }
    if (!payload.sid || typeof payload.sid !== 'string') {
      throw new DomainException('AUTH_REQUIRED', {
        message: 'Missing or invalid sid claim',
      });
    }
    if (!payload.jti || typeof payload.jti !== 'string') {
      throw new DomainException('AUTH_REQUIRED', {
        message: 'Missing or invalid jti claim',
      });
    }
    if (typeof payload.rev !== 'number' || payload.rev < 1) {
      throw new DomainException('AUTH_REQUIRED', {
        message: 'Missing or invalid rev claim',
      });
    }

    return payload as unknown as T;
  }
}
