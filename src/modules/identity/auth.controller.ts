import {
  Controller,
  Post,
  Get,
  Delete,
  Body,
  Param,
  Query,
  Req,
  Res,
  HttpCode,
  HttpStatus,
  UseGuards,
} from '@nestjs/common';
import type { FastifyRequest, FastifyReply } from 'fastify';
import {
  PasswordLoginService,
  type AuthContextResponse,
} from './login/password-login.service.js';
import { validateLoginInput } from './login/login.dto.js';
import { AuthSessionService } from './session/auth-session.service.js';
import { CustomerRegistrationService } from './registration/customer-registration.service.js';
import {
  validateRegistrationInput,
  validateRegistrationVerifyInput,
} from './registration/registration.dto.js';
import type { RegistrationChallengeResponse } from './registration/registration.types.js';
import {
  validatePasswordChangeInput,
  validateSessionQuery,
  type AuthSessionItem,
} from './session/session.dto.js';
import { PasswordResetService } from './password-reset/password-reset.service.js';
import {
  validatePasswordResetRequestInput,
  validateResetPasswordInput,
  type PasswordResetChallengeResponse,
} from './password-reset/password-reset.dto.js';
import type { Page } from '../platform/pagination/cursor.types.js';
import {
  parseCookies,
  getAuthTokenFromCookies,
} from '../platform/http/cookie.util.js';
import {
  CustomerAuthGuard,
  type AuthenticatedCustomerRequest,
} from './guards/customer-auth.guard.js';
import {
  StaffAuthGuard,
  type AuthenticatedStaffRequest,
} from './guards/staff-auth.guard.js';

@Controller('auth')
export class AuthController {
  constructor(
    private readonly passwordLoginService: PasswordLoginService,
    private readonly authSessionService: AuthSessionService,
    private readonly customerRegistrationService: CustomerRegistrationService,
    private readonly passwordResetService: PasswordResetService,
  ) {}

  /**
   * POST /api/v1/auth/customer/registrations
   * Initiates customer registration challenge, creating pending user & OTP outbox delivery.
   * Conforms to API SPECIFICATION.md § 3.3.
   */
  @Post('customer/registrations')
  @HttpCode(HttpStatus.ACCEPTED)
  async customerRegister(
    @Body() body: unknown,
    @Req() req: FastifyRequest,
  ): Promise<RegistrationChallengeResponse> {
    const input = validateRegistrationInput(body);
    const clientIp = req.ip || '127.0.0.1';
    return this.customerRegistrationService.startRegistration(input, clientIp);
  }

  /**
   * POST /api/v1/auth/customer/registrations/:challengeId/resend
   * Resends registration code with 60-second cooldown and prior generation invalidation.
   * Conforms to API SPECIFICATION.md § 3.3.
   */
  @Post('customer/registrations/:challengeId/resend')
  @HttpCode(HttpStatus.ACCEPTED)
  async customerRegisterResend(
    @Param('challengeId') challengeId: string,
    @Req() req: FastifyRequest,
  ): Promise<RegistrationChallengeResponse> {
    const clientIp = req.ip || '127.0.0.1';
    return this.customerRegistrationService.resendRegistrationCode(
      challengeId,
      clientIp,
    );
  }

  /**
   * POST /api/v1/auth/customer/registrations/:challengeId/verify
   * Atomically verifies candidate OTP, activates user, records terms acceptance,
   * creates initial session, and issues HttpOnly JWT cookies post-commit.
   * Conforms to API SPECIFICATION.md § 3.3.
   */
  @Post('customer/registrations/:challengeId/verify')
  @HttpCode(HttpStatus.CREATED)
  async customerRegisterVerify(
    @Param('challengeId') challengeId: string,
    @Body() body: unknown,
    @Req() req: FastifyRequest,
    @Res({ passthrough: true }) reply: FastifyReply,
  ): Promise<AuthContextResponse> {
    const input = validateRegistrationVerifyInput(body);
    const clientIp = req.ip || '127.0.0.1';

    const { tokens, authContext } =
      await this.customerRegistrationService.verifyAndActivate(
        challengeId,
        input,
        clientIp,
      );

    // Issue HttpOnly scoped browser cookies only post-commit
    this.authSessionService.issueCookies(reply, 'customer', tokens);

    return authContext;
  }

