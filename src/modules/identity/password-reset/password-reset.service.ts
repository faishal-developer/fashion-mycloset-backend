import { Injectable, Logger } from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import { DatabaseService } from '../../platform/database/database.service.js';
import { DomainException } from '../../platform/errors/domain-exception.js';
import { PasswordHasherService } from '../password/password-hasher.service.js';
import { OtpCryptoService } from '../otp/otp-crypto.service.js';
import { OtpDeliveryService } from '../otp/otp-delivery.service.js';
import { DurableThrottlerService } from '../throttling/durable-throttler.service.js';
import { CANONICAL_THROTTLE_POLICIES } from '../throttling/throttler.types.js';
import type {
  PasswordResetChallengeResponse,
  ResetPasswordInput,
} from './password-reset.dto.js';

interface MemoryUser {
  id: string;
  email_normalized: string | null;
  phone_e164: string | null;
  password_hash: string | null;
  status: 'pending_registration' | 'active' | 'disabled' | 'anonymized';
  auth_revision: number;
  email_verified_at: Date | null;
  phone_verified_at: Date | null;
  updated_at: Date;
}

interface MemoryChallenge {
  id: string;
  user_id: string | null;
  purpose: string;
  target_hash: string;
  token_hash: string;
  attempt_count: number;
  max_attempts: number;
  expires_at: Date;
  consumed_at: Date | null;
  created_at: Date;
  generation: number;
  last_sent_at: Date | null;
}

interface MemorySession {
  id: string;
  user_id: string;
  audience: 'customer' | 'staff';
  revoked_at: Date | null;
}

@Injectable()
export class PasswordResetService {
  private readonly logger = new Logger(PasswordResetService.name);

  // In-memory state for offline/unit tests
  private readonly memoryUsers = new Map<string, MemoryUser>();
  private readonly memoryChallenges = new Map<string, MemoryChallenge>();
  private readonly memorySessions = new Map<string, MemorySession>();
  private readonly memoryAudit: Array<Record<string, unknown>> = [];

  constructor(
    private readonly databaseService: DatabaseService,
    private readonly otpCryptoService: OtpCryptoService,
    private readonly otpDeliveryService: OtpDeliveryService,
    private readonly passwordHasher: PasswordHasherService,
    private readonly throttlerService: DurableThrottlerService,
  ) {}

