import { Injectable, Logger } from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import { DatabaseService } from '../../platform/database/database.service.js';
import { DomainException } from '../../platform/errors/domain-exception.js';
import { PasswordHasherService } from '../password/password-hasher.service.js';
import { OtpCryptoService } from '../otp/otp-crypto.service.js';
import { OtpDeliveryService } from '../otp/otp-delivery.service.js';
import { AuthSessionService } from '../session/auth-session.service.js';
import { DurableThrottlerService } from '../throttling/durable-throttler.service.js';
import { CANONICAL_THROTTLE_POLICIES } from '../throttling/throttler.types.js';
import type { TokenPair } from '../token/token.types.js';
import type { AuthContextResponse } from '../login/password-login.service.js';
import {
  CURRENT_TERMS_VERSION,
  type RegistrationInput,
  type RegistrationChallengeResponse,
  type RegistrationVerifyInput,
} from './registration.types.js';

interface MemoryUser {
  id: string;
  email_normalized: string | null;
  phone_e164: string | null;
  password_hash: string;
  email_verified_at: Date | null;
  phone_verified_at: Date | null;
  status: 'pending_registration' | 'active' | 'disabled' | 'anonymized';
  auth_revision: number;
  last_login_at: Date | null;
}

interface MemoryCustomerProfile {
  id: string;
  user_id: string;
  display_name: string;
  locale: string;
}

@Injectable()
export class CustomerRegistrationService {
  private readonly logger = new Logger(CustomerRegistrationService.name);

  // In-memory store for offline/unit tests
  private readonly memoryUsers = new Map<string, MemoryUser>();
  private readonly memoryProfiles = new Map<string, MemoryCustomerProfile>();

  constructor(
    private readonly databaseService: DatabaseService,
    private readonly otpCryptoService: OtpCryptoService,
    private readonly otpDeliveryService: OtpDeliveryService,
    private readonly passwordHasher: PasswordHasherService,
    private readonly authSessionService: AuthSessionService,
    private readonly throttlerService: DurableThrottlerService,
  ) {}

