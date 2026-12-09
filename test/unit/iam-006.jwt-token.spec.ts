import { describe, it, expect, beforeEach } from 'vitest';
import { randomUUID } from 'node:crypto';
import { TokenService } from '../../src/modules/identity/token/token.service.js';
import { DomainException } from '../../src/modules/platform/errors/domain-exception.js';
import type {
  AccessJwtClaims,
  RefreshJwtClaims,
} from '../../src/modules/identity/token/token.types.js';

describe('IAM-006: TokenService (HS256 JWT Engine)', () => {
  let tokenService: TokenService;

  beforeEach(() => {
    process.env.JWT_SIGNING_KEY = 'primary-secret-key-at-least-32-chars-long';
    process.env.JWT_VERIFICATION_KEYS = 'old-rotated-key-1,old-rotated-key-2';
    process.env.JWT_ISSUER = 'clothmart-backend';
    tokenService = new TokenService();
  });

  describe('issueTokenPair', () => {
    it('issues valid access and refresh JWT pair for customer with correct claims', () => {
      const userId = randomUUID();
      const pair = tokenService.issueTokenPair({
        userId,
        audience: 'customer',
        authRevision: 1,
      });

      expect(pair.accessToken).toBeDefined();
      expect(pair.refreshToken).toBeDefined();
      expect(pair.sessionId).toBeDefined();
      expect(pair.accessExpiresAt.getTime()).toBeGreaterThan(Date.now());
      expect(pair.absoluteExpiresAt.getTime()).toBeGreaterThan(
        pair.accessExpiresAt.getTime(),
      );

      // Verify access claims
      const accessClaims = tokenService.verifyToken<AccessJwtClaims>(
        pair.accessToken,
        'customer',
        'access',
      );
      expect(accessClaims.sub).toBe(userId);
      expect(accessClaims.aud).toBe('customer');
      expect(accessClaims.type).toBe('access');
      expect(accessClaims.sid).toBe(pair.sessionId);
      expect(accessClaims.rev).toBe(1);

      // Verify refresh claims
      const refreshClaims = tokenService.verifyToken<RefreshJwtClaims>(
        pair.refreshToken,
        'customer',
        'refresh',
      );
      expect(refreshClaims.sub).toBe(userId);
      expect(refreshClaims.aud).toBe('customer');
      expect(refreshClaims.type).toBe('refresh');
      expect(refreshClaims.sid).toBe(pair.sessionId);
    });

    it('issues staff tokens with staff_id and perm_rev', () => {
      const userId = randomUUID();
      const staffId = randomUUID();
      const pair = tokenService.issueTokenPair({
        userId,
        audience: 'staff',
        authRevision: 2,
        staffId,
        permissionRevision: 3,
      });

      const accessClaims = tokenService.verifyToken<AccessJwtClaims>(
        pair.accessToken,
        'staff',
        'access',
      );
      expect(accessClaims.sub).toBe(userId);
      expect(accessClaims.aud).toBe('staff');
      expect(accessClaims.staff_id).toBe(staffId);
      expect(accessClaims.perm_rev).toBe(3);
      expect(accessClaims.rev).toBe(2);
    });
  });

  describe('verifyToken security checks', () => {
    it('rejects tampered token signature', () => {
      const pair = tokenService.issueTokenPair({
        userId: randomUUID(),
        audience: 'customer',
        authRevision: 1,
      });

      const parts = pair.accessToken.split('.');
      // Tamper signature
      const tampered = `${parts[0]}.${parts[1]}.${parts[2].slice(0, -4)}xxxx`;

      expect(() => tokenService.verifyToken(tampered)).toThrowError(
        DomainException,
      );
      try {
        tokenService.verifyToken(tampered);
      } catch (err: any) {
        expect(err.code).toBe('AUTH_REQUIRED');
      }
    });

    it('rejects tampered payload', () => {
      const pair = tokenService.issueTokenPair({
        userId: randomUUID(),
        audience: 'customer',
        authRevision: 1,
      });

      const parts = pair.accessToken.split('.');
      const payload = JSON.parse(
        Buffer.from(parts[1], 'base64url').toString('utf8'),
      );
      payload.sub = randomUUID(); // change user id
      const tamperedPayloadB64 = Buffer.from(JSON.stringify(payload)).toString(
        'base64url',
      );
      const tampered = `${parts[0]}.${tamperedPayloadB64}.${parts[2]}`;

      expect(() => tokenService.verifyToken(tampered)).toThrowError(
        DomainException,
      );
    });

    it('rejects unsupported alg "none" (algorithm confusion defense)', () => {
      const headerB64 = Buffer.from(
        JSON.stringify({ alg: 'none', typ: 'JWT' }),
      ).toString('base64url');
      const payloadB64 = Buffer.from(
        JSON.stringify({
          iss: 'clothmart-backend',
          aud: 'customer',
          type: 'access',
          sub: randomUUID(),
          sid: randomUUID(),
          jti: randomUUID(),
          iat: Math.floor(Date.now() / 1000),
          exp: Math.floor(Date.now() / 1000) + 600,
          rev: 1,
        }),
      ).toString('base64url');
      const noneToken = `${headerB64}.${payloadB64}.`;

      expect(() => tokenService.verifyToken(noneToken)).toThrowError(
        DomainException,
      );
      try {
        tokenService.verifyToken(noneToken);
      } catch (err: any) {
        expect(err.code).toBe('AUTH_REQUIRED');
        expect(err.message).toContain('only HS256 is accepted');
      }
    });

    it('rejects unsupported alg "RS256"', () => {
      const headerB64 = Buffer.from(
        JSON.stringify({ alg: 'RS256', typ: 'JWT' }),
      ).toString('base64url');
      const payloadB64 = Buffer.from(
        JSON.stringify({
          iss: 'clothmart-backend',
          aud: 'customer',
          type: 'access',
          sub: randomUUID(),
          sid: randomUUID(),
          jti: randomUUID(),
          iat: Math.floor(Date.now() / 1000),
          exp: Math.floor(Date.now() / 1000) + 600,
          rev: 1,
        }),
      ).toString('base64url');
      const rsToken = `${headerB64}.${payloadB64}.fake-sig`;

      expect(() => tokenService.verifyToken(rsToken)).toThrowError(
        DomainException,
      );
    });

    it('rejects expired tokens with TOKEN_EXPIRED code', () => {
      const now = Math.floor(Date.now() / 1000);
      const expiredPayload = {
        iss: 'clothmart-backend',
        aud: 'customer',
        type: 'access',
        sub: randomUUID(),
        sid: randomUUID(),
        jti: randomUUID(),
        iat: now - 1000,
        exp: now - 100, // expired 100 seconds ago
        rev: 1,
      };
      const expiredToken = tokenService.signJwt(expiredPayload);

      expect(() => tokenService.verifyToken(expiredToken)).toThrowError(
        DomainException,
      );
      try {
        tokenService.verifyToken(expiredToken);
      } catch (err: any) {
        expect(err.code).toBe('TOKEN_EXPIRED');
      }
    });

    it('rejects future-issued tokens (iat in future)', () => {
      const now = Math.floor(Date.now() / 1000);
      const futurePayload = {
        iss: 'clothmart-backend',
        aud: 'customer',
        type: 'access',
        sub: randomUUID(),
        sid: randomUUID(),
        jti: randomUUID(),
        iat: now + 3600, // 1 hour in future
        exp: now + 4200,
        rev: 1,
      };
      const futureToken = tokenService.signJwt(futurePayload);

      expect(() => tokenService.verifyToken(futureToken)).toThrowError(
        DomainException,
      );
      try {
        tokenService.verifyToken(futureToken);
      } catch (err: any) {
        expect(err.code).toBe('AUTH_REQUIRED');
      }
    });

    it('rejects token when presented to unexpected audience', () => {
      const pair = tokenService.issueTokenPair({
        userId: randomUUID(),
        audience: 'customer',
        authRevision: 1,
      });

      expect(() =>
        tokenService.verifyToken(pair.accessToken, 'staff', 'access'),
      ).toThrowError(DomainException);
    });

    it('rejects token when presented as unexpected type', () => {
      const pair = tokenService.issueTokenPair({
        userId: randomUUID(),
        audience: 'customer',
        authRevision: 1,
      });

      expect(() =>
        tokenService.verifyToken(pair.refreshToken, 'customer', 'access'),
      ).toThrowError(DomainException);
    });

    it('accepts tokens signed with previous rotated key in JWT_VERIFICATION_KEYS', () => {
      const payload = {
        iss: 'clothmart-backend',
        aud: 'customer',
        type: 'access',
        sub: randomUUID(),
        sid: randomUUID(),
        jti: randomUUID(),
        iat: Math.floor(Date.now() / 1000),
        exp: Math.floor(Date.now() / 1000) + 600,
        rev: 1,
      };
      // Sign with old rotated key
      const tokenWithOldKey = tokenService.signJwt(
        payload,
        'old-rotated-key-1',
      );

      const verified = tokenService.verifyToken<AccessJwtClaims>(
        tokenWithOldKey,
        'customer',
        'access',
      );
      expect(verified.sub).toBe(payload.sub);
    });
  });
});
