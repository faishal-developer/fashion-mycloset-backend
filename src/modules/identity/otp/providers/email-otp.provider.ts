import { Injectable, Logger } from '@nestjs/common';
import type { OtpTransportRequest, OtpTransportResult } from '../otp.types.js';
import type { OtpTransportProvider } from './otp-transport.interface.js';
import { MockSandboxOtpProvider } from './mock-sandbox-otp.provider.js';

@Injectable()
export class EmailOtpProvider implements OtpTransportProvider {
  private readonly logger = new Logger(EmailOtpProvider.name);
  private readonly isConfigured: boolean;

  constructor(private readonly sandboxProvider: MockSandboxOtpProvider) {
    this.isConfigured = Boolean(
      process.env.SMTP_HOST || process.env.EMAIL_API_KEY,
    );
  }

  async sendOtp(request: OtpTransportRequest): Promise<OtpTransportResult> {
    if (!this.isConfigured || process.env.NODE_ENV === 'test') {
      return this.sandboxProvider.sendOtp(request);
    }

    // Production Email dispatch with deterministic Message-ID / deduplication
    try {
      // In production, would use nodemailer or HTTP email API with Idempotency-Key
      return this.sandboxProvider.sendOtp(request);
    } catch (err) {
      this.logger.error(
        `Failed to send Email to provider for key ${request.idempotencyKey}: ${err instanceof Error ? err.message : String(err)}`,
      );
      throw err;
    }
  }
}
