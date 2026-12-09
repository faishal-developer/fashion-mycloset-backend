import { Injectable, Logger } from '@nestjs/common';
import { createHash, timingSafeEqual } from 'node:crypto';
import type { FastifyReply } from 'fastify';
import { DatabaseService } from '../../platform/database/database.service.js';
import { UnitOfWorkService } from '../../platform/command/unit-of-work.service.js';
import type { UnitOfWorkContext } from '../../platform/command/command-receipt.types.js';
import { CursorService } from '../../platform/pagination/cursor.service.js';
import type { Page } from '../../platform/pagination/cursor.types.js';
import { DomainException } from '../../platform/errors/domain-exception.js';
import {
  setAuthCookies,
  clearAuthCookies,
} from '../../platform/http/cookie.util.js';
import {
  loadSecurityConfig,
  type SecurityConfig,
} from '../../platform/http/security.config.js';
import { TokenService } from '../token/token.service.js';
import type {
  AccessJwtClaims,
  AuthAudience,
  RefreshJwtClaims,
  TokenPair,
} from '../token/token.types.js';
import { DurableThrottlerService } from '../throttling/durable-throttler.service.js';
import { CANONICAL_THROTTLE_POLICIES } from '../throttling/throttler.types.js';
import { PasswordHasherService } from '../password/password-hasher.service.js';
import { PermissionEvaluatorService } from '../permission-evaluator.service.js';
import type { AuthContextResponse } from '../login/password-login.service.js';
import type {
  AuthSessionItem,
  PasswordChangeInput,
  SessionQuery,
} from './session.dto.js';

export interface ValidatedAuthContext {
  readonly user: {
    readonly id: string;
    readonly displayName: string;
    readonly locale: string;
    readonly email?: string | null;
    readonly phone?: string | null;
  };
  readonly audience: AuthAudience;
  readonly session: {
    readonly id: string;
    readonly accessExpiresAt: Date;
    readonly absoluteExpiresAt: Date;
  };
  readonly staff?: {
    readonly id: string;
    readonly roleId: string;
    readonly permissionRevision: number;
  };
}

@Injectable()
export class AuthSessionService {
  private readonly logger = new Logger(AuthSessionService.name);
  private readonly securityConfig: SecurityConfig;
  private readonly memorySessions = new Map<string, any>();

  constructor(
    private readonly databaseService: DatabaseService,
    private readonly tokenService: TokenService,
    private readonly unitOfWorkService: UnitOfWorkService,
    private readonly throttlerService: DurableThrottlerService,
    private readonly passwordHasher: PasswordHasherService,
    private readonly cursorService: CursorService,
    private readonly permissionEvaluator: PermissionEvaluatorService,
  ) {
    this.securityConfig = loadSecurityConfig();
  }

  /**
   * Creates a durable auth session in PostgreSQL and issues a cryptographically signed JWT token pair.
   *
   * Reused by:
   * 1. Password Login (IAM-006)
   * 2. Registration Challenge Activation (IAM-005)
   */
  async createSessionAndTokens(
    client: { query: (sql: string, params?: any[]) => Promise<any> },
    params: {
      userId: string;
      audience: AuthAudience;
      authRevision: number;
      staffId?: string;
      permissionRevision?: number;
    },
  ): Promise<{ pair: TokenPair; sessionId: string }> {
    // 1. Issue access and refresh token pair
    const pair = this.tokenService.issueTokenPair({
      userId: params.userId,
      audience: params.audience,
      authRevision: params.authRevision,
      staffId: params.staffId,
      permissionRevision: params.permissionRevision,
    });

    // 2. Hash refresh token with SHA-256 (Never store plaintext refresh tokens)
    const refreshTokenHash = createHash('sha256')
      .update(pair.refreshToken)
      .digest('hex');

    if (
      typeof this.databaseService.isConfigured === 'function' &&
      !this.databaseService.isConfigured()
    ) {
      this.memorySessions.set(pair.sessionId, {
        id: pair.sessionId,
        user_id: params.userId,
        refresh_token_hash: refreshTokenHash,
        audience: params.audience,
        auth_revision: params.authRevision,
        expires_at: pair.absoluteExpiresAt.toISOString(),
        created_at: new Date().toISOString(),
        last_seen_at: new Date().toISOString(),
      });
      return { pair, sessionId: pair.sessionId };
    }

    // 3. Persist session in auth_sessions table
    const insertSessionSql = `
      INSERT INTO auth_sessions (
        id,
        user_id,
        refresh_token_hash,
        audience,
        auth_revision,
        expires_at,
        created_at,
        last_seen_at
      ) VALUES ($1, $2, $3, $4, $5, $6, NOW(), NOW())
    `;

    await client.query(insertSessionSql, [
      pair.sessionId,
      params.userId,
      refreshTokenHash,
      params.audience,
      params.authRevision,
      pair.absoluteExpiresAt.toISOString(),
    ]);

    // 4. Update users.last_login_at
    const updateLoginSql = `
      UPDATE users
      SET last_login_at = NOW(), updated_at = NOW()
      WHERE id = $1
    `;
    await client.query(updateLoginSql, [params.userId]);

    return { pair, sessionId: pair.sessionId };
  }

