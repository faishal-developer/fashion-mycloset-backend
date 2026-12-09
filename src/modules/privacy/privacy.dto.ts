import { DomainException } from '../platform/errors/domain-exception.js';
import {
  USER_CONSENT_PURPOSES,
  CONSENT_DECISIONS,
  type UserConsentPurpose,
  type ConsentDecision,
  DEFAULT_PRIVACY_POLICY_VERSION,
} from './privacy.constants.js';

export type ConsentSubject =
  | { readonly type: 'customer'; readonly userId: string }
  | {
      readonly type: 'guest';
      readonly anonymousSubjectHash: string;
      readonly rawCookieToken?: string;
      readonly isNewCookie?: boolean;
    };

export interface ConsentChangeInput {
  readonly policyVersion: string;
  readonly decisions: Partial<Record<UserConsentPurpose, ConsentDecision>>;
}

export interface ConsentStateView {
  readonly policyVersion: string;
  readonly decisions: Record<UserConsentPurpose, ConsentDecision>;
  readonly updatedAt: string;
  readonly redaction?: {
    readonly status: 'complete' | 'processing';
    readonly operationId?: string;
  };
}

/**
 * Validates ConsentChange request body strictly per API SPECIFICATION.md § 4.3:
 * - policyVersion: string <= 64 characters, required.
 * - decisions: object with only analytics|marketing|restock|order_demographics, values grant|withdraw.
 * - At most four decisions, at least one decision.
 */
export function validateConsentChangeInput(input: unknown): ConsentChangeInput {
  if (typeof input !== 'object' || input === null || Array.isArray(input)) {
    throw new DomainException('VALIDATION_FAILED', {
      message: 'Request body must be a JSON object',
    });
  }

  const raw = input as Record<string, unknown>;

  // 1. policyVersion validation
  if (typeof raw.policyVersion !== 'string') {
    throw new DomainException('VALIDATION_FAILED', {
      message: 'Field policyVersion is required and must be a string',
    });
  }

  const policyVersion = raw.policyVersion.trim();
  if (policyVersion.length === 0) {
    throw new DomainException('VALIDATION_FAILED', {
      message: 'Field policyVersion cannot be empty',
    });
  }

  if (policyVersion.length > 64) {
    throw new DomainException('VALIDATION_FAILED', {
      message: 'Field policyVersion exceeds maximum length of 64 characters',
    });
  }

  // 2. decisions validation
  if (
    typeof raw.decisions !== 'object' ||
    raw.decisions === null ||
    Array.isArray(raw.decisions)
  ) {
    throw new DomainException('VALIDATION_FAILED', {
      message: 'Field decisions is required and must be an object',
    });
  }

  const rawDecisions = raw.decisions as Record<string, unknown>;
  const decisionKeys = Object.keys(rawDecisions);

  if (decisionKeys.length === 0) {
    throw new DomainException('VALIDATION_FAILED', {
      message: 'Field decisions must contain at least one purpose decision',
    });
  }

  if (decisionKeys.length > USER_CONSENT_PURPOSES.length) {
    throw new DomainException('VALIDATION_FAILED', {
      message: `Field decisions cannot contain more than ${USER_CONSENT_PURPOSES.length} purpose decisions`,
    });
  }

  const allowedPurposesSet = new Set<string>(USER_CONSENT_PURPOSES);
  const validatedDecisions: Partial<
    Record<UserConsentPurpose, ConsentDecision>
  > = {};

  for (const key of decisionKeys) {
    if (!allowedPurposesSet.has(key)) {
      throw new DomainException('VALIDATION_FAILED', {
        message: `Purpose '${key}' is not allowed. Permitted purposes: ${USER_CONSENT_PURPOSES.join(', ')}`,
      });
    }

    const val = rawDecisions[key];
    if (
      typeof val !== 'string' ||
      !(CONSENT_DECISIONS as readonly string[]).includes(val)
    ) {
      throw new DomainException('VALIDATION_FAILED', {
        message: `Invalid decision '${String(val)}' for purpose '${key}'. Allowed values: ${CONSENT_DECISIONS.join(', ')}`,
      });
    }

    validatedDecisions[key as UserConsentPurpose] = val as ConsentDecision;
  }

  return {
    policyVersion,
    decisions: validatedDecisions,
  };
}

