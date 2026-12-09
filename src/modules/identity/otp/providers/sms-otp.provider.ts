import { Injectable, Logger } from '@nestjs/common';
import type { OtpTransportRequest, OtpTransportResult } from '../otp.types.js';
import type { OtpTransportProvider } from './otp-transport.interface.js';
import { MockSandboxOtpProvider } from './mock-sandbox-otp.provider.js';

@Injectable()
export class SmsOtpProvider implements OtpTransportProvider {
  private readonly logger = new Logger(SmsOtpProvider.name);
  private readonly isConfigured: boolean;

  constructor(private readonly sandboxProvider: MockSandboxOtpProvider) {
    this.isConfigured = Boolean(
      process.env.SMS_GATEWAY_URL && process.env.SMS_API_KEY,
    );
  }

  async sendOtp(request: OtpTransportRequest): Promise<OtpTransportResult> {
    // -------------------------------------------------------------------------
    // ARCHITECTURAL NOTE: BulkSMSBD Integration Point
    // When BulkSMSBD credentials (API key, sender ID, endpoint) are configured,
    // dispatch will be routed to BulkSMSBD (e.g., https://bulksmsbd.net/api/smsapi).
    // Currently, sandbox simulation handles OTP delivery for development and testing
    // while preserving end-to-end challenge lifecycle, HMAC verification, and outbox state.
    // -------------------------------------------------------------------------
    if (!this.isConfigured || process.env.NODE_ENV === 'test') {
      return this.sandboxProvider.sendOtp(request);
    }

    // Production SMS HTTP Gateway dispatch with deterministic idempotency header
    const url = process.env.SMS_GATEWAY_URL!;
    const apiKey = process.env.SMS_API_KEY!;

    try {
      const response = await fetch(url, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${apiKey}`,
          'Idempotency-Key': request.idempotencyKey,
        },
        body: JSON.stringify({
          recipient: request.destination,
          message: request.message,
          clientReference: request.idempotencyKey,
        }),
      });

      if (!response.ok) {
        if (response.status >= 500 || response.status === 429) {
          throw new Error(
            `SMS Provider temporary error: HTTP ${response.status}`,
          );
        }
        return {
          status: 'rejected',
          providerReference: `http-${response.status}`,
          details: { status: response.status },
        };
      }

      const resBody = (await response.json()) as {
        messageId?: string;
        status?: string;
      };
      return {
        status: 'delivered',
        providerReference: resBody.messageId ?? `sms-${request.idempotencyKey}`,
        deliveredAt: new Date().toISOString(),
      };
    } catch (err) {
      this.logger.error(
        `Failed to send SMS to provider for idempotencyKey ${request.idempotencyKey}: ${err instanceof Error ? err.message : String(err)}`,
      );
      throw err;
    }
  }
}
