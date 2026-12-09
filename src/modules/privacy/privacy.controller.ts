import {
  Controller,
  Get,
  Post,
  Req,
  Res,
  Body,
  HttpCode,
  HttpStatus,
} from '@nestjs/common';
import { createHash, randomBytes } from 'node:crypto';
import type { FastifyRequest, FastifyReply } from 'fastify';
import { PrivacyConsentService } from './privacy-consent.service.js';
import {
  validateConsentChangeInput,
  type ConsentSubject,
  type ConsentStateView,
} from './privacy.dto.js';
import {
  PRIVACY_COOKIE_NAMES,
  PRIVACY_COOKIE_PATH,
  PRIVACY_COOKIE_MAX_AGE_SECONDS,
} from './privacy.constants.js';
import { TokenService } from '../identity/token/token.service.js';
import { AuthSessionService } from '../identity/session/auth-session.service.js';
import type { AccessJwtClaims } from '../identity/token/token.types.js';
import {
  parseCookies,
  getAuthTokenFromCookies,
  serializeCookie,
  appendSetCookieHeader,
} from '../platform/http/cookie.util.js';
import { loadSecurityConfig } from '../platform/http/security.config.js';

@Controller('privacy')
export class PrivacyController {
  constructor(
    private readonly consentService: PrivacyConsentService,
    private readonly tokenService: TokenService,
    private readonly authSessionService: AuthSessionService,
  ) {}

  /**
   * GET /api/v1/privacy/consents
   * Access: G (Guest) or C (Customer)
   * Returns current own decisions for the authenticated customer or browser context.
   */
  @Get('consents')
  async getConsents(@Req() req: FastifyRequest): Promise<ConsentStateView> {
    const { subject } = await this.resolveSubject(req, false);
    return await this.consentService.getConsentState(subject);
  }

  /**
   * POST /api/v1/privacy/consents
   * Access: G (Guest) or C (Customer)
   * Mutates consent choices. Emits privacy cookie if new anonymous guest.
   * Returns 200 OK for inline completion or 202 Accepted for bounded outbox redaction work.
   */
  @Post('consents')
  async changeConsents(
    @Req() req: FastifyRequest,
    @Res({ passthrough: true }) reply: FastifyReply,
    @Body() body: unknown,
  ): Promise<ConsentStateView> {
    const validatedInput = validateConsentChangeInput(body);
    const { subject, newCookieToken } = await this.resolveSubject(req, true);

    const clientIp = req.ip;
    const userAgent = req.headers['user-agent'];

    const result = await this.consentService.changeConsent(
      subject,
      validatedInput,
      'web',
      { ip: clientIp, userAgent },
    );

    // Dynamic HTTP status: 202 if redaction work enqueued, 200 if completed inline
    if (result.redaction?.status === 'processing') {
      reply.status(HttpStatus.ACCEPTED);
    } else {
      reply.status(HttpStatus.OK);
    }

    // If a new anonymous privacy cookie was generated, set it on the response
    if (newCookieToken) {
      const securityConfig = loadSecurityConfig();
      const cookieName = securityConfig.cookieSecure
        ? PRIVACY_COOKIE_NAMES.secure
        : PRIVACY_COOKIE_NAMES.insecure;

      const cookieStr = serializeCookie(cookieName, newCookieToken, {
        path: PRIVACY_COOKIE_PATH,
        maxAge: PRIVACY_COOKIE_MAX_AGE_SECONDS,
        httpOnly: true,
        secure: securityConfig.cookieSecure,
        sameSite: 'Lax',
      });

      appendSetCookieHeader(reply, cookieStr);
    }

    return result;
  }

  private async resolveSubject(
    req: FastifyRequest,
    isMutating: boolean,
  ): Promise<{ subject: ConsentSubject; newCookieToken?: string }> {
    return this.consentService.resolveSubject(req, isMutating);
  }
}