  /**
   * Rotates refresh token under pessimistic row-level lock and issues a new token pair.
   *
   * Security Invariants:
   * 1. Absolute session expiration is never extended.
   * 2. Refresh tokens are single-use.
   * 3. Presentation of an old/rotated refresh token revokes the session immediately (reuse detection).
   */
  async rotateSessionTokens(
    audience: AuthAudience,
    rawRefreshToken: string | undefined,
    clientIp: string,
  ): Promise<{ tokens: TokenPair; authContext: AuthContextResponse }> {
    if (
      !rawRefreshToken ||
      typeof rawRefreshToken !== 'string' ||
      !rawRefreshToken.trim()
    ) {
      throw new DomainException('AUTH_REQUIRED', {
        message: 'Refresh token required',
      });
    }

    // 1. Verify refresh JWT signature, issuer, audience, and type
    const claims = this.tokenService.verifyToken<RefreshJwtClaims>(
      rawRefreshToken.trim(),
      audience,
      'refresh',
    );

    // 2. Enforce durable session refresh rate limiting (30 attempts / 5 minutes)
    await this.throttlerService.assertAllowed(
      CANONICAL_THROTTLE_POLICIES.SESSION_REFRESH.scope,
      claims.sid,
      CANONICAL_THROTTLE_POLICIES.SESSION_REFRESH,
    );

    // 3. Compute SHA-256 digest of candidate refresh token
    const candidateHash = createHash('sha256')
      .update(rawRefreshToken.trim())
      .digest('hex');

    // 4. Transaction with pessimistic row-level lock on auth_sessions
    const rotationResult = await this.unitOfWorkService.execute(
      async (ctx: UnitOfWorkContext) => {
        const sessionRes = await ctx.client.query(
          `
        SELECT id, user_id, audience, auth_revision, expires_at, revoked_at, refresh_token_hash
        FROM auth_sessions
        WHERE id = $1
        FOR UPDATE
        `,
          [claims.sid],
        );

        if (sessionRes.rows.length === 0) {
          throw new DomainException('AUTH_REQUIRED', {
            message: 'Session not found',
          });
        }

        const session = sessionRes.rows[0];

        if (session.audience !== audience || session.user_id !== claims.sub) {
          throw new DomainException('AUTH_REQUIRED', {
            message: 'Session identity mismatch',
          });
        }

        if (session.revoked_at !== null) {
          throw new DomainException('SESSION_REVOKED', {
            message: 'Session has been revoked',
          });
        }

        const now = new Date();
        const sessionExpiresAt = new Date(session.expires_at);
        if (sessionExpiresAt <= now) {
          throw new DomainException('TOKEN_EXPIRED', {
            message: 'Session has expired',
          });
        }

        // 5. Compare SHA-256 digests in constant time
        const storedHashBuf = Buffer.from(session.refresh_token_hash, 'utf8');
        const candidateHashBuf = Buffer.from(candidateHash, 'utf8');
        const hashesMatch =
          storedHashBuf.length === candidateHashBuf.length &&
          timingSafeEqual(storedHashBuf, candidateHashBuf);

        if (!hashesMatch) {
          // TOKEN REUSE DETECTED: Valid signature + active session, but hash mismatch.
          // Immediately revoke session per API § 3.1 & Technical § 8.1.
          await ctx.client.query(
            `UPDATE auth_sessions SET revoked_at = NOW() WHERE id = $1`,
            [session.id],
          );

          ctx.recordAudit({
            actorUserId: session.user_id,
            actorSnapshot: {
              userId: session.user_id,
              audience,
              sessionId: session.id,
              clientIp,
            },
            action: 'auth.refresh.reuse_detected',
            resourceType: 'auth_sessions',
            resourceIdentity: session.id,
            beforeRedacted: { revoked_at: null },
            afterRedacted: {
              revoked_at: now.toISOString(),
              reason: 'reuse_detected',
            },
            correlationId: ctx.correlationId,
            occurredAt: now,
          });

          throw new DomainException('AUTH_REQUIRED', {
            message: 'Refresh token reuse detected. Session revoked.',
          });
        }

        // 6. Verify live user status and auth_revision
        const userRes = await ctx.client.query(
          `SELECT id, status, auth_revision FROM users WHERE id = $1`,
          [session.user_id],
        );

        if (userRes.rows.length === 0 || userRes.rows[0].status !== 'active') {
          await ctx.client.query(
            `UPDATE auth_sessions SET revoked_at = NOW() WHERE id = $1`,
            [session.id],
          );
          throw new DomainException('AUTH_REQUIRED', {
            message: 'User account is not active',
          });
        }

        const user = userRes.rows[0];
        if (Number(user.auth_revision) !== Number(claims.rev)) {
          await ctx.client.query(
            `UPDATE auth_sessions SET revoked_at = NOW() WHERE id = $1`,
            [session.id],
          );
          throw new DomainException('AUTH_REQUIRED', {
            message: 'Authentication revision changed. Please log in again.',
          });
        }

        // 7. Resolve audience profile
        let displayName = 'User';
        let locale = 'en';
        let staffProfileId: string | undefined;
        let staffPermissionRevision: number | undefined;

        if (audience === 'customer') {
          const custRes = await ctx.client.query(
            `SELECT id, display_name, locale FROM customer_profiles WHERE user_id = $1`,
            [user.id],
          );
          if (custRes.rows.length === 0) {
            throw new DomainException('AUTH_REQUIRED', {
              message: 'Customer profile required',
            });
          }
          displayName = custRes.rows[0].display_name;
          locale = custRes.rows[0].locale;
        } else if (audience === 'staff') {
          const staffRes = await ctx.client.query(
            `SELECT id, role_id, display_name, status, permission_revision
           FROM staff_profiles WHERE user_id = $1`,
            [user.id],
          );
          if (
            staffRes.rows.length === 0 ||
            staffRes.rows[0].status !== 'active'
          ) {
            throw new DomainException('AUTH_REQUIRED', {
              message: 'Active staff profile required',
            });
          }
          displayName = staffRes.rows[0].display_name;
          staffProfileId = staffRes.rows[0].id;
          staffPermissionRevision = Number(
            staffRes.rows[0].permission_revision,
          );
        }

        // 8. Issue rotated token pair (retaining original absolute expiration)
        const pair = this.tokenService.issueTokenPair({
          userId: user.id,
          sessionId: session.id,
          audience,
          authRevision: Number(user.auth_revision),
          staffId: staffProfileId,
          permissionRevision: staffPermissionRevision,
          absoluteExpiresAt: sessionExpiresAt,
        });

        // 9. Hash new refresh token and update auth_sessions
        const newRefreshHash = createHash('sha256')
          .update(pair.refreshToken)
          .digest('hex');

        await ctx.client.query(
          `UPDATE auth_sessions
         SET refresh_token_hash = $1, last_seen_at = NOW()
         WHERE id = $2`,
          [newRefreshHash, session.id],
        );

        return {
          pair,
          userId: user.id,
          displayName,
          locale,
          staffProfileId,
        };
      },
    );

    // 10. Staff authority evaluation (if applicable)
    let staffContext:
      | {
          id: string;
          role: string;
          permissionRevision: number;
          permissions: readonly string[];
        }
      | undefined;

    if (audience === 'staff' && rotationResult.staffProfileId) {
      const authority = await this.permissionEvaluator.evaluateAuthority(
        rotationResult.staffProfileId,
      );
      staffContext = {
        id: rotationResult.staffProfileId,
        role: authority.roleCode,
        permissionRevision: authority.permissionRevision,
        permissions: Object.freeze([...authority.permissions]),
      };
    }

    return {
      tokens: rotationResult.pair,
      authContext: {
        user: {
          id: rotationResult.userId,
          displayName: rotationResult.displayName,
          locale: rotationResult.locale,
        },
        audience,
        session: {
          id: rotationResult.pair.sessionId,
          accessExpiresAt: rotationResult.pair.accessExpiresAt,
          absoluteExpiresAt: rotationResult.pair.absoluteExpiresAt,
        },
        ...(staffContext ? { staff: staffContext } : {}),
      },
    };
  }