  /**
   * POST /api/v1/auth/customer/login
   * Public password login for registered customers.
   * Transmits tokens via HttpOnly cookies and returns AuthContext without raw JWTs.
   */
  @Post('customer/login')
  @HttpCode(HttpStatus.OK)
  async customerLogin(
    @Body() body: unknown,
    @Req() req: FastifyRequest,
    @Res({ passthrough: true }) reply: FastifyReply,
  ): Promise<AuthContextResponse> {
    const input = validateLoginInput(body);
    const clientIp = req.ip || '127.0.0.1';

    const { tokens, authContext } = await this.passwordLoginService.login(
      'customer',
      input,
      clientIp,
    );

    // Issue HttpOnly scoped browser cookies post-commit
    this.authSessionService.issueCookies(reply, 'customer', tokens);

    return authContext;
  }

  /**
   * POST /api/v1/auth/staff/login
   * Public password login for authorized staff personnel.
   * Transmits tokens via HttpOnly cookies and returns AuthContext with role and permissions.
   */
  @Post('staff/login')
  @HttpCode(HttpStatus.OK)
  async staffLogin(
    @Body() body: unknown,
    @Req() req: FastifyRequest,
    @Res({ passthrough: true }) reply: FastifyReply,
  ): Promise<AuthContextResponse> {
    const input = validateLoginInput(body);
    const clientIp = req.ip || '127.0.0.1';

    const { tokens, authContext } = await this.passwordLoginService.login(
      'staff',
      input,
      clientIp,
    );

    // Issue HttpOnly scoped browser cookies post-commit
    this.authSessionService.issueCookies(reply, 'staff', tokens);

    return authContext;
  }

  /**
   * POST /api/v1/auth/customer/refresh
   * Rotates customer refresh token under row-level lock, issuing a fresh access/refresh pair.
   * Conforms to API SPECIFICATION.md § 3.3.
   */
  @Post('customer/refresh')
  @HttpCode(HttpStatus.OK)
  async customerRefresh(
    @Req() req: FastifyRequest,
    @Res({ passthrough: true }) reply: FastifyReply,
  ): Promise<AuthContextResponse> {
    const cookies = parseCookies(req.headers.cookie);
    const refreshToken = getAuthTokenFromCookies(
      cookies,
      'customer',
      'refresh',
    );
    const clientIp = req.ip || '127.0.0.1';

    const { tokens, authContext } =
      await this.authSessionService.rotateSessionTokens(
        'customer',
        refreshToken,
        clientIp,
      );

    this.authSessionService.issueCookies(reply, 'customer', tokens);
    return authContext;
  }

  /**
   * POST /api/v1/auth/staff/refresh
   * Rotates staff refresh token under row-level lock, issuing a fresh access/refresh pair.
   * Conforms to API SPECIFICATION.md § 3.3.
   */
  @Post('staff/refresh')
  @HttpCode(HttpStatus.OK)
  async staffRefresh(
    @Req() req: FastifyRequest,
    @Res({ passthrough: true }) reply: FastifyReply,
  ): Promise<AuthContextResponse> {
    const cookies = parseCookies(req.headers.cookie);
    const refreshToken = getAuthTokenFromCookies(cookies, 'staff', 'refresh');
    const clientIp = req.ip || '127.0.0.1';

    const { tokens, authContext } =
      await this.authSessionService.rotateSessionTokens(
        'staff',
        refreshToken,
        clientIp,
      );

    this.authSessionService.issueCookies(reply, 'staff', tokens);
    return authContext;
  }

  /**
   * POST /api/v1/auth/customer/logout
   * Revokes current customer session and clears customer cookies.
   * Conforms to API SPECIFICATION.md § 3.3.
   */
  @Post('customer/logout')
  @HttpCode(HttpStatus.NO_CONTENT)
  async customerLogout(
    @Req() req: FastifyRequest,
    @Res({ passthrough: true }) reply: FastifyReply,
  ): Promise<void> {
    const cookies = parseCookies(req.headers.cookie);
    const accessToken = getAuthTokenFromCookies(cookies, 'customer', 'access');
    const refreshToken = getAuthTokenFromCookies(
      cookies,
      'customer',
      'refresh',
    );

    await this.authSessionService.logout('customer', accessToken, refreshToken);
    this.authSessionService.clearCookies(reply, 'customer');
  }

  /**
   * POST /api/v1/auth/staff/logout
   * Revokes current staff session and clears staff cookies.
   * Conforms to API SPECIFICATION.md § 3.3.
   */
  @Post('staff/logout')
  @HttpCode(HttpStatus.NO_CONTENT)
  async staffLogout(
    @Req() req: FastifyRequest,
    @Res({ passthrough: true }) reply: FastifyReply,
  ): Promise<void> {
    const cookies = parseCookies(req.headers.cookie);
    const accessToken = getAuthTokenFromCookies(cookies, 'staff', 'access');
    const refreshToken = getAuthTokenFromCookies(cookies, 'staff', 'refresh');

    await this.authSessionService.logout('staff', accessToken, refreshToken);
    this.authSessionService.clearCookies(reply, 'staff');
  }

