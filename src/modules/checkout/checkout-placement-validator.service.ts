import { Injectable } from '@nestjs/common';
import { createHash } from 'node:crypto';
import { DomainException } from '../platform/errors/domain-exception.js';
import { DOMAIN_ERROR_CODES } from '../platform/errors/error-catalog.js';
import type {
  PlaceOrderInput,
  DemographicsInput,
  MarketingConsentInput,
  AgeBand,
  Gender,
} from './checkout.types.js';

const ALLOWED_PLACE_ORDER_FIELDS = new Set([
  'quoteFingerprint',
  'acceptedTermsVersion',
  'demographics',
  'marketingConsent',
  'campaignCode',
]);

const ALLOWED_DEMOGRAPHICS_FIELDS = new Set(['ageBand', 'gender', 'consent']);

const ALLOWED_DEMOGRAPHICS_CONSENT_FIELDS = new Set([
  'decision',
  'policyVersion',
]);

const ALLOWED_MARKETING_CONSENT_FIELDS = new Set(['policyVersion', 'decision']);

const VALID_AGE_BANDS = new Set<AgeBand>([
  '18_24',
  '25_34',
  '35_44',
  '45_54',
  '55_64',
  '65_plus',
  'unknown',
]);

const VALID_GENDERS = new Set<Gender>([
  'woman',
  'man',
  'non_binary',
  'another_identity',
  'prefer_not_to_say',
  'unknown',
]);

function sortKeys(value: unknown): unknown {
  if (value === null || typeof value !== 'object') {
    return value;
  }
  if (Array.isArray(value)) {
    return value.map(sortKeys);
  }
  const sorted: Record<string, unknown> = {};
  for (const key of Object.keys(value as Record<string, unknown>).sort()) {
    sorted[key] = sortKeys((value as Record<string, unknown>)[key]);
  }
  return sorted;
}

export function canonicalizePlaceOrderInput(input: PlaceOrderInput): string {
  const canonicalObj: Record<string, unknown> = {
    acceptedTermsVersion: input.acceptedTermsVersion.trim(),
    campaignCode: input.campaignCode?.trim() || null,
    demographics: input.demographics
      ? {
          ageBand: input.demographics.ageBand,
          consent: {
            decision: input.demographics.consent.decision,
            policyVersion: input.demographics.consent.policyVersion.trim(),
          },
          gender: input.demographics.gender,
        }
      : null,
    marketingConsent: input.marketingConsent
      ? {
          decision: input.marketingConsent.decision,
          policyVersion: input.marketingConsent.policyVersion.trim(),
        }
      : null,
    quoteFingerprint: input.quoteFingerprint.trim(),
  };

  return JSON.stringify(sortKeys(canonicalObj));
}

export function computePlacementRequestHash(canonicalJson: string): string {
  return createHash('sha256').update(canonicalJson).digest('hex');
}