  /**
   * Initiates forgot-password challenge conforming to:
   * - API SPECIFICATION.md § 3.3 (POST /auth/password-reset-requests)
   * - TECHNICAL SPECIFICATION.md § 8.1
   * - Generic 202 challenge response shape whether account exists/verified or not
   * - Durable rate limiting on identifier (3/hr) and network (10/hr)
   * - Delivers OTP only to matching already verified email/phone on active account
   */
  async requestReset(
    rawIdentifier: string,
    clientIp: string = '127.0.0.1',
  ): Promise<PasswordResetChallengeResponse> {
    const isEmail = rawIdentifier.includes('@');
    const channel = isEmail ? 'email' : 'sms';
    const normalizedTarget = this.otpCryptoService.normalizeTarget(
      rawIdentifier,
      channel,
    );
    const targetHash =
      this.otpCryptoService.computeTargetHash(normalizedTarget);

    // 1. Durable abuse throttling checks (API Spec § 15.2: 3/id/hr, 10/net/hr)
    await this.throttlerService.assertAllowed(
      'auth.password_reset.identifier',
      targetHash,
      CANONICAL_THROTTLE_POLICIES.PASSWORD_RESET_IDENTIFIER,
    );
    await this.throttlerService.assertAllowed(
      'auth.password_reset.network',
      clientIp,
      CANONICAL_THROTTLE_POLICIES.PASSWORD_RESET_NETWORK,
    );

    // 2. Look up user and verify eligibility
    let eligibleUser: { id: string } | null = null;

    if (this.databaseService.isConfigured()) {
      const userRes = await this.databaseService.query<{
        id: string;
        status: string;
        email_normalized: string | null;
        phone_e164: string | null;
        email_verified_at: string | Date | null;
        phone_verified_at: string | Date | null;
      }>(
        `SELECT id, status, email_normalized, phone_e164, email_verified_at, phone_verified_at
         FROM users
         WHERE (email_normalized = $1 OR phone_e164 = $1);`,
        [normalizedTarget],
      );

      const user = userRes.rows[0];
      if (user && user.status === 'active') {
        if (channel === 'email' && user.email_verified_at) {
          eligibleUser = { id: user.id };
        } else if (channel === 'sms' && user.phone_verified_at) {
          eligibleUser = { id: user.id };
        }
      }
    } else {
      for (const u of this.memoryUsers.values()) {
        const matchesEmail =
          channel === 'email' && u.email_normalized === normalizedTarget;
        const matchesPhone =
          channel === 'sms' && u.phone_e164 === normalizedTarget;
        if ((matchesEmail || matchesPhone) && u.status === 'active') {
          if (channel === 'email' && u.email_verified_at) {
            eligibleUser = { id: u.id };
            break;
          } else if (channel === 'sms' && u.phone_verified_at) {
            eligibleUser = { id: u.id };
            break;
          }
        }
      }
    }

    // 3. CASE A: Account is active and contact is verified -> Deliver OTP
    if (eligibleUser) {
      // -----------------------------------------------------------------------
      // ARCHITECTURAL NOTE: BulkSMSBD Integration Point
      // When BulkSMSBD credentials are configured, SMS delivery will be routed
      // to BulkSMSBD via SmsOtpProvider / OtpOutboxHandler.
      // Currently, createChallenge records the challenge and enqueues outbox delivery.
      // -----------------------------------------------------------------------
      const challenge = await this.otpDeliveryService.createChallenge({
        purpose: 'password_reset',
        channel,
        target: normalizedTarget,
        userId: eligibleUser.id,
        clientIp,
      });

      this.logger.log(
        `Initiated password reset challenge for verified user ${eligibleUser.id} via ${channel}`,
      );

      return {
        challengeId: challenge.challengeId,
        expiresAt: challenge.expiresAt,
        resendAfterSeconds: challenge.resendAfterSeconds,
        deliveryState: 'accepted',
      };
    }

    // 4. CASE B: Unknown, pending, disabled, or unverified contact
    // Anti-enumeration: Create a silent challenge (user_id = NULL) so timing,
    // cooldowns, and status codes are indistinguishable from an eligible request.
    const silentChallengeId = randomUUID();
    const silentExpiresAt = new Date(Date.now() + 5 * 60 * 1000); // 5 minutes
    const dummyNumericCode = this.otpCryptoService.generateNumericCode();
    const silentTokenHash = this.otpCryptoService.computeTokenHash(
      silentChallengeId,
      'password_reset',
      1,
      dummyNumericCode,
    );

    if (this.databaseService.isConfigured()) {
      await this.databaseService.query(
        `INSERT INTO verification_challenges (
           id, user_id, purpose, target_hash, token_hash,
           attempt_count, max_attempts, expires_at, created_at, generation, last_sent_at
         ) VALUES ($1, NULL, 'password_reset', $2, $3, 0, 5, $4, NOW(), 1, NOW());`,
        [
          silentChallengeId,
          targetHash,
          silentTokenHash,
          silentExpiresAt.toISOString(),
        ],
      );
    } else {
      this.memoryChallenges.set(silentChallengeId, {
        id: silentChallengeId,
        user_id: null,
        purpose: 'password_reset',
        target_hash: targetHash,
        token_hash: silentTokenHash,
        attempt_count: 0,
        max_attempts: 5,
        expires_at: silentExpiresAt,
        consumed_at: null,
        created_at: new Date(),
        generation: 1,
        last_sent_at: new Date(),
      });
    }

    this.logger.log(
      `Initiated silent password reset challenge (anti-enumeration) for target hash ${targetHash.slice(0, 8)}...`,
    );

    return {
      challengeId: silentChallengeId,
      expiresAt: silentExpiresAt.toISOString(),
      resendAfterSeconds: 60,
      deliveryState: 'accepted',
    };
  }

