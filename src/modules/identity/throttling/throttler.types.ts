export interface ThrottlePolicy {
  readonly scope: string;
  readonly maxAttempts: number;
  readonly windowSeconds: number;
  readonly cooldownSeconds: number;
}

export interface ThrottleResult {
  readonly allowed: boolean;
  readonly currentAttempts: number;
  readonly maxAttempts: number;
  readonly retryAfterSeconds?: number;
  readonly blockedUntil?: Date;
}

export interface ProxyTrustConfig {
  readonly trustProxy: boolean;
  readonly trustedHops?: number;
}

/**
 * Canonical default throttle limits from API Specification § 15.2 and BACKEND-DECISIONS.md § 7.
 */
export const CANONICAL_THROTTLE_POLICIES: Record<string, ThrottlePolicy> = {
  LOGIN_IDENTIFIER: {
    scope: 'auth.login.identifier',
    maxAttempts: 5,
    windowSeconds: 900, // 15 minutes
    cooldownSeconds: 900,
  },
  LOGIN_NETWORK: {
    scope: 'auth.login.network',
    maxAttempts: 30,
    windowSeconds: 900, // 15 minutes
    cooldownSeconds: 900,
  },
  REGISTRATION_CONTACT: {
    scope: 'auth.register.contact',
    maxAttempts: 3,
    windowSeconds: 900, // 15 minutes
    cooldownSeconds: 900,
  },
  REGISTRATION_NETWORK: {
    scope: 'auth.register.network',
    maxAttempts: 10,
    windowSeconds: 3600, // 1 hour
    cooldownSeconds: 3600,
  },
  PASSWORD_RESET_IDENTIFIER: {
    scope: 'auth.password_reset.identifier',
    maxAttempts: 3,
    windowSeconds: 3600, // 1 hour (API § 15.2)
    cooldownSeconds: 3600,
  },
  PASSWORD_RESET_NETWORK: {
    scope: 'auth.password_reset.network',
    maxAttempts: 10,
    windowSeconds: 3600, // 1 hour
    cooldownSeconds: 3600,
  },
  OTP_VERIFY_NETWORK: {
    scope: 'auth.otp.verify.network',
    maxAttempts: 20,
    windowSeconds: 900, // 15 minutes (API § 15.2: 20/network/15 minutes)
    cooldownSeconds: 900,
  },
  SESSION_REFRESH: {
    scope: 'auth.refresh.session',
    maxAttempts: 30,
    windowSeconds: 300, // 5 minutes (API § 15.2: 30/session/5 minutes)
    cooldownSeconds: 300,
  },
} as const;