  /**
   * GET /api/v1/auth/customer/me
   * Returns current authenticated customer context.
   */
  @Get('customer/me')
  @UseGuards(CustomerAuthGuard)
  @HttpCode(HttpStatus.OK)
  getCustomerMe(@Req() req: AuthenticatedCustomerRequest): AuthContextResponse {
    return {
      user: {
        id: req.user.id,
        displayName: req.user.displayName,
        locale: req.user.locale,
      },
      audience: 'customer',
      session: {
        id: req.session.id,
        accessExpiresAt: req.session.accessExpiresAt,
        absoluteExpiresAt: req.session.absoluteExpiresAt,
      },
    };
  }

  /**
   * GET /api/v1/auth/staff/me
   * Returns current authenticated staff context including live evaluated permissions.
   */
  @Get('staff/me')
  @UseGuards(StaffAuthGuard)
  @HttpCode(HttpStatus.OK)
  getStaffMe(@Req() req: AuthenticatedStaffRequest): AuthContextResponse {
    const user = req.user ?? {
      id: req.staffId!,
      displayName: 'Staff User',
      locale: 'en',
    };

    const session = req.session ?? {
      id: 'active-session',
      accessExpiresAt: new Date(Date.now() + 600000),
      absoluteExpiresAt: new Date(Date.now() + 43200000),
    };

    return {
      user: {
        id: user.id,
        displayName: user.displayName,
        locale: user.locale,
      },
      audience: 'staff',
      session: {
        id: session.id,
        accessExpiresAt: session.accessExpiresAt,
        absoluteExpiresAt: session.absoluteExpiresAt,
      },
      staff: {
        id: req.staffId!,
        role: req.staffAuthority!.roleCode,
        permissionRevision: req.staffAuthority!.permissionRevision,
        permissions: Object.freeze([...req.staffAuthority!.permissions]),
      },
    };
  }

  /**
   * GET /api/v1/auth/customer/sessions
   * Returns active sessions for authenticated customer using standard cursor pagination.
   * Conforms to API SPECIFICATION.md § 3.3.
   */
  @Get('customer/sessions')
  @UseGuards(CustomerAuthGuard)
  @HttpCode(HttpStatus.OK)
  async getCustomerSessions(
    @Req() req: AuthenticatedCustomerRequest,
    @Query() query: unknown,
  ): Promise<Page<AuthSessionItem>> {
    const validatedQuery = validateSessionQuery(query);
    return this.authSessionService.listSessions(
      req.user.id,
      'customer',
      req.session.id,
      validatedQuery,
    );
  }

  /**
   * GET /api/v1/auth/staff/sessions
   * Returns active sessions for authenticated staff using standard cursor pagination.
   * Conforms to API SPECIFICATION.md § 3.3.
   */
  @Get('staff/sessions')
  @UseGuards(StaffAuthGuard)
  @HttpCode(HttpStatus.OK)
  async getStaffSessions(
    @Req() req: AuthenticatedStaffRequest,
    @Query() query: unknown,
  ): Promise<Page<AuthSessionItem>> {
    const validatedQuery = validateSessionQuery(query);
    const userId = req.user?.id ?? req.staffId!;
    const sessionId = req.session?.id ?? 'active-session';
    return this.authSessionService.listSessions(
      userId,
      'staff',
      sessionId,
      validatedQuery,
    );
  }

  /**
   * DELETE /api/v1/auth/customer/sessions/:sessionId
   * Revokes specified session belonging to authenticated customer.
   * Conforms to API SPECIFICATION.md § 3.3.
   */
  @Delete('customer/sessions/:sessionId')
  @UseGuards(CustomerAuthGuard)
  @HttpCode(HttpStatus.NO_CONTENT)
  async deleteCustomerSession(
    @Param('sessionId') sessionId: string,
    @Req() req: AuthenticatedCustomerRequest,
    @Res({ passthrough: true }) reply: FastifyReply,
  ): Promise<void> {
    const { isCurrentSession } = await this.authSessionService.revokeSession(
      req.user.id,
      'customer',
      sessionId,
      req.session.id,
    );
    if (isCurrentSession) {
      this.authSessionService.clearCookies(reply, 'customer');
    }
  }

