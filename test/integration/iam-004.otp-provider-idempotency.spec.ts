import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { Test, TestingModule } from '@nestjs/testing';
import { randomUUID } from 'node:crypto';
import { AppModule } from '../../src/app.module.js';
import { DatabaseService } from '../../src/modules/platform/database/database.service.js';
import { OtpCryptoService } from '../../src/modules/identity/otp/otp-crypto.service.js';
import { MockSandboxOtpProvider } from '../../src/modules/identity/otp/providers/mock-sandbox-otp.provider.js';
import { OtpOutboxHandler } from '../../src/modules/identity/otp/otp-outbox.handler.js';
import type { OutboxRecord } from '../../src/modules/operations/outbox/outbox.types.js';

describe('IAM-004: OTP Provider Idempotency & Lifecycle Integration Tests', () => {
  let moduleRef: TestingModule;
  let dbService: DatabaseService;
  let cryptoService: OtpCryptoService;
  let sandboxProvider: MockSandboxOtpProvider;
  let outboxHandler: OtpOutboxHandler;

  beforeEach(async () => {
    moduleRef = await Test.createTestingModule({
      imports: [AppModule],
    }).compile();

    dbService = moduleRef.get(DatabaseService);
    cryptoService = moduleRef.get(OtpCryptoService);
    sandboxProvider = moduleRef.get(MockSandboxOtpProvider);
    outboxHandler = moduleRef.get(OtpOutboxHandler);

    sandboxProvider.clear();
  });

  afterEach(async () => {
    sandboxProvider.clear();
    await moduleRef.close();
  });

  function createMockOutboxRecord(
    payload: Record<string, unknown>,
  ): OutboxRecord {
    const challengeIdStr =
      typeof payload.challengeId === 'string'
        ? payload.challengeId
        : randomUUID();

    return {
      id: randomUUID(),
      eventKey: randomUUID(),
      topic: 'notification.otp',
      aggregateType: 'verification_challenge',
      aggregateIdentity: challengeIdStr,
      payloadVersion: 1,
      payload,
      status: 'pending',
      attemptCount: 0,
      availableAt: new Date(),
      leaseOwner: null,
      leaseUntil: null,
      fencingToken: '1',
      completedAt: null,
      sanitizedError: null,
      createdAt: new Date(),
    };
  }

  describe('1. Pre-Send Safeguards (Anti-Zombie / Code Suppression)', () => {
    it('suppresses dispatch of superseded code when resend has incremented the generation', async () => {
      const isDb = dbService.isConfigured();
      const challengeId = randomUUID();
      const target = '+8801711223344';
      const targetHash = cryptoService.computeTargetHash(target);
      const gen1Code = '111111';
      const gen1TokenHash = cryptoService.computeTokenHash(
        challengeId,
        'registration',
        1,
        gen1Code,
      );
      const expiresAt = new Date(Date.now() + 5 * 60 * 1000);

      if (isDb) {
        // Insert live challenge with generation 2 (simulating a resend already occurred)
        await dbService.query(
          `INSERT INTO verification_challenges (
             id, purpose, target_hash, token_hash,
             attempt_count, max_attempts, expires_at, created_at, generation, last_sent_at
           ) VALUES ($1, 'registration', $2, $3, 0, 5, $4, NOW(), 2, NOW());`,
          [challengeId, targetHash, gen1TokenHash, expiresAt.toISOString()],
        );
      }

      // Outbox event was created for generation 1
      const gen1Payload = {
        challengeId,
        purpose: 'registration',
        generation: 1, // Stale generation!
        channel: 'sms',
        destinationEnvelope: cryptoService.encrypt(target),
        codeEnvelope: cryptoService.encrypt(gen1Code),
        locale: 'bn',
        templateKey: 'customer_registration_otp',
        createdAt: new Date().toISOString(),
      };

      const outboxRecord = createMockOutboxRecord(gen1Payload);

      if (isDb) {
        await outboxHandler.handle(outboxRecord);
        // Provider must NOT be called for superseded code!
        expect(sandboxProvider.getAllDeliveries()).toHaveLength(0);
      }
    });

    it('suppresses dispatch when challenge has expired (> 5 minutes)', async () => {
      const isDb = dbService.isConfigured();
      const challengeId = randomUUID();
      const target = '+8801711223344';
      const targetHash = cryptoService.computeTargetHash(target);
      const code = '222222';
      const tokenHash = cryptoService.computeTokenHash(
        challengeId,
        'registration',
        1,
        code,
      );
      const pastExpiry = new Date(Date.now() - 10 * 1000); // Expired 10s ago

      if (isDb) {
        await dbService.query(
          `INSERT INTO verification_challenges (
             id, purpose, target_hash, token_hash,
             attempt_count, max_attempts, expires_at, created_at, generation, last_sent_at
           ) VALUES ($1, 'registration', $2, $3, 0, 5, $4, NOW(), 1, NOW());`,
          [challengeId, targetHash, tokenHash, pastExpiry.toISOString()],
        );

        const outboxPayload = {
          challengeId,
          purpose: 'registration',
          generation: 1,
          channel: 'sms',
          destinationEnvelope: cryptoService.encrypt(target),
          codeEnvelope: cryptoService.encrypt(code),
          locale: 'en',
          templateKey: 'customer_registration_otp',
          createdAt: new Date().toISOString(),
        };

        const outboxRecord = createMockOutboxRecord(outboxPayload);
        await outboxHandler.handle(outboxRecord);

        // Dispatched suppressed due to expiry
        expect(sandboxProvider.getAllDeliveries()).toHaveLength(0);
      }
    });

    it('suppresses dispatch when challenge has already been consumed/verified', async () => {
      const isDb = dbService.isConfigured();
      const challengeId = randomUUID();
      const target = '+8801711223344';
      const targetHash = cryptoService.computeTargetHash(target);
      const code = '333333';
      const tokenHash = cryptoService.computeTokenHash(
        challengeId,
        'registration',
        1,
        code,
      );
      const expiresAt = new Date(Date.now() + 5 * 60 * 1000);

      if (isDb) {
        await dbService.query(
          `INSERT INTO verification_challenges (
             id, purpose, target_hash, token_hash,
             attempt_count, max_attempts, expires_at, consumed_at, created_at, generation, last_sent_at
           ) VALUES ($1, 'registration', $2, $3, 0, 5, $4, NOW(), NOW(), 1, NOW());`,
          [challengeId, targetHash, tokenHash, expiresAt.toISOString()],
        );

        const outboxPayload = {
          challengeId,
          purpose: 'registration',
          generation: 1,
          channel: 'sms',
          destinationEnvelope: cryptoService.encrypt(target),
          codeEnvelope: cryptoService.encrypt(code),
          locale: 'bn',
          templateKey: 'customer_registration_otp',
          createdAt: new Date().toISOString(),
        };

        const outboxRecord = createMockOutboxRecord(outboxPayload);
        await outboxHandler.handle(outboxRecord);

        // Dispatched suppressed due to consumed state
        expect(sandboxProvider.getAllDeliveries()).toHaveLength(0);
      }
    });
  });

  describe('2. Provider Idempotency & Deduplication', () => {
    it('dispatches with deterministic idempotencyKey and deduplicates on retry', async () => {
      const isDb = dbService.isConfigured();
      const challengeId = randomUUID();
      const target = '+8801799887766';
      const targetHash = cryptoService.computeTargetHash(target);
      const code = '555555';
      const tokenHash = cryptoService.computeTokenHash(
        challengeId,
        'registration',
        1,
        code,
      );
      const expiresAt = new Date(Date.now() + 5 * 60 * 1000);
      const expectedIdempotencyKey = `otp:${challengeId}:1`;

      if (isDb) {
        await dbService.query(
          `INSERT INTO verification_challenges (
             id, purpose, target_hash, token_hash,
             attempt_count, max_attempts, expires_at, created_at, generation, last_sent_at
           ) VALUES ($1, 'registration', $2, $3, 0, 5, $4, NOW(), 1, NOW());`,
          [challengeId, targetHash, tokenHash, expiresAt.toISOString()],
        );

        const destBytea = cryptoService.encryptToBytea(target);
        await dbService.query(
          `INSERT INTO notifications (
             id, channel, purpose, destination_ciphertext, deduplication_key,
             template_key, template_data, status, updated_at, created_at
           ) VALUES (
             gen_random_uuid(), 'sms', 'transactional', $1, $2,
             'customer_registration_otp', '{}', 'queued', NOW(), NOW()
           );`,
          [destBytea, expectedIdempotencyKey],
        );
      }

      const outboxPayload = {
        challengeId,
        purpose: 'registration',
        generation: 1,
        channel: 'sms',
        destinationEnvelope: cryptoService.encrypt(target),
        codeEnvelope: cryptoService.encrypt(code),
        locale: 'bn',
        templateKey: 'customer_registration_otp',
        createdAt: new Date().toISOString(),
      };

      const outboxRecord = createMockOutboxRecord(outboxPayload);

      if (isDb) {
        // First dispatch attempt
        await outboxHandler.handle(outboxRecord);

        const delivery1 = sandboxProvider.getDelivery(expectedIdempotencyKey);
        expect(delivery1).toBeDefined();
        expect(delivery1?.idempotencyKey).toBe(expectedIdempotencyKey);
        expect(delivery1?.message).toContain('5 মিনিটের জন্য কার্যকর থাকবে');
        expect(delivery1?.attemptCount).toBe(1);

        // Verify notifications row updated to 'sent'
        const notifRes1 = await dbService.query<{
          status: string;
          provider_reference: string;
        }>(
          `SELECT status, provider_reference FROM notifications WHERE deduplication_key = $1;`,
          [expectedIdempotencyKey],
        );
        expect(notifRes1.rows[0]?.status).toBe('sent');
        expect(notifRes1.rows[0]?.provider_reference).toBe(
          delivery1?.providerReference,
        );

        // Second dispatch attempt (simulating retry after lost provider response / network timeout)
        await outboxHandler.handle(outboxRecord);

        // Total distinct deliveries must remain exactly 1
        expect(sandboxProvider.getAllDeliveries()).toHaveLength(1);
        const delivery2 = sandboxProvider.getDelivery(expectedIdempotencyKey);
        expect(delivery2?.attemptCount).toBe(2); // Idempotent recount without duplicate SMS
      }
    });

    it('erases secret code payload from outbox_events upon successful dispatch', async () => {
      const isDb = dbService.isConfigured();
      if (!isDb) return;

      const challengeId = randomUUID();
      const target = '+8801700112233';
      const targetHash = cryptoService.computeTargetHash(target);
      const code = '666666';
      const tokenHash = cryptoService.computeTokenHash(
        challengeId,
        'registration',
        1,
        code,
      );
      const expiresAt = new Date(Date.now() + 5 * 60 * 1000);
      const outboxEventId = randomUUID();

      await dbService.query(
        `INSERT INTO verification_challenges (
           id, purpose, target_hash, token_hash,
           attempt_count, max_attempts, expires_at, created_at, generation, last_sent_at
         ) VALUES ($1, 'registration', $2, $3, 0, 5, $4, NOW(), 1, NOW());`,
        [challengeId, targetHash, tokenHash, expiresAt.toISOString()],
      );

      const outboxPayload = {
        challengeId,
        purpose: 'registration',
        generation: 1,
        channel: 'sms',
        destinationEnvelope: cryptoService.encrypt(target),
        codeEnvelope: cryptoService.encrypt(code),
        locale: 'en',
        templateKey: 'customer_registration_otp',
        createdAt: new Date().toISOString(),
      };

      await dbService.query(
        `INSERT INTO outbox_events (
           id, event_key, topic, aggregate_type, aggregate_identity,
           payload, status, attempt_count, fencing_token, created_at
         ) VALUES ($1, $2, 'notification.otp', 'verification_challenge', $3, $4, 'pending', 0, 1, NOW());`,
        [
          outboxEventId,
          randomUUID(),
          challengeId,
          JSON.stringify(outboxPayload),
        ],
      );

      const record: OutboxRecord = {
        id: outboxEventId,
        eventKey: randomUUID(),
        topic: 'notification.otp',
        aggregateType: 'verification_challenge',
        aggregateIdentity: challengeId,
        payloadVersion: 1,
        payload: outboxPayload,
        status: 'pending',
        attemptCount: 0,
        availableAt: new Date(),
        leaseOwner: null,
        leaseUntil: null,
        fencingToken: '1',
        completedAt: null,
        sanitizedError: null,
        createdAt: new Date(),
      };

      await outboxHandler.handle(record);

      // Verify that codeEnvelope has been eradicated from outbox_events table
      const res = await dbService.query<{ payload: Record<string, unknown> }>(
        `SELECT payload FROM outbox_events WHERE id = $1;`,
        [outboxEventId],
      );

      const updatedPayload = res.rows[0]?.payload;
      expect(updatedPayload).toBeDefined();
      expect(updatedPayload?.codeEnvelope).toBeUndefined();
      expect(updatedPayload?.erasedAt).toBeDefined();
    });
  });
});
