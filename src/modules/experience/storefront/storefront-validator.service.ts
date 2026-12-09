import { Injectable } from '@nestjs/common';
import { DomainException } from '../../platform/errors/domain-exception.js';
import { DOMAIN_ERROR_CODES } from '../../platform/errors/error-catalog.js';
import {
  ALLOWED_LOCALES,
  CAMPAIGN_CODE_REGEX,
  STOREFRONT_CONSTANTS,
} from './storefront.constants.js';
import type {
  CampaignLandingQuery,
  StorefrontBootstrapQuery,
  StorefrontHomeQuery,
} from './storefront.types.js';

const ALLOWED_BOOTSTRAP_QUERY_KEYS = new Set(['locale']);
const ALLOWED_HOME_QUERY_KEYS = new Set(['locale', 'campaignCode']);
const ALLOWED_CAMPAIGN_QUERY_KEYS = new Set(['locale']);

@Injectable()
export class StorefrontValidatorService {
  /**
   * Validates query parameters for GET /storefront/bootstrap.
   */
  validateBootstrapQuery(raw: unknown): StorefrontBootstrapQuery {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
      return { locale: 'en' };
    }

    const query = raw as Record<string, unknown>;

    for (const key of Object.keys(query)) {
      if (!ALLOWED_BOOTSTRAP_QUERY_KEYS.has(key)) {
        throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
          message: `Unknown query parameter: "${key}".`,
          details: [
            { field: key, code: 'UNKNOWN_FIELD', message: 'Unknown property' },
          ],
        });
      }
    }

    const locale = this.validateLocale(query.locale);
    return { locale };
  }

  /**
   * Validates query parameters for GET /storefront/home.
   */
  validateHomeQuery(raw: unknown): StorefrontHomeQuery {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
      return { locale: 'en' };
    }

    const query = raw as Record<string, unknown>;

    for (const key of Object.keys(query)) {
      if (!ALLOWED_HOME_QUERY_KEYS.has(key)) {
        throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
          message: `Unknown query parameter: "${key}".`,
          details: [
            { field: key, code: 'UNKNOWN_FIELD', message: 'Unknown property' },
          ],
        });
      }
    }

    const locale = this.validateLocale(query.locale);
    let campaignCode: string | undefined;

    if (query.campaignCode !== undefined) {
      if (typeof query.campaignCode !== 'string') {
        throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
          message: 'campaignCode must be a string.',
          details: [
            {
              field: 'campaignCode',
              code: 'INVALID_TYPE',
              message: 'String expected',
            },
          ],
        });
      }
      const trimmed = query.campaignCode.trim();
      if (
        trimmed.length > 0 &&
        (!CAMPAIGN_CODE_REGEX.test(trimmed) ||
          trimmed.length > STOREFRONT_CONSTANTS.MAX_CAMPAIGN_CODE_LENGTH)
      ) {
        throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
          message: `campaignCode must be 1..${STOREFRONT_CONSTANTS.MAX_CAMPAIGN_CODE_LENGTH} alphanumeric/underscore/hyphen characters.`,
          details: [
            {
              field: 'campaignCode',
              code: 'INVALID_FORMAT',
              message: 'Invalid campaign code format',
            },
          ],
        });
      }
      if (trimmed.length > 0) {
        campaignCode = trimmed;
      }
    }

    return { locale, campaignCode };
  }

  /**
   * Validates query parameters for GET /content/campaigns/:code.
   */
  validateCampaignLandingQuery(raw: unknown): CampaignLandingQuery {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
      return { locale: 'en' };
    }

    const query = raw as Record<string, unknown>;

    for (const key of Object.keys(query)) {
      if (!ALLOWED_CAMPAIGN_QUERY_KEYS.has(key)) {
        throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
          message: `Unknown query parameter: "${key}".`,
          details: [
            { field: key, code: 'UNKNOWN_FIELD', message: 'Unknown property' },
          ],
        });
      }
    }

    const locale = this.validateLocale(query.locale);
    return { locale };
  }

  /**
   * Validates publicCode parameter in URL path.
   */
  validateCampaignCodeParam(code: unknown): string {
    if (typeof code !== 'string') {
      throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
        message: 'Campaign code must be a string.',
        details: [
          { field: 'code', code: 'REQUIRED', message: 'String expected' },
        ],
      });
    }

    const trimmed = code.trim();
    if (
      trimmed.length < 1 ||
      trimmed.length > STOREFRONT_CONSTANTS.MAX_CAMPAIGN_CODE_LENGTH ||
      !CAMPAIGN_CODE_REGEX.test(trimmed)
    ) {
      throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
        message: `Campaign code must be 1..${STOREFRONT_CONSTANTS.MAX_CAMPAIGN_CODE_LENGTH} alphanumeric/underscore/hyphen characters.`,
        details: [
          {
            field: 'code',
            code: 'INVALID_FORMAT',
            message: 'Invalid campaign code format',
          },
        ],
      });
    }

    return trimmed;
  }

  private validateLocale(val: unknown): 'en' | 'bn' {
    if (val === undefined || val === null || val === '') {
      return 'en';
    }

    if (typeof val !== 'string' || !ALLOWED_LOCALES.has(val as 'en' | 'bn')) {
      throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
        message: 'Query parameter "locale" must be "en" or "bn".',
        details: [
          {
            field: 'locale',
            code: 'INVALID_ENUM',
            message: 'Locale must be en or bn',
          },
        ],
      });
    }

    return val as 'en' | 'bn';
  }
}
