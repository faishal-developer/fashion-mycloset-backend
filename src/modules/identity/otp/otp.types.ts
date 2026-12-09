export type VerificationPurpose = 'registration' | 'password_reset';

export type OtpChannel = 'sms' | 'email';

export interface VerificationChallengeRecord {
  id: string;
  userId: string | null;
  purpose: VerificationPurpose;
  targetHash: string;
  tokenHash: string;
  attemptCount: number;
  maxAttempts: number;
  expiresAt: Date;
  consumedAt: Date | null;
  createdAt: Date;
  generation: number;
  lastSentAt: Date | null;
}

export interface EncryptedEnvelope {
  iv: string;
  authTag: string;
  ciphertext: string;
}

export interface EncryptedOtpOutboxPayload {
  challengeId: string;
  purpose: VerificationPurpose;
  generation: number;
  channel: OtpChannel;
  destinationEnvelope: EncryptedEnvelope;
  codeEnvelope?: EncryptedEnvelope;
  locale: 'bn' | 'en';
  templateKey: string;
  createdAt: string;
  erasedAt?: string;
}

export interface CreateChallengeInput {
  purpose: VerificationPurpose;
  target: string; // Normalized E.164 phone or lowercase email
  channel: OtpChannel;
  userId?: string;
  locale?: 'bn' | 'en';
  clientIp?: string;
}

export interface ChallengeChallengeResponse {
  challengeId: string;
  expiresAt: string;
  resendAfterSeconds: number;
  deliveryState: 'accepted';
}

export interface VerifyChallengeInput {
  challengeId: string;
  code: string;
  purpose: VerificationPurpose;
  clientIp?: string;
}

export interface VerifyChallengeResult {
  verified: boolean;
  challengeId: string;
  userId: string | null;
  targetHash: string;
}

export interface OtpTransportRequest {
  destination: string;
  message: string;
  idempotencyKey: string;
  channel: OtpChannel;
  purpose: VerificationPurpose;
}

export interface OtpTransportResult {
  status:
    'delivered' | 'accepted' | 'duplicate' | 'transient_error' | 'rejected';
  providerReference: string;
  deliveredAt?: string;
  details?: Record<string, unknown>;
}