@Injectable()
export class CheckoutPlacementValidatorService {
  /**
   * Validates PlaceOrderInput payload strictly against API § 6.3 specifications.
   * Rejects unknown fields with 422 VALIDATION_FAILED (UNKNOWN_FIELD).
   */
  public validatePlaceOrderInput(raw: unknown): PlaceOrderInput {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
      throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
        message: 'Request body must be a valid JSON object.',
        details: [
          {
            field: 'body',
            code: 'INVALID_TYPE',
            message: 'Expected JSON object',
          },
        ],
      });
    }

    const payload = raw as Record<string, unknown>;

    // Reject unknown fields at top level
    for (const key of Object.keys(payload)) {
      if (!ALLOWED_PLACE_ORDER_FIELDS.has(key)) {
        throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
          message: `Unknown field '${key}' in place order payload.`,
          details: [
            {
              field: key,
              code: 'UNKNOWN_FIELD',
              message: `Unknown field '${key}'`,
            },
          ],
        });
      }
    }

    // 1. Validate quoteFingerprint
    if (
      typeof payload.quoteFingerprint !== 'string' ||
      !payload.quoteFingerprint.trim()
    ) {
      throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
        message: 'quoteFingerprint is required and must be a string.',
        details: [
          {
            field: 'quoteFingerprint',
            code: 'REQUIRED',
            message: 'quoteFingerprint is required',
          },
        ],
      });
    }

    const trimmedFingerprint = payload.quoteFingerprint.trim();
    if (!/^sha256:[a-f0-9]{64}$/.test(trimmedFingerprint)) {
      throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
        message:
          'quoteFingerprint must match format sha256:<64 lowercase hex characters>.',
        details: [
          {
            field: 'quoteFingerprint',
            code: 'INVALID_FORMAT',
            message: 'Must be sha256: followed by 64 hex characters',
          },
        ],
      });
    }

    // 2. Validate acceptedTermsVersion
    if (
      typeof payload.acceptedTermsVersion !== 'string' ||
      !payload.acceptedTermsVersion.trim()
    ) {
      throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
        message:
          'acceptedTermsVersion is required and must be a non-empty string.',
        details: [
          {
            field: 'acceptedTermsVersion',
            code: 'REQUIRED',
            message: 'acceptedTermsVersion is required',
          },
        ],
      });
    }

    const trimmedTerms = payload.acceptedTermsVersion.trim();
    if (trimmedTerms.length > 64) {
      throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
        message: 'acceptedTermsVersion must not exceed 64 characters.',
        details: [
          {
            field: 'acceptedTermsVersion',
            code: 'MAX_LENGTH_EXCEEDED',
            message: 'Maximum length is 64 characters',
          },
        ],
      });
    }

    // 3. Validate optional demographics
    let validatedDemographics: DemographicsInput | undefined;
    if (payload.demographics !== undefined && payload.demographics !== null) {
      if (
        typeof payload.demographics !== 'object' ||
        Array.isArray(payload.demographics)
      ) {
        throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
          message: 'demographics must be an object if present.',
          details: [
            {
              field: 'demographics',
              code: 'INVALID_TYPE',
              message: 'Expected object',
            },
          ],
        });
      }

      const demo = payload.demographics as Record<string, unknown>;

      for (const key of Object.keys(demo)) {
        if (!ALLOWED_DEMOGRAPHICS_FIELDS.has(key)) {
          throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
            message: `Unknown field '${key}' in demographics.`,
            details: [
              {
                field: `demographics.${key}`,
                code: 'UNKNOWN_FIELD',
                message: `Unknown field '${key}' in demographics`,
              },
            ],
          });
        }
      }

      // ageBand
      if (
        typeof demo.ageBand !== 'string' ||
        !VALID_AGE_BANDS.has(demo.ageBand as AgeBand)
      ) {
        throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
          message:
            'demographics.ageBand is required and must be one of: 18_24, 25_34, 35_44, 45_54, 55_64, 65_plus, unknown.',
          details: [
            {
              field: 'demographics.ageBand',
              code: 'INVALID_ENUM',
              message: 'Invalid age band',
            },
          ],
        });
      }

      // gender
      if (
        typeof demo.gender !== 'string' ||
        !VALID_GENDERS.has(demo.gender as Gender)
      ) {
        throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
          message:
            'demographics.gender is required and must be one of: woman, man, non_binary, another_identity, prefer_not_to_say, unknown.',
          details: [
            {
              field: 'demographics.gender',
              code: 'INVALID_ENUM',
              message: 'Invalid gender',
            },
          ],
        });
      }

      // consent
      if (
        !demo.consent ||
        typeof demo.consent !== 'object' ||
        Array.isArray(demo.consent)
      ) {
        throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
          message:
            'demographics.consent is required and must be an object { decision: "grant", policyVersion: string }.',
          details: [
            {
              field: 'demographics.consent',
              code: 'REQUIRED',
              message: 'consent is required',
            },
          ],
        });
      }

      const consent = demo.consent as Record<string, unknown>;
      for (const key of Object.keys(consent)) {
        if (!ALLOWED_DEMOGRAPHICS_CONSENT_FIELDS.has(key)) {
          throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
            message: `Unknown field '${key}' in demographics.consent.`,
            details: [
              {
                field: `demographics.consent.${key}`,
                code: 'UNKNOWN_FIELD',
                message: `Unknown field '${key}'`,
              },
            ],
          });
        }
      }

      if (consent.decision !== 'grant') {
        throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
          message:
            'demographics.consent.decision must be "grant". User can omit demographics entirely instead of withdrawing.',
          details: [
            {
              field: 'demographics.consent.decision',
              code: 'INVALID_DECISION',
              message: 'Must be "grant"',
            },
          ],
        });
      }

      if (
        typeof consent.policyVersion !== 'string' ||
        !consent.policyVersion.trim() ||
        consent.policyVersion.trim().length > 64
      ) {
        throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
          message:
            'demographics.consent.policyVersion is required and must be <= 64 characters.',
          details: [
            {
              field: 'demographics.consent.policyVersion',
              code: 'INVALID_POLICY_VERSION',
              message: 'Must be non-empty string <= 64 characters',
            },
          ],
        });
      }

      validatedDemographics = {
        ageBand: demo.ageBand as AgeBand,
        gender: demo.gender as Gender,
        consent: {
          decision: 'grant',
          policyVersion: consent.policyVersion.trim(),
        },
      };
    }

    // 4. Validate optional marketingConsent
    let validatedMarketingConsent: MarketingConsentInput | undefined;
    if (
      payload.marketingConsent !== undefined &&
      payload.marketingConsent !== null
    ) {
      if (
        typeof payload.marketingConsent !== 'object' ||
        Array.isArray(payload.marketingConsent)
      ) {
        throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
          message: 'marketingConsent must be an object if present.',
          details: [
            {
              field: 'marketingConsent',
              code: 'INVALID_TYPE',
              message: 'Expected object',
            },
          ],
        });
      }

      const mc = payload.marketingConsent as Record<string, unknown>;
      for (const key of Object.keys(mc)) {
        if (!ALLOWED_MARKETING_CONSENT_FIELDS.has(key)) {
          throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
            message: `Unknown field '${key}' in marketingConsent.`,
            details: [
              {
                field: `marketingConsent.${key}`,
                code: 'UNKNOWN_FIELD',
                message: `Unknown field '${key}'`,
              },
            ],
          });
        }
      }

      if (mc.decision !== 'grant' && mc.decision !== 'withdraw') {
        throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
          message: 'marketingConsent.decision must be "grant" or "withdraw".',
          details: [
            {
              field: 'marketingConsent.decision',
              code: 'INVALID_DECISION',
              message: 'Must be "grant" or "withdraw"',
            },
          ],
        });
      }

      if (
        typeof mc.policyVersion !== 'string' ||
        !mc.policyVersion.trim() ||
        mc.policyVersion.trim().length > 64
      ) {
        throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
          message:
            'marketingConsent.policyVersion is required and must be <= 64 characters.',
          details: [
            {
              field: 'marketingConsent.policyVersion',
              code: 'INVALID_POLICY_VERSION',
              message: 'Must be non-empty string <= 64 characters',
            },
          ],
        });
      }

      validatedMarketingConsent = {
        decision: mc.decision as 'grant' | 'withdraw',
        policyVersion: mc.policyVersion.trim(),
      };
    }

    // 5. Validate optional campaignCode
    let validatedCampaignCode: string | undefined;
    if (payload.campaignCode !== undefined && payload.campaignCode !== null) {
      if (
        typeof payload.campaignCode !== 'string' ||
        !payload.campaignCode.trim() ||
        payload.campaignCode.trim().length > 64
      ) {
        throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
          message:
            'campaignCode must be a non-empty string <= 64 characters if present.',
          details: [
            {
              field: 'campaignCode',
              code: 'INVALID_FORMAT',
              message: 'Must be string <= 64 characters',
            },
          ],
        });
      }
      validatedCampaignCode = payload.campaignCode.trim();
    }

    return {
      quoteFingerprint: trimmedFingerprint,
      acceptedTermsVersion: trimmedTerms,
      demographics: validatedDemographics,
      marketingConsent: validatedMarketingConsent,
      campaignCode: validatedCampaignCode,
    };
  }
}
