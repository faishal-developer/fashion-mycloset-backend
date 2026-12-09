export type RegistrationChannel = 'email' | 'sms';

export interface RegistrationContact {
  readonly channel: RegistrationChannel;
  readonly value: string;
}

export interface RegistrationInput {
  readonly displayName: string;
  readonly password: string;
  readonly contact: RegistrationContact;
  readonly locale?: string;
}

export interface RegistrationChallengeResponse {
  readonly challengeId: string;
  readonly expiresAt: string;
  readonly resendAfterSeconds: number;
  readonly deliveryState: 'accepted';
}

export interface RegistrationVerifyInput {
  readonly code: string;
  readonly acceptedTermsVersion: string;
}

export const CURRENT_TERMS_VERSION = 'terms-2026-10';
