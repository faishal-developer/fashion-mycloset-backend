import { Injectable, Logger } from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import type { OtpTransportRequest, OtpTransportResult } from '../otp.types.js';
import type { OtpTransportProvider } from './otp-transport.interface.js';

export interface RecordedOtpDelivery {
  idempotencyKey: string;
  destination: string;
  channel: string;
  purpose: string;
  message: string;
  providerReference: string;
  attemptCount: number;
  deliveredAt: string;
}

@Injectable()
export class MockSandboxOtpProvider implements OtpTransportProvider {
  private readonly logger = new Logger(MockSandboxOtpProvider.name);
  private readonly deliveredRecords = new Map<string, RecordedOtpDelivery>();

  // Simulation controls for testing resilience
  private shouldTimeout = false;
  private shouldFailTransiently = false;
  private shouldRejectPermanently = false;
  private transientFailuresRemaining = 0;

  async sendOtp(request: OtpTransportRequest): Promise<OtpTransportResult> {
    if (this.shouldTimeout) {
      this.logger.warn(
        `Simulating provider timeout for idempotencyKey: ${request.idempotencyKey}`,
      );
      throw new Error(
        `Provider network timeout for idempotencyKey: ${request.idempotencyKey}`,
      );
    }

    if (this.shouldFailTransiently || this.transientFailuresRemaining > 0) {
      if (this.transientFailuresRemaining > 0) {
        this.transientFailuresRemaining--;
      }
      this.logger.warn(
        `Simulating provider 503 transient error for key: ${request.idempotencyKey}`,
      );
      throw new Error(
        `Provider 503 Service Unavailable (temporary gateway partition)`,
      );
    }

    if (this.shouldRejectPermanently) {
      return {
        status: 'rejected',
        providerReference: `rej-${randomUUID()}`,
        details: { reason: 'Destination blacklist or invalid country prefix' },
      };
    }

    // Provider Idempotency Guard:
    // If the provider already recorded this exact idempotencyKey, return duplicate / existing reference.
    const existing = this.deliveredRecords.get(request.idempotencyKey);
    if (existing) {
      existing.attemptCount++;
      this.logger.log(
        `Idempotent delivery request reconciled for key: ${request.idempotencyKey} (reference: ${existing.providerReference})`,
      );
      return {
        status: 'duplicate',
        providerReference: existing.providerReference,
        deliveredAt: existing.deliveredAt,
      };
    }

    const providerRef = `sandbox-ref-${randomUUID().slice(0, 8)}`;
    const record: RecordedOtpDelivery = {
      idempotencyKey: request.idempotencyKey,
      destination: request.destination,
      channel: request.channel,
      purpose: request.purpose,
      message: request.message,
      providerReference: providerRef,
      attemptCount: 1,
      deliveredAt: new Date().toISOString(),
    };

    this.deliveredRecords.set(request.idempotencyKey, record);
    this.logger.log(
      `Dispatched sandbox OTP for channel: ${request.channel}, idempotencyKey: ${request.idempotencyKey}, ref: ${providerRef}`,
    );

    return {
      status: 'delivered',
      providerReference: providerRef,
      deliveredAt: record.deliveredAt,
    };
  }

  // Test inspection & simulation helpers
  getDelivery(idempotencyKey: string): RecordedOtpDelivery | undefined {
    return this.deliveredRecords.get(idempotencyKey);
  }

  getAllDeliveries(): RecordedOtpDelivery[] {
    return Array.from(this.deliveredRecords.values());
  }

  clear(): void {
    this.deliveredRecords.clear();
    this.shouldTimeout = false;
    this.shouldFailTransiently = false;
    this.shouldRejectPermanently = false;
    this.transientFailuresRemaining = 0;
  }

  setSimulateTimeout(enable: boolean): void {
    this.shouldTimeout = enable;
  }

  setSimulateTransientFailure(enable: boolean, count = 1): void {
    this.shouldFailTransiently = enable;
    this.transientFailuresRemaining = count;
  }

  setSimulatePermanentRejection(enable: boolean): void {
    this.shouldRejectPermanently = enable;
  }
}
