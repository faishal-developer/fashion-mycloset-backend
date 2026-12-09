import { Injectable, Logger } from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import { DatabaseService } from '../../platform/database/database.service.js';
import { UnitOfWorkService } from '../../platform/command/unit-of-work.service.js';
import { DomainException } from '../../platform/errors/domain-exception.js';
import { DurableThrottlerService } from '../throttling/durable-throttler.service.js';
import { CANONICAL_THROTTLE_POLICIES } from '../throttling/throttler.types.js';
import { OtpCryptoService } from './otp-crypto.service.js';
import type {
  CreateChallengeInput,
  ChallengeChallengeResponse,
  VerifyChallengeInput,
  VerifyChallengeResult,
  VerificationChallengeRecord,
  VerificationPurpose,
} from './otp.types.js';

@Injectable()
export class OtpDeliveryService {
  private readonly logger = new Logger(OtpDeliveryService.name);

  // In-memory fallback for offline testing
  private readonly memoryChallenges = new Map<
    string,
    VerificationChallengeRecord
  >();

  constructor(
    private readonly databaseService: DatabaseService,
    private readonly unitOfWorkService: UnitOfWorkService,
    private readonly otpCryptoService: OtpCryptoService,
    private readonly throttlerService: DurableThrottlerService,
  ) {}

  /**
   * Creates a new verification challenge, computes token HMAC and encrypted delivery payload,
   * enforces durable abuse limits, and enqueues an outbox event.
   */
  async createChallenge(
    input: CreateChallengeInput,
  ): Promise<ChallengeChallengeResponse> {
    const normalizedTarget = this.otpCryptoService.normalizeTarget(
      input.target,
      input.channel,
    );
    const clientIp = input.clientIp ?? '127.0.0.1';

    // 1. Durable abuse throttling checks
    await this.applyThrottleLimits(input.purpose, normalizedTarget, clientIp);

    const targetHash =
      this.otpCryptoService.computeTargetHash(normalizedTarget);

    // 2. Cooldown check against active challenges
    await this.assertCooldown(targetHash, input.purpose);

    // 3. Cryptographic token and payload generation
    const challengeId = randomUUID();
    const numericCode = this.otpCryptoService.generateNumericCode();
    const tokenHash = this.otpCryptoService.computeTokenHash(
      challengeId,
      input.purpose,
      1,
      numericCode,
    );

    const expiresAt = new Date(Date.now() + 5 * 60 * 1000); // 5 minutes
    const encryptedDestination =
      this.otpCryptoService.encrypt(normalizedTarget);
    const encryptedCode = this.otpCryptoService.encrypt(numericCode);
    const destinationBytea =
      this.otpCryptoService.encryptToBytea(normalizedTarget);
    const templateKey =
      input.purpose === 'registration'
        ? 'customer_registration_otp'
        : 'password_reset_otp';
    const deduplicationKey = `otp:${challengeId}:1`;

    if (this.databaseService.isConfigured()) {
      await this.unitOfWorkService.execute(async (ctx) => {
        // A. Insert verification_challenges
        await ctx.client.query(
          `INSERT INTO verification_challenges (
             id, user_id, purpose, target_hash, token_hash,
             attempt_count, max_attempts, expires_at, created_at, generation, last_sent_at
           ) VALUES ($1, $2, $3, $4, $5, 0, 5, $6, NOW(), 1, NOW());`,
          [
            challengeId,
            input.userId ?? null,
            input.purpose,
            targetHash,
            tokenHash,
            expiresAt.toISOString(),
          ],
        );

        // B. Insert notifications record with deduplication_key and destination ciphertext
        await ctx.client.query(
          `INSERT INTO notifications (
             id, customer_id, channel, purpose, destination_ciphertext,
             deduplication_key, template_key, template_data, status, updated_at, created_at
           ) VALUES (
             gen_random_uuid(), NULL, $1, 'transactional', $2,
             $3, $4, $5, 'queued', NOW(), NOW()
           );`,
          [
            input.channel,
            destinationBytea,
            deduplicationKey,
            templateKey,
            JSON.stringify({
              challengeId,
              purpose: input.purpose,
              generation: 1,
            }),
          ],
        );

        // C. Record transactional outbox event
        ctx.recordOutbox({
          eventKey: randomUUID(),
          topic: 'notification.otp',
          aggregateType: 'verification_challenge',
          aggregateIdentity: challengeId,
          payload: {
            challengeId,
            purpose: input.purpose,
            generation: 1,
            channel: input.channel,
            destinationEnvelope: encryptedDestination,
            codeEnvelope: encryptedCode,
            locale: input.locale ?? 'bn',
            templateKey,
            createdAt: new Date().toISOString(),
          },
        });
      });
    } else {
      // Memory fallback for offline tests
      const memoryRecord: VerificationChallengeRecord = {
        id: challengeId,
        userId: input.userId ?? null,
        purpose: input.purpose,
        targetHash,
        tokenHash,
        attemptCount: 0,
        maxAttempts: 5,
        expiresAt,
        consumedAt: null,
        createdAt: new Date(),
        generation: 1,
        lastSentAt: new Date(),
      };
      this.memoryChallenges.set(challengeId, memoryRecord);
    }

    this.logger.log(
      `Created verification challenge ${challengeId} (purpose: ${input.purpose}, target: ${this.otpCryptoService.maskTarget(normalizedTarget)})`,
    );

    return {
      challengeId,
      expiresAt: expiresAt.toISOString(),
      resendAfterSeconds: 60,
      deliveryState: 'accepted',
    };
  }