  /**
   * Starts a customer registration challenge conforming to:
   * - API SPECIFICATION.md § 3.3 (POST /auth/customer/registrations)
   * - TECHNICAL SPECIFICATION.md § 8.1
   * - Generic challenge response shape whether an account exists or not
   * - Durable rate limiting on contact and network
   * - Overwrite protection for active accounts
   */
  async startRegistration(
    input: RegistrationInput,
    clientIp: string = '127.0.0.1',
  ): Promise<RegistrationChallengeResponse> {
    const normalizedTarget = this.otpCryptoService.normalizeTarget(
      input.contact.value,
      input.contact.channel,
    );
    const targetHash =
      this.otpCryptoService.computeTargetHash(normalizedTarget);

    // 1. Durable abuse throttling checks
    await this.throttlerService.assertAllowed(
      'registration.contact',
      targetHash,
      CANONICAL_THROTTLE_POLICIES.REGISTRATION_CONTACT,
    );
    await this.throttlerService.assertAllowed(
      'registration.network',
      clientIp,
      CANONICAL_THROTTLE_POLICIES.REGISTRATION_NETWORK,
    );

    // 2. Check existing user state
    let existingUser: {
      id: string;
      status: string;
      password_hash: string;
    } | null = null;

    if (this.databaseService.isConfigured()) {
      const userRes = await this.databaseService.query<{
        id: string;
        status: string;
        password_hash: string;
      }>(
        `
        SELECT id, status, password_hash
        FROM users
        WHERE (email_normalized IS NOT NULL AND email_normalized = $1)
           OR (phone_e164 IS NOT NULL AND phone_e164 = $1);
        `,
        [normalizedTarget],
      );
      if (userRes.rows.length > 0) {
        existingUser = userRes.rows[0];
      }
    } else {
      for (const u of this.memoryUsers.values()) {
        if (
          (input.contact.channel === 'email' &&
            u.email_normalized === normalizedTarget) ||
          (input.contact.channel === 'sms' && u.phone_e164 === normalizedTarget)
        ) {
          existingUser = {
            id: u.id,
            status: u.status,
            password_hash: u.password_hash,
          };
          break;
        }
      }
    }

    // CASE A: Active account exists -> Anti-enumeration generic 202 response
    // Do NOT alter password, status, or send OTP to avoid overwriting or notifying
    if (existingUser && existingUser.status === 'active') {
      this.logger.log(
        `Registration attempted for already active contact (${this.otpCryptoService.maskTarget(normalizedTarget)}). Returning generic 202 without delivery.`,
      );
      return {
        challengeId: randomUUID(),
        expiresAt: new Date(Date.now() + 5 * 60 * 1000).toISOString(),
        resendAfterSeconds: 60,
        deliveryState: 'accepted',
      };
    }

    // Hash the password using benchmarked scrypt
    const passwordHash = await this.passwordHasher.hashPassword(input.password);

    // CASE B: Pending registration exists -> Update password and re-issue challenge
    if (existingUser && existingUser.status === 'pending_registration') {
      // Check 60-second cooldown on active challenges
      if (this.databaseService.isConfigured()) {
        const activeChRes = await this.databaseService.query<{
          id: string;
          last_sent_at: string | Date | null;
        }>(
          `
          SELECT id, last_sent_at
          FROM verification_challenges
          WHERE target_hash = $1
            AND purpose = 'registration'
            AND consumed_at IS NULL
            AND expires_at > NOW()
          ORDER BY created_at DESC
          LIMIT 1;
          `,
          [targetHash],
        );

        if (activeChRes.rows.length > 0 && activeChRes.rows[0].last_sent_at) {
          const elapsedSec =
            (Date.now() -
              new Date(activeChRes.rows[0].last_sent_at).getTime()) /
            1000;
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

        // Update pending user password
        await this.databaseService.query(
          `
          UPDATE users
          SET password_hash = $1, updated_at = NOW()
          WHERE id = $2;
          `,
          [passwordHash, existingUser.id],
        );

        // Update or insert customer profile
        await this.databaseService.query(
          `
          INSERT INTO customer_profiles (
            id, user_id, display_name, locale, preferences, updated_at, created_at
          ) VALUES (
            gen_random_uuid(), $1, $2, $3, '{}'::jsonb, NOW(), NOW()
          )
          ON CONFLICT (user_id) DO UPDATE
          SET display_name = EXCLUDED.display_name,
              locale = EXCLUDED.locale,
              updated_at = NOW();
          `,
          [existingUser.id, input.displayName, input.locale || 'en'],
        );
      } else {
        const memUser = this.memoryUsers.get(existingUser.id);
        if (memUser) {
          memUser.password_hash = passwordHash;
        }
        this.memoryProfiles.set(existingUser.id, {
          id: randomUUID(),
          user_id: existingUser.id,
          display_name: input.displayName,
          locale: input.locale || 'en',
        });
      }

      const challenge = await this.otpDeliveryService.createChallenge({
        purpose: 'registration',
        channel: input.contact.channel,
        target: normalizedTarget,
        userId: existingUser.id,
        clientIp,
        locale: input.locale === 'bn' ? 'bn' : 'en',
      });

      return {
        challengeId: challenge.challengeId,
        expiresAt: challenge.expiresAt,
        resendAfterSeconds: challenge.resendAfterSeconds,
        deliveryState: 'accepted',
      };
    }

    // CASE C: Brand new account -> Create pending user and create challenge
    const newUserId = randomUUID();

    if (this.databaseService.isConfigured()) {
      const emailVal =
        input.contact.channel === 'email' ? normalizedTarget : null;
      const phoneVal =
        input.contact.channel === 'sms' ? normalizedTarget : null;

      await this.databaseService.query(
        `
        INSERT INTO users (
          id, email_normalized, phone_e164, password_hash,
          status, auth_revision, updated_at, created_at
        ) VALUES (
          $1, $2, $3, $4, 'pending_registration', 1, NOW(), NOW()
        );
        `,
        [newUserId, emailVal, phoneVal, passwordHash],
      );

      await this.databaseService.query(
        `
        INSERT INTO customer_profiles (
          id, user_id, display_name, locale, preferences, updated_at, created_at
        ) VALUES (
          gen_random_uuid(), $1, $2, $3, '{}'::jsonb, NOW(), NOW()
        );
        `,
        [newUserId, input.displayName, input.locale || 'en'],
      );
    } else {
      this.memoryUsers.set(newUserId, {
        id: newUserId,
        email_normalized:
          input.contact.channel === 'email' ? normalizedTarget : null,
        phone_e164: input.contact.channel === 'sms' ? normalizedTarget : null,
        password_hash: passwordHash,
        email_verified_at: null,
        phone_verified_at: null,
        status: 'pending_registration',
        auth_revision: 1,
        last_login_at: null,
      });
      this.memoryProfiles.set(newUserId, {
        id: randomUUID(),
        user_id: newUserId,
        display_name: input.displayName,
        locale: input.locale || 'en',
      });
    }

    const challenge = await this.otpDeliveryService.createChallenge({
      purpose: 'registration',
      channel: input.contact.channel,
      target: normalizedTarget,
      userId: newUserId,
      clientIp,
      locale: input.locale === 'bn' ? 'bn' : 'en',
    });

    return {
      challengeId: challenge.challengeId,
      expiresAt: challenge.expiresAt,
      resendAfterSeconds: challenge.resendAfterSeconds,
      deliveryState: 'accepted',
    };
  }

  /**
   * Resends a registration code conforming to:
   * - API SPECIFICATION.md § 3.3 (POST /auth/customer/registrations/{challengeId}/resend)
   * - 60-second cooldown on last_sent_at
   * - Invalidation of prior generation
   */
  async resendRegistrationCode(
    challengeId: string,
    clientIp: string = '127.0.0.1',
  ): Promise<RegistrationChallengeResponse> {
    if (this.databaseService.isConfigured()) {
      const chRes = await this.databaseService.query<{
        id: string;
        purpose: string;
        consumed_at: string | Date | null;
      }>(
        `
        SELECT id, purpose, consumed_at
        FROM verification_challenges
        WHERE id = $1;
        `,
        [challengeId],
      );

      if (chRes.rows.length === 0 || chRes.rows[0].purpose !== 'registration') {
        throw new DomainException('NOT_FOUND', {
          message: 'Verification challenge not found.',
        });
      }

      if (chRes.rows[0].consumed_at) {
        throw new DomainException('INVALID_TRANSITION', {
          message: 'Challenge has already been verified and consumed.',
        });
      }
    }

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
   * Atomically verifies candidate OTP, activates pending customer, stamps selected contact,
   * records terms acceptance, and creates initial auth session.
   *
   * Reuses IAM-006 session issuance.
   * Issues tokens only post-commit.
   */
  async verifyAndActivate(
    challengeId: string,
    input: RegistrationVerifyInput,
    clientIp: string = '127.0.0.1',
  ): Promise<{ tokens: TokenPair; authContext: AuthContextResponse }> {
    // 1. Verify terms acceptance
    if (input.acceptedTermsVersion !== CURRENT_TERMS_VERSION) {
      throw new DomainException('VALIDATION_FAILED', {
        message: 'Accepted terms version does not match current active policy.',
        details: [
          {
            field: 'acceptedTermsVersion',
            code: 'TERMS_VERSION_MISMATCH',
            message: `Expected current terms version '${CURRENT_TERMS_VERSION}'`,
          },
        ],
      });
    }

    if (this.databaseService.isConfigured()) {
      const client = await this.databaseService.getClient();
      try {
        await client.query('BEGIN');

        // A. Acquire pessimistic lock on verification_challenges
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
          `
          SELECT id, user_id, purpose, target_hash, token_hash,
                 attempt_count, max_attempts, expires_at, consumed_at, generation
          FROM verification_challenges
          WHERE id = $1
          FOR UPDATE;
          `,
          [challengeId],
        );

        const challenge = chRes.rows[0];
        if (!challenge || challenge.purpose !== 'registration') {
          await client.query('ROLLBACK');
          throw new DomainException('VALIDATION_FAILED', {
            message: 'Invalid verification challenge.',
            details: [
              {
                field: 'code',
                code: 'INVALID_CODE',
                message: 'Verification failed.',
              },
            ],
          });
        }

        if (challenge.consumed_at) {
          await client.query('ROLLBACK');
          throw new DomainException('VALIDATION_FAILED', {
            message: 'Verification challenge has already been consumed.',
            details: [
              {
                field: 'code',
                code: 'ALREADY_CONSUMED',
                message: 'Challenge already consumed.',
              },
            ],
          });
        }

        const now = new Date();
        if (new Date(challenge.expires_at) <= now) {
          await client.query('ROLLBACK');
          throw new DomainException('VALIDATION_FAILED', {
            message: 'Verification code has expired. Please request a new one.',
            details: [
              {
                field: 'code',
                code: 'CODE_EXPIRED',
                message: 'Code expired.',
              },
            ],
          });
        }

        if (challenge.attempt_count >= challenge.max_attempts) {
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

        const matches = this.otpCryptoService.verifyTokenHash(
          challenge.token_hash,
          challenge.id,
          challenge.purpose as any,
          challenge.generation,
          input.code,
        );

        const newAttempts = challenge.attempt_count + 1;

        if (!matches) {
          // Increment attempt count under committed write to prevent brute-force rollback
          await client.query(
            `UPDATE verification_challenges SET attempt_count = $1 WHERE id = $2;`,
            [newAttempts, challenge.id],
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

        // B. Mark challenge consumed
        await client.query(
          `
          UPDATE verification_challenges
          SET consumed_at = NOW(),
              attempt_count = $1
          WHERE id = $2;
          `,
          [newAttempts, challenge.id],
        );

        if (!challenge.user_id) {
          await client.query('ROLLBACK');
          throw new DomainException('VALIDATION_FAILED', {
            message: 'Challenge is not associated with a user.',
            details: [
              { field: 'code', code: 'NO_USER', message: 'User not found.' },
            ],
          });
        }

        // C. Lock user row
        const userRes = await client.query<{
          id: string;
          email_normalized: string | null;
          phone_e164: string | null;
          status: string;
          auth_revision: string | number;
        }>(
          `
          SELECT id, email_normalized, phone_e164, status, auth_revision
          FROM users
          WHERE id = $1
          FOR UPDATE;
          `,
          [challenge.user_id],
        );

        const user = userRes.rows[0];
        if (!user) {
          await client.query('ROLLBACK');
          throw new DomainException('VALIDATION_FAILED', {
            message: 'User associated with challenge was not found.',
            details: [
              {
                field: 'code',
                code: 'USER_NOT_FOUND',
                message: 'User not found.',
              },
            ],
          });
        }

        if (user.status === 'active') {
          await client.query('ROLLBACK');
          throw new DomainException('VALIDATION_FAILED', {
            message: 'Account has already been activated.',
            details: [
              {
                field: 'code',
                code: 'ALREADY_ACTIVATED',
                message: 'User already active.',
              },
            ],
          });
        }

        // D. Atomically activate user and verify ONLY the selected contact channel
        await client.query(
          `
          UPDATE users
          SET status = 'active',
              email_verified_at = (CASE WHEN email_normalized IS NOT NULL THEN NOW() ELSE NULL END),
              phone_verified_at = (CASE WHEN phone_e164 IS NOT NULL THEN NOW() ELSE NULL END),
              updated_at = NOW()
          WHERE id = $1;
          `,
          [user.id],
        );

        // E. Fetch customer profile
        const profileRes = await client.query<{
          id: string;
          display_name: string;
          locale: string;
        }>(
          `
          SELECT id, display_name, locale
          FROM customer_profiles
          WHERE user_id = $1;
          `,
          [user.id],
        );

        const displayName = profileRes.rows[0]?.display_name || 'Customer';
        const locale = profileRes.rows[0]?.locale || 'en';

        // F. Record terms acceptance in consent_events
        await client.query(
          `
          INSERT INTO consent_events (
            id, user_id, anonymous_subject_hash, purpose, decision, policy_version, occurred_at, source, created_at
          ) VALUES (
            gen_random_uuid(), $1, NULL, 'terms_and_conditions', 'grant', $2, NOW(), 'customer_registration', NOW()
          );
          `,
          [user.id, input.acceptedTermsVersion],
        );

        // G. Record transactional audit event
        await client.query(
          `
          INSERT INTO audit_events (
            id, occurred_at, action, actor_type, actor_id, subject_type, subject_id, correlation_id, metadata
          ) VALUES (
            gen_random_uuid(), NOW(), 'auth.registration_completed', 'user', $1, 'user', $1, gen_random_uuid(), $2
          );
          `,
          [
            user.id,
            JSON.stringify({
              acceptedTermsVersion: input.acceptedTermsVersion,
              channel: user.email_normalized ? 'email' : 'sms',
              clientIp,
            }),
          ],
        );

        // H. Create durable auth session and token pair (reusing IAM-006 session issuance)
        const { pair, sessionId } =
          await this.authSessionService.createSessionAndTokens(client, {
            userId: user.id,
            audience: 'customer',
            authRevision: Number(user.auth_revision),
          });

        await client.query('COMMIT');

        // Reset throttle limit on success
        await this.throttlerService.reset(
          'registration.contact',
          challenge.target_hash,
        );

        const authContext: AuthContextResponse = {
          user: {
            id: user.id,
            displayName,
            locale,
          },
          audience: 'customer',
          session: {
            id: sessionId,
            accessExpiresAt: new Date(Date.now() + 15 * 60 * 1000),
            absoluteExpiresAt: new Date(Date.now() + 7 * 24 * 60 * 60 * 1000),
          },
        };

        return { tokens: pair, authContext };
      } catch (err) {
        try {
          await client.query('ROLLBACK');
        } catch {
          // ignore
        }
        throw err;
      } finally {
        client.release();
      }
    }

    // Memory fallback for offline test harness
    const verifyRes = await this.otpDeliveryService.verifyChallenge({
      challengeId,
      code: input.code,
      purpose: 'registration',
    });

    const user = this.memoryUsers.get(verifyRes.userId || '');
    if (!user) {
      throw new DomainException('VALIDATION_FAILED', {
        message: 'User associated with challenge was not found.',
      });
    }

    if (user.status === 'active') {
      throw new DomainException('VALIDATION_FAILED', {
        message: 'Account has already been activated.',
        details: [
          {
            field: 'code',
            code: 'ALREADY_ACTIVATED',
            message: 'User already active.',
          },
        ],
      });
    }

    user.status = 'active';
    if (user.email_normalized) user.email_verified_at = new Date();
    if (user.phone_e164) user.phone_verified_at = new Date();

    const profile = this.memoryProfiles.get(user.id);
    const displayName = profile?.display_name || 'Customer';
    const locale = profile?.locale || 'en';

    const dummyClient = { query: async () => ({ rows: [] }) };
    const { pair, sessionId } =
      await this.authSessionService.createSessionAndTokens(dummyClient, {
        userId: user.id,
        audience: 'customer',
        authRevision: user.auth_revision,
      });

    const authContext: AuthContextResponse = {
      user: {
        id: user.id,
        displayName,
        locale,
      },
      audience: 'customer',
      session: {
        id: sessionId,
        accessExpiresAt: new Date(Date.now() + 15 * 60 * 1000),
        absoluteExpiresAt: new Date(Date.now() + 7 * 24 * 60 * 60 * 1000),
      },
    };

    return { tokens: pair, authContext };
  }
}
