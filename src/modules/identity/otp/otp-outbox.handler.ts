import { Injectable, Logger } from '@nestjs/common';
import type {
  OutboxHandler,
  OutboxRecord,
} from '../../operations/outbox/outbox.types.js';
import { DatabaseService } from '../../platform/database/database.service.js';
import { CANONICAL_CONFIGURATION_REGISTRY } from '../../experience/configuration/configuration-registry.js';
import { OtpCryptoService } from './otp-crypto.service.js';
import { SmsOtpProvider } from './providers/sms-otp.provider.js';
import { EmailOtpProvider } from './providers/email-otp.provider.js';
import type { EncryptedOtpOutboxPayload } from './otp.types.js';

@Injectable()
export class OtpOutboxHandler implements OutboxHandler {
  private readonly logger = new Logger(OtpOutboxHandler.name);

  constructor(
    private readonly databaseService: DatabaseService,
    private readonly otpCryptoService: OtpCryptoService,
    private readonly smsProvider: SmsOtpProvider,
    private readonly emailProvider: EmailOtpProvider,
  ) {}

  async handle(record: OutboxRecord): Promise<void> {
    const payload = record.payload as unknown as EncryptedOtpOutboxPayload;

    if (!payload.challengeId || !payload.generation || !payload.purpose) {
      this.logger.warn(`Malformed OTP outbox record ${record.id}. Skipping.`);
      return;
    }

    // 1. Immediate Pre-Send Verification against live verification_challenges state
    const challengeState = await this.getChallengeState(payload.challengeId);

    if (!challengeState) {
      this.logger.warn(
        `Verification challenge ${payload.challengeId} not found in database. Discarding dispatch.`,
      );
      await this.eraseSecretPayload(record.id);
      return;
    }

    // A. Consumed check: Never dispatch a code for an already verified challenge
    if (challengeState.consumedAt) {
      this.logger.log(
        `Challenge ${payload.challengeId} already consumed at ${challengeState.consumedAt.toISOString()}. Suppressing dispatch.`,
      );
      await this.eraseSecretPayload(record.id);
      return;
    }

    // B. Generation check: Never dispatch a superseded code after resend
    if (challengeState.generation !== payload.generation) {
      this.logger.log(
        `Challenge ${payload.challengeId} generation mismatch (current: ${challengeState.generation}, outbox: ${payload.generation}). Suppressing superseded code.`,
      );
      await this.eraseSecretPayload(record.id);
      return;
    }

    // C. Expiration check: Never dispatch an expired code (> 5 minutes)
    if (challengeState.expiresAt <= new Date()) {
      this.logger.log(
        `Challenge ${payload.challengeId} expired at ${challengeState.expiresAt.toISOString()}. Suppressing dispatch.`,
      );
      await this.eraseSecretPayload(record.id);
      return;
    }

    // D. Check secret code envelope presence
    if (!payload.codeEnvelope) {
      this.logger.warn(
        `Challenge ${payload.challengeId} code envelope missing or already erased.`,
      );
      return;
    }

    // 2. Decrypt destination and code in memory
    let plainDestination: string;
    let plainCode: string;
    try {
      plainDestination = this.otpCryptoService.decrypt(
        payload.destinationEnvelope,
      );
      plainCode = this.otpCryptoService.decrypt(payload.codeEnvelope);
    } catch (err) {
      this.logger.error(
        `Failed to decrypt OTP payload for challenge ${payload.challengeId}: ${err instanceof Error ? err.message : String(err)}`,
      );
      await this.eraseSecretPayload(record.id);
      return;
    }

    // 3. Render localized message using canonical template whitelist
    const message = this.renderTemplate(
      payload.templateKey,
      payload.locale,
      plainCode,
    );

    // 4. Deterministic Idempotency Key
    const idempotencyKey = `otp:${payload.challengeId}:${payload.generation}`;
    const provider =
      payload.channel === 'email' ? this.emailProvider : this.smsProvider;

    this.logger.log(
      `Dispatching OTP to ${this.otpCryptoService.maskTarget(plainDestination)} via ${payload.channel} (idempotencyKey: ${idempotencyKey})`,
    );

    // 5. Invoke provider with idempotency key
    const sendResult = await provider.sendOtp({
      destination: plainDestination,
      message,
      idempotencyKey,
      channel: payload.channel,
      purpose: payload.purpose,
    });

    // 6. Post-Send status updates and payload eradication
    if (
      sendResult.status === 'delivered' ||
      sendResult.status === 'duplicate' ||
      sendResult.status === 'accepted'
    ) {
      await this.recordDeliverySuccess(
        payload.challengeId,
        idempotencyKey,
        sendResult.providerReference,
      );
      await this.eraseSecretPayload(record.id);
      this.logger.log(
        `OTP delivery confirmed for challenge ${payload.challengeId} gen ${payload.generation} (status: ${sendResult.status}, ref: ${sendResult.providerReference})`,
      );
    } else if (sendResult.status === 'rejected') {
      await this.recordDeliveryFailure(
        idempotencyKey,
        sendResult.providerReference,
      );
      await this.eraseSecretPayload(record.id);
      this.logger.warn(
        `OTP delivery permanently rejected for challenge ${payload.challengeId}: ${JSON.stringify(sendResult.details ?? {})}`,
      );
    } else {
      // transient_error: throw to let OutboxDispatcherService back off and retry
      throw new Error(
        `Provider transient delivery error for ${idempotencyKey}`,
      );
    }
  }