  /**
   * Resends an existing challenge by atomically incrementing the generation,
   * invalidating previous generation codes, and queueing a new outbox delivery.
   */
  async resendChallenge(
    challengeId: string,
    clientIp?: string,
  ): Promise<ChallengeChallengeResponse> {
    const record = await this.getChallengeById(challengeId);
    if (!record) {
      throw new DomainException('NOT_FOUND', {
        message: 'Verification challenge not found.',
      });
    }

    if (record.consumedAt) {
      throw new DomainException('INVALID_TRANSITION', {
        message: 'Challenge has already been verified and consumed.',
      });
    }

    // Enforce 60-second cooldown
    if (record.lastSentAt) {
      const elapsedSec =
        (Date.now() - new Date(record.lastSentAt).getTime()) / 1000;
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
    await this.applyThrottleLimits(
      record.purpose,
      record.targetHash,
      clientIp ?? '127.0.0.1',
    );

    const nextGeneration = record.generation + 1;
    const newNumericCode = this.otpCryptoService.generateNumericCode();
    const newTokenHash = this.otpCryptoService.computeTokenHash(
      challengeId,
      record.purpose,
      nextGeneration,
      newNumericCode,
    );
    const newExpiresAt = new Date(Date.now() + 5 * 60 * 1000);
    const newEncryptedCode = this.otpCryptoService.encrypt(newNumericCode);
    const deduplicationKey = `otp:${challengeId}:${nextGeneration}`;
    const templateKey =
      record.purpose === 'registration'
        ? 'customer_registration_otp'
        : 'password_reset_otp';

    if (this.databaseService.isConfigured()) {
      await this.unitOfWorkService.execute(async (ctx) => {
        // A. Update verification_challenges atomically
        await ctx.client.query(
          `UPDATE verification_challenges
           SET generation = $1,
               token_hash = $2,
               attempt_count = 0,
               expires_at = $3,
               last_sent_at = NOW()
           WHERE id = $4 AND consumed_at IS NULL;`,
          [
            nextGeneration,
            newTokenHash,
            newExpiresAt.toISOString(),
            challengeId,
          ],
        );

        // B. Fetch previous notifications row to re-encrypt destination
        const notifRes = await ctx.client.query<{
          destination_ciphertext: Buffer;
          channel: string;
        }>(
          `SELECT destination_ciphertext, channel
           FROM notifications
           WHERE deduplication_key LIKE $1
           LIMIT 1;`,
          [`otp:${challengeId}:%`],
        );

        const destBytea = notifRes.rows[0]?.destination_ciphertext;
        const channel = (notifRes.rows[0]?.channel as 'sms' | 'email') ?? 'sms';
        let plainDest = '';
        let encDestEnvelope = this.otpCryptoService.encrypt('unknown');

        if (destBytea) {
          try {
            plainDest = this.otpCryptoService.decryptFromBytea(destBytea);
            encDestEnvelope = this.otpCryptoService.encrypt(plainDest);
          } catch {
            // fallback
          }
        }

        // C. Insert new notification row
        if (destBytea) {
          await ctx.client.query(
            `INSERT INTO notifications (
               id, customer_id, channel, purpose, destination_ciphertext,
               deduplication_key, template_key, template_data, status, updated_at, created_at
             ) VALUES (
               gen_random_uuid(), NULL, $1, 'transactional', $2,
               $3, $4, $5, 'queued', NOW(), NOW()
             );`,
            [
              channel,
              destBytea,
              deduplicationKey,
              templateKey,
              JSON.stringify({
                challengeId,
                purpose: record.purpose,
                generation: nextGeneration,
              }),
            ],
          );
        }

        // D. Record new outbox event
        ctx.recordOutbox({
          eventKey: randomUUID(),
          topic: 'notification.otp',
          aggregateType: 'verification_challenge',
          aggregateIdentity: challengeId,
          payload: {
            challengeId,
            purpose: record.purpose,
            generation: nextGeneration,
            channel,
            destinationEnvelope: encDestEnvelope,
            codeEnvelope: newEncryptedCode,
            locale: 'bn',
            templateKey,
            createdAt: new Date().toISOString(),
          },
        });
      });
    } else {
      record.generation = nextGeneration;
      record.tokenHash = newTokenHash;
      record.attemptCount = 0;
      record.expiresAt = newExpiresAt;
      record.lastSentAt = new Date();
    }

    this.logger.log(
      `Resent verification challenge ${challengeId} (new generation: ${nextGeneration})`,
    );

    return {
      challengeId,
      expiresAt: newExpiresAt.toISOString(),
      resendAfterSeconds: 60,
      deliveryState: 'accepted',
    };
  }

  /**
   * Verifies a candidate code against the challenge under an atomic lock.
   */
  async verifyChallenge(
    input: VerifyChallengeInput,
  ): Promise<VerifyChallengeResult> {
    if (this.databaseService.isConfigured()) {
      const client = await this.databaseService.getClient();
      try {
        await client.query('BEGIN');

        const res = await client.query<{
          id: string;
          user_id: string | null;
          purpose: VerificationPurpose;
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

        const row = res.rows[0];
        if (!row) {
          await client.query('ROLLBACK');
          throw new DomainException('VALIDATION_FAILED', {
            message: 'Invalid or expired verification challenge.',
            details: [
              {
                field: 'code',
                code: 'INVALID_CODE',
                message: 'Verification failed.',
              },
            ],
          });
        }

        if (row.consumed_at) {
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

        if (row.purpose !== input.purpose) {
          await client.query('ROLLBACK');
          throw new DomainException('VALIDATION_FAILED', {
            message: 'Challenge purpose mismatch.',
          });
        }

        const now = new Date();
        if (new Date(row.expires_at) <= now) {
          await client.query('ROLLBACK');
          throw new DomainException('VALIDATION_FAILED', {
            message: 'Verification code has expired. Please request a new one.',
            details: [
              { field: 'code', code: 'CODE_EXPIRED', message: 'Code expired.' },
            ],
          });
        }

        if (row.attempt_count >= row.max_attempts) {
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

        const newAttempts = row.attempt_count + 1;
        const matches = this.otpCryptoService.verifyTokenHash(
          row.token_hash,
          row.id,
          row.purpose,
          row.generation,
          input.code,
        );

        if (!matches) {
          await client.query(
            `UPDATE verification_challenges SET attempt_count = $1 WHERE id = $2;`,
            [newAttempts, row.id],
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

        // Successfully verified: mark consumed
        await client.query(
          `UPDATE verification_challenges
           SET consumed_at = NOW(),
               attempt_count = $1
           WHERE id = $2;`,
          [newAttempts, row.id],
        );
        await client.query('COMMIT');

        return {
          verified: true,
          challengeId: row.id,
          userId: row.user_id,
          targetHash: row.target_hash,
        };
      } catch (err) {
        try {
          await client.query('ROLLBACK');
        } catch {
          // ignore rollback failure if already closed
        }
        throw err;
      } finally {
        client.release();
      }
    }

    // Memory fallback
    const record = this.memoryChallenges.get(input.challengeId);
    if (!record) {
      throw new DomainException('VALIDATION_FAILED', {
        message: 'Invalid verification challenge.',
      });
    }

    if (record.consumedAt) {
      throw new DomainException('VALIDATION_FAILED', {
        message: 'Challenge already consumed.',
      });
    }

    if (new Date(record.expiresAt) <= new Date()) {
      throw new DomainException('VALIDATION_FAILED', {
        message: 'Verification code has expired.',
      });
    }

    if (record.attemptCount >= record.maxAttempts) {
      throw new DomainException('VALIDATION_FAILED', {
        message: 'Maximum attempts exceeded.',
      });
    }

    record.attemptCount++;
    const matches = this.otpCryptoService.verifyTokenHash(
      record.tokenHash,
      record.id,
      record.purpose,
      record.generation,
      input.code,
    );

    if (!matches) {
      throw new DomainException('VALIDATION_FAILED', {
        message: 'Incorrect verification code.',
      });
    }

    record.consumedAt = new Date();
    return {
      verified: true,
      challengeId: record.id,
      userId: record.userId,
      targetHash: record.targetHash,
    };
  }

  // Internal helpers
  private async applyThrottleLimits(
    purpose: VerificationPurpose,
    target: string,
    clientIp: string,
  ): Promise<void> {
    if (purpose === 'registration') {
      const contactPolicy = CANONICAL_THROTTLE_POLICIES.REGISTRATION_CONTACT;
      const networkPolicy = CANONICAL_THROTTLE_POLICIES.REGISTRATION_NETWORK;
      await this.throttlerService.assertAllowed(
        contactPolicy.scope,
        target,
        contactPolicy,
      );
      await this.throttlerService.assertAllowed(
        networkPolicy.scope,
        clientIp,
        networkPolicy,
      );
    } else {
      const identPolicy = CANONICAL_THROTTLE_POLICIES.PASSWORD_RESET_IDENTIFIER;
      const networkPolicy = CANONICAL_THROTTLE_POLICIES.PASSWORD_RESET_NETWORK;
      await this.throttlerService.assertAllowed(
        identPolicy.scope,
        target,
        identPolicy,
      );
      await this.throttlerService.assertAllowed(
        networkPolicy.scope,
        clientIp,
        networkPolicy,
      );
    }
  }

  private async assertCooldown(
    targetHash: string,
    purpose: VerificationPurpose,
  ): Promise<void> {
    if (this.databaseService.isConfigured()) {
      const res = await this.databaseService.query<{ last_sent_at: string }>(
        `SELECT last_sent_at
         FROM verification_challenges
         WHERE target_hash = $1 AND purpose = $2 AND consumed_at IS NULL AND expires_at > NOW()
         ORDER BY created_at DESC
         LIMIT 1;`,
        [targetHash, purpose],
      );

      const lastSent = res.rows[0]?.last_sent_at;
      if (lastSent) {
        const elapsedSec = (Date.now() - new Date(lastSent).getTime()) / 1000;
        if (elapsedSec < 60) {
          const waitSec = Math.ceil(60 - elapsedSec);
          throw new DomainException('RATE_LIMITED', {
            message: `Please wait ${waitSec} seconds before requesting another code.`,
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
    }
  }

  private async getChallengeById(
    challengeId: string,
  ): Promise<VerificationChallengeRecord | undefined> {
    if (this.databaseService.isConfigured()) {
      const res = await this.databaseService.query<{
        id: string;
        user_id: string | null;
        purpose: VerificationPurpose;
        target_hash: string;
        token_hash: string;
        attempt_count: number;
        max_attempts: number;
        expires_at: string;
        consumed_at: string | null;
        created_at: string;
        generation: number;
        last_sent_at: string | null;
      }>(
        `SELECT id, user_id, purpose, target_hash, token_hash,
                attempt_count, max_attempts, expires_at, consumed_at,
                created_at, generation, last_sent_at
         FROM verification_challenges
         WHERE id = $1;`,
        [challengeId],
      );

      const r = res.rows[0];
      if (!r) return undefined;

      return {
        id: r.id,
        userId: r.user_id,
        purpose: r.purpose,
        targetHash: r.target_hash,
        tokenHash: r.token_hash,
        attemptCount: r.attempt_count,
        maxAttempts: r.max_attempts,
        expiresAt: new Date(r.expires_at),
        consumedAt: r.consumed_at ? new Date(r.consumed_at) : null,
        createdAt: new Date(r.created_at),
        generation: r.generation,
        lastSentAt: r.last_sent_at ? new Date(r.last_sent_at) : null,
      };
    }

    return this.memoryChallenges.get(challengeId);
  }
}
