import {
  type CanActivate,
  type ExecutionContext,
  Injectable,
  SetMetadata,
} from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import type { FastifyRequest } from 'fastify';
import { createHash } from 'node:crypto';
import { PrivacyConsentService } from './privacy-consent.service.js';
import type { AllConsentPurpose } from './privacy.constants.js';
import { PRIVACY_COOKIE_NAMES } from './privacy.constants.js';
import type { ConsentSubject } from './privacy.dto.js';
import {
  parseCookies,
  getAuthTokenFromCookies,
} from '../platform/http/cookie.util.js';
import { loadSecurityConfig } from '../platform/http/security.config.js';
import { TokenService } from '../identity/token/token.service.js';
import { AuthSessionService } from '../identity/session/auth-session.service.js';
import type { AccessJwtClaims } from '../identity/token/token.types.js';

export const REQUIRE_CONSENT_KEY = 'require_consent';

export interface ConsentRequirement {
  purpose: AllConsentPurpose;
  policyVersion?: string;
}

/**
 * Decorator to declare that an endpoint or method requires affirmative consent
 * for the specified purpose.
 */
export const RequireConsent = (
  purpose: AllConsentPurpose,
  policyVersion?: string,
) => SetMetadata(REQUIRE_CONSENT_KEY, { purpose, policyVersion });

@Injectable()
export class PrivacyGuard implements CanActivate {
  constructor(
    private readonly reflector: Reflector,
    private readonly consentService: PrivacyConsentService,
    private readonly tokenService: TokenService,
    private readonly authSessionService: AuthSessionService,
  ) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    const requirement = this.reflector.getAllAndOverride<
      ConsentRequirement | undefined
    >(REQUIRE_CONSENT_KEY, [context.getHandler(), context.getClass()]);

    if (!requirement) {
      return true;
    }

    const request = context.switchToHttp().getRequest<FastifyRequest>();
    const subject = await this.resolveSubject(request);

    await this.consentService.assertConsent(
      subject,
      requirement.purpose,
      requirement.policyVersion,
    );

    return true;
  }

  private async resolveSubject(req: FastifyRequest): Promise<ConsentSubject> {
    // 1. Check for authenticated customer credentials
    const cookieHeader = req.headers.cookie;
    const cookies = parseCookies(cookieHeader);
    const customerToken =
      getAuthTokenFromCookies(cookies, 'customer', 'access') ??
      this.extractBearerToken(req);

    if (customerToken) {
      try {
        const claims = this.tokenService.verifyToken<AccessJwtClaims>(
          customerToken,
          'customer',
          'access',
        );
        const authContext =
          await this.authSessionService.validateAccessSession(claims);

        return {
          type: 'customer',
          userId: authContext.user.id,
        };
      } catch {
        // Fall back to guest context
      }
    }

    // 2. Anonymous guest context from privacy cookie
    const securityConfig = loadSecurityConfig();
    const cookieName = securityConfig.cookieSecure
      ? PRIVACY_COOKIE_NAMES.secure
      : PRIVACY_COOKIE_NAMES.insecure;

    const rawCookie =
      cookies[cookieName] ??
      cookies[PRIVACY_COOKIE_NAMES.insecure] ??
      cookies[PRIVACY_COOKIE_NAMES.secure];

    if (
      rawCookie &&
      typeof rawCookie === 'string' &&
      rawCookie.trim().length >= 16
    ) {
      const hash = createHash('sha256').update(rawCookie.trim()).digest('hex');

      return {
        type: 'guest',
        anonymousSubjectHash: hash,
        rawCookieToken: rawCookie.trim(),
        isNewCookie: false,
      };
    }

    // Unidentified guest
    return {
      type: 'guest',
      anonymousSubjectHash:
        '0000000000000000000000000000000000000000000000000000000000000000',
      isNewCookie: false,
    };
  }

  private extractBearerToken(req: FastifyRequest): string | undefined {
    const raw = req.headers.authorization;
    if (typeof raw === 'string' && raw.startsWith('Bearer ')) {
      return raw.slice(7).trim();
    }
    return undefined;
  }
}