  private async getChallengeState(
    challengeId: string,
  ): Promise<
    { generation: number; expiresAt: Date; consumedAt: Date | null } | undefined
  > {
    if (this.databaseService.isConfigured()) {
      const res = await this.databaseService.query<{
        generation: number;
        expires_at: string;
        consumed_at: string | null;
      }>(
        `SELECT generation, expires_at, consumed_at
         FROM verification_challenges
         WHERE id = $1;`,
        [challengeId],
      );

      const row = res.rows[0];
      if (!row) return undefined;

      return {
        generation: row.generation,
        expiresAt: new Date(row.expires_at),
        consumedAt: row.consumed_at ? new Date(row.consumed_at) : null,
      };
    }

    return undefined;
  }

  private renderTemplate(
    templateKey: string,
    locale: 'bn' | 'en',
    otpCode: string,
  ): string {
    const defaultPayload = CANONICAL_CONFIGURATION_REGISTRY
      .notification_templates.defaultPayload as {
      templates?: Array<{ key: string; body: Record<string, string> }>;
    };
    const template = defaultPayload.templates?.find(
      (t) => t.key === templateKey,
    );

    const bodyTemplate =
      template?.body[locale] ??
      (locale === 'bn'
        ? 'আপনার যাচাইকরণ কোড হলো {{otpCode}}। এটি ৫ মিনিটের জন্য কার্যকর থাকবে।'
        : 'Your verification code is {{otpCode}}. Valid for 5 minutes.');

    return bodyTemplate.replace('{{otpCode}}', otpCode);
  }

  private async recordDeliverySuccess(
    challengeId: string,
    deduplicationKey: string,
    providerReference: string,
  ): Promise<void> {
    if (this.databaseService.isConfigured()) {
      await this.databaseService.query(
        `UPDATE notifications
         SET status = 'sent',
             sent_at = NOW(),
             provider_reference = $1,
             updated_at = NOW()
         WHERE deduplication_key = $2;`,
        [providerReference, deduplicationKey],
      );

      await this.databaseService.query(
        `UPDATE verification_challenges
         SET last_sent_at = NOW()
         WHERE id = $1;`,
        [challengeId],
      );
    }
  }

  private async recordDeliveryFailure(
    deduplicationKey: string,
    providerReference: string,
  ): Promise<void> {
    if (this.databaseService.isConfigured()) {
      await this.databaseService.query(
        `UPDATE notifications
         SET status = 'failed',
             provider_reference = $1,
             updated_at = NOW()
         WHERE deduplication_key = $2;`,
        [providerReference, deduplicationKey],
      );
    }
  }

  /**
   * Erases the secret ciphertext payload from outbox_events to ensure zero plaintext
   * or encrypted OTP payload remains after delivery or expiry.
   */
  private async eraseSecretPayload(outboxEventId: string): Promise<void> {
    if (this.databaseService.isConfigured()) {
      await this.databaseService.query(
        `UPDATE outbox_events
         SET payload = (payload - 'codeEnvelope') || jsonb_build_object('erasedAt', NOW())
         WHERE id = $1;`,
        [outboxEventId],
      );
    }
  }
}