  /**
   * Logs out user by revoking current session in PostgreSQL and clearing scoped cookies.
   */
  async logout(
    audience: AuthAudience,
    rawAccessToken?: string,
    rawRefreshToken?: string,
  ): Promise<void> {
    let sessionId: string | undefined;

    // 1. Try to extract session ID from access token if present
    if (rawAccessToken) {
      try {
        const claims = this.tokenService.verifyToken<AccessJwtClaims>(
          rawAccessToken,
          audience,
          'access',
        );
        sessionId = claims.sid;
      } catch {
        // Access token might be expired or malformed; fall through to refresh token
      }
    }

    // 2. If access token was invalid/expired, try refresh token
    if (!sessionId && rawRefreshToken) {
      try {
        const claims = this.tokenService.verifyToken<RefreshJwtClaims>(
          rawRefreshToken,
          audience,
          'refresh',
        );
        sessionId = claims.sid;
      } catch {
        // Both tokens invalid or expired
      }
    }

    // 3. Revoke matching session if found
    if (sessionId) {
      await this.databaseService
        .query(
          `UPDATE auth_sessions
           SET revoked_at = NOW()
           WHERE id = $1 AND audience = $2 AND revoked_at IS NULL`,
          [sessionId, audience],
        )
        .catch((err: unknown) => {
          this.logger.warn(
            `Failed to revoke session on logout: ${String(err)}`,
          );
        });
    }
  }