  /**
   * DELETE /api/v1/auth/staff/sessions/:sessionId
   * Revokes specified session belonging to authenticated staff.
   * Conforms to API SPECIFICATION.md § 3.3.
   */
  @Delete('staff/sessions/:sessionId')
  @UseGuards(StaffAuthGuard)
  @HttpCode(HttpStatus.NO_CONTENT)
  async deleteStaffSession(
    @Param('sessionId') sessionId: string,
    @Req() req: AuthenticatedStaffRequest,
    @Res({ passthrough: true }) reply: FastifyReply,
  ): Promise<void> {
    const userId = req.user?.id ?? req.staffId!;
    const currentSessionId = req.session?.id ?? 'active-session';
    const { isCurrentSession } = await this.authSessionService.revokeSession(
      userId,
      'staff',
      sessionId,
      currentSessionId,
    );
    if (isCurrentSession) {
      this.authSessionService.clearCookies(reply, 'staff');
    }
  }

  /**
   * POST /api/v1/auth/customer/password/change
   * Changes customer password, bumps auth_revision, and revokes all active sessions.
   * Conforms to API SPECIFICATION.md § 3.3.
   */
  @Post('customer/password/change')
  @UseGuards(CustomerAuthGuard)
  @HttpCode(HttpStatus.NO_CONTENT)
  async customerPasswordChange(
    @Body() body: unknown,
    @Req() req: AuthenticatedCustomerRequest,
    @Res({ passthrough: true }) reply: FastifyReply,
  ): Promise<void> {
    const input = validatePasswordChangeInput(body);
    const clientIp = req.ip || '127.0.0.1';
    await this.authSessionService.changePassword(
      req.user.id,
      'customer',
      input,
      clientIp,
    );
    this.authSessionService.clearCookies(reply, 'customer');
  }

  /**
   * POST /api/v1/auth/staff/password/change
   * Changes staff password, bumps auth_revision, and revokes all active sessions.
   * Conforms to API SPECIFICATION.md § 3.3.
   */
  @Post('staff/password/change')
  @UseGuards(StaffAuthGuard)
  @HttpCode(HttpStatus.NO_CONTENT)
  async staffPasswordChange(
    @Body() body: unknown,
    @Req() req: AuthenticatedStaffRequest,
    @Res({ passthrough: true }) reply: FastifyReply,
  ): Promise<void> {
    const input = validatePasswordChangeInput(body);
    const clientIp = req.ip || '127.0.0.1';
    const userId = req.user?.id ?? req.staffId!;
    await this.authSessionService.changePassword(
      userId,
      'staff',
      input,
      clientIp,
    );
    this.authSessionService.clearCookies(reply, 'staff');
  }

  /**
   * POST /api/v1/auth/password-reset-requests
   * Initiates forgot-password OTP challenge. Delivers only to verified contact on active account;
   * returns indistinguishable 202 challenge response for unknown/pending/disabled accounts.
   * Conforms to API SPECIFICATION.md § 3.3.
   */
  @Post('password-reset-requests')
  @HttpCode(HttpStatus.ACCEPTED)
  async passwordResetRequest(
    @Body() body: unknown,
    @Req() req: FastifyRequest,
  ): Promise<PasswordResetChallengeResponse> {
    const input = validatePasswordResetRequestInput(body);
    const clientIp = req.ip || '127.0.0.1';
    return this.passwordResetService.requestReset(input.identifier, clientIp);
  }

  /**
   * POST /api/v1/auth/password-reset-requests/:challengeId/resend
   * Resends password reset OTP code with 60-second cooldown and prior generation invalidation.
   * Conforms to API SPECIFICATION.md § 3.3.
   */
  @Post('password-reset-requests/:challengeId/resend')
  @HttpCode(HttpStatus.ACCEPTED)
  async passwordResetResend(
    @Param('challengeId') challengeId: string,
    @Req() req: FastifyRequest,
  ): Promise<PasswordResetChallengeResponse> {
    const clientIp = req.ip || '127.0.0.1';
    return this.passwordResetService.resendReset(challengeId, clientIp);
  }

  /**
   * POST /api/v1/auth/password-resets
   * Atomically verifies candidate OTP, changes password, increments auth_revision,
   * invalidates other live reset challenges, and revokes all active sessions.
   * Returns 204 No Content without JWT or cookies.
   * Conforms to API SPECIFICATION.md § 3.3.
   */
  @Post('password-resets')
  @HttpCode(HttpStatus.NO_CONTENT)
  async passwordReset(
    @Body() body: unknown,
    @Req() req: FastifyRequest,
  ): Promise<void> {
    const input = validateResetPasswordInput(body);
    const clientIp = req.ip || '127.0.0.1';
    await this.passwordResetService.resetPassword(input, clientIp);
  }
}