export interface PrivacyRedactionPayload {
  readonly operationId: string;
  readonly subjectType: 'customer' | 'guest';
  readonly subjectId: string;
  readonly batchSize: number;
  readonly startedAt: string;
  readonly iteration: number;
}

export interface SupportWithdrawInput {
  readonly targetSubject: ConsentSubject;
  readonly purposes: readonly UserConsentPurpose[];
  readonly reason: string;
  readonly policyVersion?: string;
}

export function validateSupportWithdrawInput(
  input: unknown,
): SupportWithdrawInput {
  if (typeof input !== 'object' || input === null || Array.isArray(input)) {
    throw new DomainException('VALIDATION_FAILED', {
      message: 'Support withdrawal request body must be an object',
    });
  }

  const raw = input as Record<string, unknown>;

  if (!raw.targetSubject || typeof raw.targetSubject !== 'object') {
    throw new DomainException('VALIDATION_FAILED', {
      message: 'Field targetSubject is required and must be an object',
    });
  }

  const rawSubject = raw.targetSubject as Record<string, unknown>;
  let targetSubject: ConsentSubject;

  if (rawSubject.type === 'customer') {
    if (typeof rawSubject.userId !== 'string' || !rawSubject.userId.trim()) {
      throw new DomainException('VALIDATION_FAILED', {
        message: 'Field targetSubject.userId is required for customer subject',
      });
    }
    targetSubject = { type: 'customer', userId: rawSubject.userId.trim() };
  } else if (rawSubject.type === 'guest') {
    if (
      typeof rawSubject.anonymousSubjectHash !== 'string' ||
      !rawSubject.anonymousSubjectHash.trim()
    ) {
      throw new DomainException('VALIDATION_FAILED', {
        message:
          'Field targetSubject.anonymousSubjectHash is required for guest subject',
      });
    }
    targetSubject = {
      type: 'guest',
      anonymousSubjectHash: rawSubject.anonymousSubjectHash.trim(),
    };
  } else {
    throw new DomainException('VALIDATION_FAILED', {
      message: "Field targetSubject.type must be either 'customer' or 'guest'",
    });
  }

  if (!Array.isArray(raw.purposes) || raw.purposes.length === 0) {
    throw new DomainException('VALIDATION_FAILED', {
      message: 'Field purposes must be a non-empty array of consent purposes',
    });
  }

  const allowedPurposesSet = new Set<string>(USER_CONSENT_PURPOSES);
  const purposes: UserConsentPurpose[] = [];
  for (const p of raw.purposes) {
    if (typeof p !== 'string' || !allowedPurposesSet.has(p)) {
      throw new DomainException('VALIDATION_FAILED', {
        message: `Invalid purpose '${String(p)}' in purposes array`,
      });
    }
    if (!purposes.includes(p as UserConsentPurpose)) {
      purposes.push(p as UserConsentPurpose);
    }
  }

  if (typeof raw.reason !== 'string' || !raw.reason.trim()) {
    throw new DomainException('VALIDATION_FAILED', {
      message: 'Field reason is required and must be non-empty',
    });
  }

  const reason = raw.reason.trim();
  if (reason.length > 500) {
    throw new DomainException('VALIDATION_FAILED', {
      message: 'Field reason exceeds maximum length of 500 characters',
    });
  }

  const policyVersion =
    typeof raw.policyVersion === 'string' && raw.policyVersion.trim()
      ? raw.policyVersion.trim()
      : undefined;

  return {
    targetSubject,
    purposes,
    reason,
    policyVersion,
  };
}