  /**
   * Resends password reset code conforming to:
   * - API SPECIFICATION.md § 3.3 (POST /auth/password-reset-requests/{challengeId}/resend)
   * - 60-second cooldown from last_sent_at
   * - Atomically invalidates prior generation and generates fresh numeric OTP
   */
  async resendReset(
    challengeId: string,
    clientIp: string = '127.0.0.1',
  ): Promise<PasswordResetChallengeResponse> {
    let challenge: {
      id: string;
      userId: string | null;
      purpose: string;
      targetHash: string;
      consumedAt: Date | null;
      lastSentAt: Date | null;
      generation: number;
    } | null = null;

    if (this.databaseService.isConfigured()) {
      const res = await this.databaseService.query<{
        id: string;
        user_id: string | null;
        purpose: string;
        target_hash: string;
        consumed_at: string | Date | null;
        last_sent_at: string | Date | null;
        generation: number;
      }>(
        `SELECT id, user_id, purpose, target_hash, consumed_at, last_sent_at, generation
         FROM verification_challenges
         WHERE id = $1;`,
        [challengeId],
      );

      const row = res.rows[0];
      if (row) {
        challenge = {
          id: row.id,
          userId: row.user_id,
          purpose: row.purpose,
          targetHash: row.target_hash,
          consumedAt: row.consumed_at ? new Date(row.consumed_at) : null,
          lastSentAt: row.last_sent_at ? new Date(row.last_sent_at) : null,
          generation: row.generation,
        };
      }
    } else {
      const mem = this.memoryChallenges.get(challengeId);
      if (mem) {
        challenge = {
          id: mem.id,
          userId: mem.user_id,
          purpose: mem.purpose,
          targetHash: mem.target_hash,
          consumedAt: mem.consumed_at,
          lastSentAt: mem.last_sent_at,
          generation: mem.generation,
        };
      }
    }

    if (!challenge || challenge.purpose !== 'password_reset') {
      throw new DomainException('NOT_FOUND', {
        message: 'Verification challenge not found.',
      });
    }

    if (challenge.consumedAt) {
      throw new DomainException('INVALID_TRANSITION', {
        message: 'Challenge has already been verified and consumed.',
      });
    }

    // Enforce 60-second cooldown
    if (challenge.lastSentAt) {
      const elapsedSec = (Date.now() - challenge.lastSentAt.getTime()) / 1000;
      if (elapsedSec < 60) {
        const waitSec = Math.ceil(60 - elapsedSec);
        throw new DomainException('RATE_LIMITED', {
          message: `Please wait ${waitSec} seconds before requesting a new code.`,
          details: [
            {
              field: 'resend',
              code: 'COOLDOWN_ACTIVE',
              message: `Wait ${waitSec}s`,
            },
          ],
        });
      }
    }

    // Rate limits on resend
    await this.throttlerService.assertAllowed(
      'auth.password_reset.identifier',
      challenge.targetHash,
      CANONICAL_THROTTLE_POLICIES.PASSWORD_RESET_IDENTIFIER,
    );
    await this.throttlerService.assertAllowed(
      'auth.password_reset.network',
      clientIp,
      CANONICAL_THROTTLE_POLICIES.PASSWORD_RESET_NETWORK,
    );

    // If silent challenge (user_id === null), update generation without outbox dispatch
    if (challenge.userId === null) {
      const nextGen = challenge.generation + 1;
      const newExpiresAt = new Date(Date.now() + 5 * 60 * 1000);
      const newDummyCode = this.otpCryptoService.generateNumericCode();
      const newTokenHash = this.otpCryptoService.computeTokenHash(
        challengeId,
        'password_reset',
        nextGen,
        newDummyCode,
      );

      if (this.databaseService.isConfigured()) {
        await this.databaseService.query(
          `UPDATE verification_challenges
           SET generation = $1,
               token_hash = $2,
               attempt_count = 0,
               expires_at = $3,
               last_sent_at = NOW()
           WHERE id = $4 AND consumed_at IS NULL;`,
          [nextGen, newTokenHash, newExpiresAt.toISOString(), challengeId],
        );
      } else {
        const mem = this.memoryChallenges.get(challengeId)!;
        mem.generation = nextGen;
        mem.token_hash = newTokenHash;
        mem.attempt_count = 0;
        mem.expires_at = newExpiresAt;
        mem.last_sent_at = new Date();
      }

      return {
        challengeId,
        expiresAt: newExpiresAt.toISOString(),
        resendAfterSeconds: 60,
        deliveryState: 'accepted',
      };
    }

    // Legitimate challenge: use OtpDeliveryService to resend and enqueue outbox
    const res = await this.otpDeliveryService.resendChallenge(
      challengeId,
      clientIp,
    );
    return {
      challengeId: res.challengeId,
      expiresAt: res.expiresAt,
      resendAfterSeconds: res.resendAfterSeconds,
      deliveryState: 'accepted',
    };
  }