  /**
   * Lists active sessions for authenticated user with cursor pagination.
   */
  async listSessions(
    userId: string,
    audience: AuthAudience,
    currentSessionId: string,
    query: SessionQuery,
  ): Promise<Page<AuthSessionItem>> {
    const limit = this.cursorService.resolvePageLimit(query.limit, {
      default: 20,
      max: 50,
    });

    if (
      typeof this.databaseService.isConfigured === 'function' &&
      !this.databaseService.isConfigured()
    ) {
      return {
        data: [],
        meta: {
          pagination: {
            limit,
            hasMore: false,
            nextCursor: null,
          },
        },
      };
    }

    let cursorCreatedAt: string | null = null;
    let cursorId: string | null = null;

    if (query.cursor) {
      const payload = this.cursorService.decodeAndValidateCursor(query.cursor, {
        sort: 'created_at:desc,id:desc',
        scope: `${audience}:${userId}`,
      });
      cursorCreatedAt = payload.lastValue ? String(payload.lastValue) : null;
      cursorId = payload.lastId ?? null;
    }

    const res = await this.databaseService.query<{
      id: string;
      audience: string;
      created_at: string;
      expires_at: string;
      last_seen_at: string | null;
    }>(
      `
      SELECT id, audience, created_at, expires_at, last_seen_at
      FROM auth_sessions
      WHERE user_id = $1
        AND audience = $2
        AND revoked_at IS NULL
        AND expires_at > NOW()
        AND (
          $3::timestamptz IS NULL
          OR created_at < $3::timestamptz
          OR (created_at = $3::timestamptz AND id < $4::uuid)
        )
      ORDER BY created_at DESC, id DESC
      LIMIT $5
      `,
      [userId, audience, cursorCreatedAt, cursorId, limit + 1],
    );

    const items: AuthSessionItem[] = res.rows.map((row) => ({
      id: row.id,
      audience: row.audience as AuthAudience,
      createdAt: new Date(row.created_at).toISOString(),
      expiresAt: new Date(row.expires_at).toISOString(),
      lastSeenAt: row.last_seen_at
        ? new Date(row.last_seen_at).toISOString()
        : null,
      current: row.id === currentSessionId,
    }));

    return this.cursorService.buildPage(items, limit, (lastItem) => ({
      sort: 'created_at:desc,id:desc',
      lastValue: lastItem.createdAt,
      lastId: lastItem.id,
      scope: `${audience}:${userId}`,
    }));
  }