  /**
   * Atomically verifies candidate OTP, updates password, increments auth_revision,
   * invalidates other live reset challenges, and revokes all active sessions.
   * Conforms to:
   * - API SPECIFICATION.md § 3.3 (POST /auth/password-resets)
   * - TECHNICAL SPECIFICATION.md § 8.1
   * - Returns 204 No Content without JWT or cookies.
   */
  async resetPassword(
    input: ResetPasswordInput,
    clientIp: string = '127.0.0.1',
  ): Promise<void> {
    // 1. IP rate limit on OTP verification (API § 15.2: 20/network/15min)
    await this.throttlerService.assertAllowed(
      'auth.otp.verify.network',
      clientIp,
      CANONICAL_THROTTLE_POLICIES.OTP_VERIFY_NETWORK,
    );

    if (this.databaseService.isConfigured()) {
      const client = await this.databaseService.getClient();
      try {
        await client.query('BEGIN');

        // A. Lock challenge row
        const chRes = await client.query<{
          id: string;
          user_id: string | null;
          purpose: string;
          target_hash: string;
          token_hash: string;
          attempt_count: number;
          max_attempts: number;
          expires_at: string;
          consumed_at: string | null;
          generation: number;
        }>(
          `SELECT id, user_id, purpose, target_hash, token_hash,
                  attempt_count, max_attempts, expires_at, consumed_at, generation
           FROM verification_challenges
           WHERE id = $1
           FOR UPDATE;`,
          [input.challengeId],
        );

        const ch = chRes.rows[0];
        if (!ch || ch.purpose !== 'password_reset') {
          await client.query('ROLLBACK');
          throw new DomainException('VALIDATION_FAILED', {
            message: 'Invalid or expired verification challenge.',
            details: [
              {
                field: 'code',
                code: 'VERIFICATION_FAILED',
                message: 'Verification failed.',
              },
            ],
          });
        }

        if (ch.consumed_at) {
          await client.query('ROLLBACK');
          throw new DomainException('VALIDATION_FAILED', {
            message: 'Verification challenge has already been used.',
            details: [
              {
                field: 'code',
                code: 'ALREADY_CONSUMED',
                message: 'Challenge consumed.',
              },
            ],
          });
        }

        const now = new Date();
        if (new Date(ch.expires_at) <= now) {
          await client.query('ROLLBACK');
          throw new DomainException('VALIDATION_FAILED', {
            message: 'Verification code has expired. Please request a new one.',
            details: [
              { field: 'code', code: 'CODE_EXPIRED', message: 'Code expired.' },
            ],
          });
        }

        if (ch.attempt_count >= ch.max_attempts) {
          await client.query('ROLLBACK');
          throw new DomainException('VALIDATION_FAILED', {
            message:
              'Maximum verification attempts exceeded. Please request a new code.',
            details: [
              {
                field: 'code',
                code: 'MAX_ATTEMPTS_EXCEEDED',
                message: 'Attempts exhausted.',
              },
            ],
          });
        }

        // B. Verify candidate code HMAC
        const codeMatches = this.otpCryptoService.verifyTokenHash(
          ch.token_hash,
          ch.id,
          ch.purpose as any,
          ch.generation,
          input.code,
        );

        if (!codeMatches) {
          // Increment attempt count under separate commit so brute-force tracking persists
          const newAttempts = ch.attempt_count + 1;
          await client.query(
            `UPDATE verification_challenges SET attempt_count = $1 WHERE id = $2;`,
            [newAttempts, ch.id],
          );
          await client.query('COMMIT');
          throw new DomainException('VALIDATION_FAILED', {
            message: 'Incorrect verification code. Please try again.',
            details: [
              {
                field: 'code',
                code: 'INVALID_CODE',
                message: 'Code mismatch.',
              },
            ],
          });
        }

        // C. Check user binding & eligibility
        if (!ch.user_id) {
          // Silent challenge: code matches dummy random code (1 in 1M probability), but user_id is null
          await client.query('ROLLBACK');
          throw new DomainException('VALIDATION_FAILED', {
            message: 'Verification failed.',
            details: [
              {
                field: 'code',
                code: 'VERIFICATION_FAILED',
                message: 'Verification failed.',
              },
            ],
          });
        }

        const userRes = await client.query<{
          id: string;
          status: string;
          email_normalized: string | null;
          phone_e164: string | null;
          email_verified_at: string | null;
          phone_verified_at: string | null;
          auth_revision: number;
        }>(
          `SELECT id, status, email_normalized, phone_e164, email_verified_at, phone_verified_at, auth_revision
           FROM users
           WHERE id = $1
           FOR UPDATE;`,
          [ch.user_id],
        );

        const user = userRes.rows[0];
        if (!user || user.status !== 'active') {
          await client.query('ROLLBACK');
          throw new DomainException('VALIDATION_FAILED', {
            message: 'Verification failed.',
            details: [
              {
                field: 'code',
                code: 'ACCOUNT_NOT_ELIGIBLE',
                message: 'Account is not eligible.',
              },
            ],
          });
        }

        // D. Verify target remains verified on user
        const emailMatch =
          user.email_normalized &&
          ch.target_hash ===
            this.otpCryptoService.computeTargetHash(user.email_normalized) &&
          user.email_verified_at !== null;
        const phoneMatch =
          user.phone_e164 &&
          ch.target_hash ===
            this.otpCryptoService.computeTargetHash(user.phone_e164) &&
          user.phone_verified_at !== null;

        if (!emailMatch && !phoneMatch) {
          await client.query('ROLLBACK');
          throw new DomainException('VALIDATION_FAILED', {
            message: 'Verification failed.',
            details: [
              {
                field: 'code',
                code: 'CONTACT_NOT_VERIFIED',
                message: 'Target contact is not verified.',
              },
            ],
          });
        }

        // E. Benchmarked password hashing with bounded concurrency
        const newPasswordHash = await this.passwordHasher.hashPassword(
          input.newPassword,
        );

        // F. Re-verify expiry post-hashing (performance budget guard)
        if (new Date(ch.expires_at) <= new Date()) {
          await client.query('ROLLBACK');
          throw new DomainException('VALIDATION_FAILED', {
            message: 'Verification code has expired during processing.',
            details: [
              { field: 'code', code: 'CODE_EXPIRED', message: 'Code expired.' },
            ],
          });
        }

        // G. Update user: new password hash and increment auth_revision
        await client.query(
          `UPDATE users
           SET password_hash = $1,
               auth_revision = auth_revision + 1,
               updated_at = NOW()
           WHERE id = $2;`,
          [newPasswordHash, user.id],
        );

        // H. Mark challenge consumed
        await client.query(
          `UPDATE verification_challenges
           SET consumed_at = NOW(),
               attempt_count = attempt_count + 1
           WHERE id = $1;`,
          [ch.id],
        );

        // I. Invalidate all other live reset challenges for this user or target
        await client.query(
          `UPDATE verification_challenges
           SET consumed_at = NOW()
           WHERE (user_id = $1 OR target_hash = $2)
             AND purpose = 'password_reset'
             AND id != $3
             AND consumed_at IS NULL;`,
          [user.id, ch.target_hash, ch.id],
        );

        // J. Revoke ALL active sessions across all audiences
        await client.query(
          `UPDATE auth_sessions
           SET revoked_at = NOW()
           WHERE user_id = $1 AND revoked_at IS NULL;`,
          [user.id],
        );

        // K. Record durable audit event
        await client.query(
          `INSERT INTO audit_events (
             id, event_key, actor_user_id, action,
             resource_type, resource_id, metadata, created_at
           ) VALUES (
             gen_random_uuid(), gen_random_uuid(), $1, 'auth.password_reset',
             'user', $1, $2, NOW()
           );`,
          [
            user.id,
            JSON.stringify({ challengeId: ch.id, targetHash: ch.target_hash }),
          ],
        );

        await client.query('COMMIT');
        this.logger.log(
          `Password reset completed successfully for user ${user.id}`,
        );
      } catch (err) {
        try {
          await client.query('ROLLBACK');
        } catch {
          // ignore rollback failure
        }
        throw err;
      } finally {
        client.release();
      }
    } else {
      // In-memory test execution
      const ch = this.memoryChallenges.get(input.challengeId);
      if (!ch || ch.purpose !== 'password_reset') {
        throw new DomainException('VALIDATION_FAILED', {
          message: 'Invalid or expired verification challenge.',
          details: [
            {
              field: 'code',
              code: 'VERIFICATION_FAILED',
              message: 'Verification failed.',
            },
          ],
        });
      }

      if (ch.consumed_at) {
        throw new DomainException('VALIDATION_FAILED', {
          message: 'Verification challenge has already been used.',
          details: [
            {
              field: 'code',
              code: 'ALREADY_CONSUMED',
              message: 'Challenge consumed.',
            },
          ],
        });
      }

      if (ch.expires_at <= new Date()) {
        throw new DomainException('VALIDATION_FAILED', {
          message: 'Verification code has expired. Please request a new one.',
          details: [
            { field: 'code', code: 'CODE_EXPIRED', message: 'Code expired.' },
          ],
        });
      }

      if (ch.attempt_count >= ch.max_attempts) {
        throw new DomainException('VALIDATION_FAILED', {
          message:
            'Maximum verification attempts exceeded. Please request a new code.',
          details: [
            {
              field: 'code',
              code: 'MAX_ATTEMPTS_EXCEEDED',
              message: 'Attempts exhausted.',
            },
          ],
        });
      }

      const codeMatches = this.otpCryptoService.verifyTokenHash(
        ch.token_hash,
        ch.id,
        ch.purpose as any,
        ch.generation,
        input.code,
      );

      if (!codeMatches) {
        ch.attempt_count += 1;
        throw new DomainException('VALIDATION_FAILED', {
          message: 'Incorrect verification code. Please try again.',
          details: [
            { field: 'code', code: 'INVALID_CODE', message: 'Code mismatch.' },
          ],
        });
      }

      if (!ch.user_id) {
        throw new DomainException('VALIDATION_FAILED', {
          message: 'Verification failed.',
          details: [
            {
              field: 'code',
              code: 'VERIFICATION_FAILED',
              message: 'Verification failed.',
            },
          ],
        });
      }

      const user = this.memoryUsers.get(ch.user_id);
      if (!user || user.status !== 'active') {
        throw new DomainException('VALIDATION_FAILED', {
          message: 'Verification failed.',
          details: [
            {
              field: 'code',
              code: 'ACCOUNT_NOT_ELIGIBLE',
              message: 'Account not eligible.',
            },
          ],
        });
      }

      const emailMatch =
        user.email_normalized &&
        ch.target_hash ===
          this.otpCryptoService.computeTargetHash(user.email_normalized) &&
        user.email_verified_at !== null;
      const phoneMatch =
        user.phone_e164 &&
        ch.target_hash ===
          this.otpCryptoService.computeTargetHash(user.phone_e164) &&
        user.phone_verified_at !== null;

      if (!emailMatch && !phoneMatch) {
        throw new DomainException('VALIDATION_FAILED', {
          message: 'Verification failed.',
          details: [
            {
              field: 'code',
              code: 'CONTACT_NOT_VERIFIED',
              message: 'Target contact is not verified.',
            },
          ],
        });
      }

      const newPasswordHash = await this.passwordHasher.hashPassword(
        input.newPassword,
      );

      user.password_hash = newPasswordHash;
      user.auth_revision += 1;
      user.updated_at = new Date();

      ch.consumed_at = new Date();
      ch.attempt_count += 1;

      // Invalidate other live challenges
      for (const other of this.memoryChallenges.values()) {
        if (
          other.id !== ch.id &&
          other.purpose === 'password_reset' &&
          !other.consumed_at &&
          (other.user_id === user.id || other.target_hash === ch.target_hash)
        ) {
          other.consumed_at = new Date();
        }
      }

      // Revoke all sessions
      for (const s of this.memorySessions.values()) {
        if (s.user_id === user.id && !s.revoked_at) {
          s.revoked_at = new Date();
        }
      }

      this.memoryAudit.push({
        action: 'auth.password_reset',
        actor_user_id: user.id,
        created_at: new Date(),
      });
    }
  }

  // Helper methods for seeding test state in offline unit tests
  seedMemoryUser(user: MemoryUser): void {
    this.memoryUsers.set(user.id, user);
  }

  getMemoryUser(id: string): MemoryUser | undefined {
    return this.memoryUsers.get(id);
  }

  seedMemoryChallenge(challenge: MemoryChallenge): void {
    this.memoryChallenges.set(challenge.id, challenge);
  }

  getMemoryChallenge(id: string): MemoryChallenge | undefined {
    return this.memoryChallenges.get(id);
  }

  seedMemorySession(session: MemorySession): void {
    this.memorySessions.set(session.id, session);
  }

  getMemorySession(id: string): MemorySession | undefined {
    return this.memorySessions.get(id);
  }

  getMemoryAudit(): Array<Record<string, unknown>> {
    return this.memoryAudit;
  }
}