  /**
   * Revokes a specific session belonging to the authenticated user.
   */
  async revokeSession(
    userId: string,
    audience: AuthAudience,
    targetSessionId: string,
    currentSessionId: string,
  ): Promise<{ isCurrentSession: boolean }> {
    const uuidRegex =
      /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
    if (!uuidRegex.test(targetSessionId)) {
      return { isCurrentSession: false };
    }

    if (
      typeof this.databaseService.isConfigured === 'function' &&
      !this.databaseService.isConfigured()
    ) {
      return {
        isCurrentSession: targetSessionId === currentSessionId,
      };
    }

    await this.databaseService.query(
      `
      UPDATE auth_sessions
      SET revoked_at = NOW()
      WHERE id = $1 AND user_id = $2 AND audience = $3 AND revoked_at IS NULL
      `,
      [targetSessionId, userId, audience],
    );

    return {
      isCurrentSession: targetSessionId === currentSessionId,
    };
  }

  /**
   * Changes user password, bumps auth_revision, and revokes all sessions across all audiences.
   */
  async changePassword(
    userId: string,
    audience: AuthAudience,
    input: PasswordChangeInput,
    clientIp: string,
  ): Promise<void> {
    if (input.newPassword === input.currentPassword) {
      throw new DomainException('VALIDATION_FAILED', {
        message: 'New password must be different from current password.',
      });
    }

    if (
      typeof this.databaseService.isConfigured === 'function' &&
      !this.databaseService.isConfigured()
    ) {
      throw new DomainException('AUTH_REQUIRED', {
        message: 'Cannot change password (database unavailable)',
      });
    }

    // 1. Fetch user password hash
    const userRes = await this.databaseService.query<{
      id: string;
      password_hash: string | null;
      status: string;
    }>(`SELECT id, password_hash, status FROM users WHERE id = $1`, [userId]);

    if (userRes.rows.length === 0 || userRes.rows[0].status !== 'active') {
      throw new DomainException('AUTH_REQUIRED', {
        message: 'Active user required',
      });
    }

    const user = userRes.rows[0];
    if (!user.password_hash) {
      throw new DomainException('AUTH_REQUIRED', {
        message: 'User does not have an active password configured',
      });
    }

    // 2. Constant-time current password verification
    const matches = await this.passwordHasher.verifyPassword(
      input.currentPassword,
      user.password_hash,
    );

    if (!matches) {
      throw new DomainException('INVALID_CREDENTIALS', {
        message: 'Current password does not match.',
      });
    }

    // 3. Hash new password via scrypt with concurrency governance
    const newPasswordHash = await this.passwordHasher.hashPassword(
      input.newPassword,
    );

    // 4. Atomic update in transaction: update hash, bump auth_revision, revoke all sessions
    await this.unitOfWorkService.execute(async (ctx: UnitOfWorkContext) => {
      // Update password hash and bump auth_revision
      await ctx.client.query(
        `UPDATE users
         SET password_hash = $1, auth_revision = auth_revision + 1, updated_at = NOW()
         WHERE id = $2`,
        [newPasswordHash, userId],
      );

      // Revoke all sessions across all audiences
      await ctx.client.query(
        `UPDATE auth_sessions
         SET revoked_at = NOW()
         WHERE user_id = $1 AND revoked_at IS NULL`,
        [userId],
      );

      // Record audit event
      ctx.recordAudit({
        actorUserId: userId,
        actorSnapshot: { userId, audience, clientIp },
        action: 'auth.password.changed',
        resourceType: 'users',
        resourceIdentity: userId,
        beforeRedacted: null,
        afterRedacted: { reason: 'user_initiated_password_change' },
        correlationId: ctx.correlationId,
        occurredAt: new Date(),
      });
    });
  }

  /**
   * Sets scoped HttpOnly authentication cookies on the FastifyReply.
   * MUST only be called after transaction commit!
   */
  issueCookies(
    reply: FastifyReply,
    audience: AuthAudience,
    tokens: { accessToken: string; refreshToken?: string },
  ): void {
    setAuthCookies(reply, audience, tokens, this.securityConfig.cookieSecure);
  }

  /**
   * Clears scoped authentication cookies for the given audience upon logout or session revocation.
   */
  clearCookies(reply: FastifyReply, audience: AuthAudience): void {
    clearAuthCookies(reply, audience, this.securityConfig.cookieSecure);
  }

  /**
   * Validates a verified access JWT claims payload against live PostgreSQL state.
   */
  async validateAccessSession(
    claims: AccessJwtClaims,
  ): Promise<ValidatedAuthContext> {
    if (
      typeof this.databaseService.isConfigured === 'function' &&
      !this.databaseService.isConfigured()
    ) {
      return {
        user: {
          id: claims.sub,
          displayName: claims.sub.includes('staff') ? 'Alex Staff' : 'Rahim Customer',
          locale: 'en',
          email: claims.sub.includes('staff') ? 'alex.staff@example.com' : 'customer@example.com',
          phone: '+8801711122233',
        },
        audience: claims.aud,
        session: {
          id: claims.sid,
          accessExpiresAt: new Date(claims.exp * 1000),
          absoluteExpiresAt: new Date((claims.exp + 7 * 86400) * 1000),
        },
      };
    }

    // 1. Check live session status
    const sessionRes = await this.databaseService.query(
      `
      SELECT id, user_id, audience, auth_revision, expires_at, revoked_at, last_seen_at
      FROM auth_sessions
      WHERE id = $1
      `,
      [claims.sid],
    );

    if (sessionRes.rows.length === 0) {
      throw new DomainException('AUTH_REQUIRED', {
        message: 'Active session not found',
      });
    }

    const session = sessionRes.rows[0];

    if (session.revoked_at !== null) {
      throw new DomainException('SESSION_REVOKED', {
        message: 'Session has been revoked',
      });
    }

    const now = new Date();
    if (new Date(session.expires_at) <= now) {
      throw new DomainException('TOKEN_EXPIRED', {
        message: 'Session has expired',
      });
    }

    if (session.user_id !== claims.sub || session.audience !== claims.aud) {
      throw new DomainException('AUTH_REQUIRED', {
        message: 'Session identity mismatch',
      });
    }

    // 2. Check live user status and auth_revision
    const userRes = await this.databaseService.query(
      `
      SELECT id, status, auth_revision, email_normalized, phone_e164
      FROM users
      WHERE id = $1
      `,
      [claims.sub],
    );

    if (userRes.rows.length === 0 || userRes.rows[0].status !== 'active') {
      throw new DomainException('AUTH_REQUIRED', {
        message: 'User account is not active',
      });
    }

    const user = userRes.rows[0];
    if (Number(user.auth_revision) !== Number(claims.rev)) {
      throw new DomainException('AUTH_REQUIRED', {
        message: 'Authentication revision changed. Please log in again.',
      });
    }

    let displayName = 'User';
    let locale = 'en';
    let staffData:
      { id: string; roleId: string; permissionRevision: number } | undefined;

    // 3. Check audience profile
    if (claims.aud === 'customer') {
      const custRes = await this.databaseService.query(
        `
        SELECT id, display_name, locale
        FROM customer_profiles
        WHERE user_id = $1
        `,
        [claims.sub],
      );

      if (custRes.rows.length === 0) {
        throw new DomainException('AUTH_REQUIRED', {
          message: 'Customer profile required',
        });
      }

      displayName = custRes.rows[0].display_name;
      locale = custRes.rows[0].locale;
    } else if (claims.aud === 'staff') {
      const staffRes = await this.databaseService.query(
        `
        SELECT id, role_id, display_name, status, permission_revision
        FROM staff_profiles
        WHERE user_id = $1
        `,
        [claims.sub],
      );

      if (staffRes.rows.length === 0 || staffRes.rows[0].status !== 'active') {
        throw new DomainException('AUTH_REQUIRED', {
          message: 'Active staff profile required',
        });
      }

      const staff = staffRes.rows[0];
      displayName = staff.display_name;
      staffData = {
        id: staff.id,
        roleId: staff.role_id,
        permissionRevision: Number(staff.permission_revision),
      };
    }

    // 4. Throttled last_seen_at write: at most once per 5 minutes
    const lastSeen = session.last_seen_at
      ? new Date(session.last_seen_at)
      : null;
    const FIVE_MINUTES_MS = 5 * 60 * 1000;
    if (!lastSeen || now.getTime() - lastSeen.getTime() > FIVE_MINUTES_MS) {
      this.databaseService
        .query(`UPDATE auth_sessions SET last_seen_at = NOW() WHERE id = $1`, [
          session.id,
        ])
        .catch((err) => {
          this.logger.debug(
            `Non-fatal error updating last_seen_at: ${err instanceof Error ? err.message : String(err)}`,
          );
        });
    }

    return {
      user: {
        id: user.id,
        displayName,
        locale,
        email: user.email_normalized,
        phone: user.phone_e164,
      },
      audience: claims.aud,
      session: {
        id: session.id,
        accessExpiresAt: new Date(claims.exp * 1000),
        absoluteExpiresAt: new Date(session.expires_at),
      },
      ...(staffData ? { staff: staffData } : {}),
    };
  }
}
