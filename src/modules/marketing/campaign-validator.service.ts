import { Injectable } from '@nestjs/common';
import { DomainException } from '../platform/errors/domain-exception.js';
import { DOMAIN_ERROR_CODES } from '../platform/errors/error-catalog.js';
import {
  CAMPAIGN_CONSTANTS,
  HEX_COLOR_REGEX,
  PUBLIC_CODE_REGEX,
  UUID_REGEX,
} from './campaign.constants.js';
import type {
  AdminCampaignQuery,
  CampaignPresentation,
  CampaignStatus,
  CreateCampaignInput,
  TargetInput,
  TargetKind,
  UpdateCampaignInput,
  UpdateCampaignTargetsInput,
} from './campaign.types.js';

const VALID_STATUSES: ReadonlySet<CampaignStatus> = new Set([
  'draft',
  'active',
  'paused',
  'ended',
  'archived',
]);

const VALID_TARGET_KINDS: ReadonlySet<TargetKind> = new Set([
  'product',
  'collection',
  'category',
]);

const ALLOWED_CAMPAIGN_FIELDS: ReadonlySet<string> = new Set([
  'publicCode',
  'name',
  'source',
  'medium',
  'startsAt',
  'creative',
  'landingPath',
  'bannerAssetId',
  'presentation',
  'budgetMinor',
  'currency',
  'endsAt',
  'status',
]);

const ALLOWED_PRESENTATION_FIELDS: ReadonlySet<string> = new Set([
  'layout',
  'accentColor',
]);

const ALLOWED_TARGET_FIELDS: ReadonlySet<string> = new Set([
  'kind',
  'targetId',
  'priority',
]);

const ALLOWED_QUERY_FIELDS: ReadonlySet<string> = new Set([
  'cursor',
  'limit',
  'status',
  'q',
]);

@Injectable()
export class CampaignValidatorService {
  /**
   * Validates input for creating a new campaign.
   */
  validateCampaignInput(raw: unknown): CreateCampaignInput {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
      throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
        message: 'Campaign payload must be a non-null object.',
      });
    }

    const payload = raw as Record<string, unknown>;

    // Reject unknown payload keys
    for (const key of Object.keys(payload)) {
      if (!ALLOWED_CAMPAIGN_FIELDS.has(key)) {
        throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
          message: `Unknown field in campaign payload: "${key}".`,
          details: [
            { field: key, code: 'UNKNOWN_FIELD', message: 'Unknown property' },
          ],
        });
      }
    }

    // Required fields
    const publicCode = this.validatePublicCode(payload.publicCode);
    const name = this.validateName(payload.name);
    const source = this.validateSource(payload.source);
    const medium = this.validateMedium(payload.medium);
    const startsAt = this.validateIsoDate(payload.startsAt, 'startsAt', true)!;

    // Optional fields
    const creative =
      payload.creative !== undefined && payload.creative !== null
        ? this.validateCreative(payload.creative)
        : null;

    const landingPath =
      payload.landingPath !== undefined && payload.landingPath !== null
        ? this.validateLandingPath(payload.landingPath)
        : `/campaigns/${publicCode}`;

    const bannerAssetId =
      payload.bannerAssetId !== undefined && payload.bannerAssetId !== null
        ? this.validateUuid(payload.bannerAssetId, 'bannerAssetId')
        : null;

    const presentation =
      payload.presentation !== undefined
        ? this.validatePresentation(payload.presentation)
        : { layout: 'standard' as const };

    const budgetMinor =
      payload.budgetMinor !== undefined
        ? this.validateBudgetMinor(payload.budgetMinor)
        : CAMPAIGN_CONSTANTS.DEFAULT_BUDGET_MINOR;

    const currency =
      payload.currency !== undefined
        ? this.validateCurrency(payload.currency)
        : CAMPAIGN_CONSTANTS.DEFAULT_CURRENCY;

    const endsAt =
      payload.endsAt !== undefined && payload.endsAt !== null
        ? this.validateIsoDate(payload.endsAt, 'endsAt', false)
        : null;

    if (endsAt && new Date(endsAt).getTime() <= new Date(startsAt).getTime()) {
      throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
        message: 'endsAt must be strictly after startsAt.',
        details: [
          {
            field: 'endsAt',
            code: 'INVALID_SCHEDULE',
            message: 'endsAt must be strictly greater than startsAt',
          },
        ],
      });
    }

    const status =
      payload.status !== undefined
        ? this.validateStatus(payload.status)
        : CAMPAIGN_CONSTANTS.DEFAULT_STATUS;

    return {
      publicCode,
      name,
      source,
      medium,
      startsAt,
      creative,
      landingPath,
      bannerAssetId,
      presentation,
      budgetMinor,
      currency,
      endsAt,
      status,
    };
  }

  /**
   * Validates input for patching an existing campaign.
   */
  validateCampaignPatchInput(raw: unknown): UpdateCampaignInput {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
      throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
        message: 'Patch payload must be a non-null object.',
      });
    }

    const payload = raw as Record<string, unknown>;
    const keys = Object.keys(payload);

    if (keys.length === 0) {
      throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
        message: 'Empty PATCH body is not permitted.',
      });
    }

    // Reject unknown payload keys
    for (const key of keys) {
      if (!ALLOWED_CAMPAIGN_FIELDS.has(key)) {
        throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
          message: `Unknown field in campaign patch payload: "${key}".`,
          details: [
            { field: key, code: 'UNKNOWN_FIELD', message: 'Unknown property' },
          ],
        });
      }
    }

    const result: UpdateCampaignInput = {};

    if (payload.publicCode !== undefined) {
      result.publicCode = this.validatePublicCode(payload.publicCode);
    }
    if (payload.name !== undefined) {
      result.name = this.validateName(payload.name);
    }
    if (payload.source !== undefined) {
      result.source = this.validateSource(payload.source);
    }
    if (payload.medium !== undefined) {
      result.medium = this.validateMedium(payload.medium);
    }
    if (payload.startsAt !== undefined) {
      result.startsAt = this.validateIsoDate(
        payload.startsAt,
        'startsAt',
        true,
      )!;
    }
    if (payload.creative !== undefined) {
      result.creative =
        payload.creative !== null
          ? this.validateCreative(payload.creative)
          : null;
    }
    if (payload.landingPath !== undefined) {
      result.landingPath =
        payload.landingPath !== null
          ? this.validateLandingPath(payload.landingPath)
          : null;
    }
    if (payload.bannerAssetId !== undefined) {
      result.bannerAssetId =
        payload.bannerAssetId !== null
          ? this.validateUuid(payload.bannerAssetId, 'bannerAssetId')
          : null;
    }
    if (payload.presentation !== undefined) {
      result.presentation = this.validatePresentation(payload.presentation);
    }
    if (payload.budgetMinor !== undefined) {
      result.budgetMinor = this.validateBudgetMinor(payload.budgetMinor);
    }
    if (payload.currency !== undefined) {
      result.currency = this.validateCurrency(payload.currency);
    }
    if (payload.endsAt !== undefined) {
      result.endsAt =
        payload.endsAt !== null
          ? this.validateIsoDate(payload.endsAt, 'endsAt', false)
          : null;
    }
    if (payload.status !== undefined) {
      result.status = this.validateStatus(payload.status);
    }

    // If both dates provided in patch, check order
    if (
      result.startsAt &&
      result.endsAt &&
      new Date(result.endsAt).getTime() <= new Date(result.startsAt).getTime()
    ) {
      throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
        message: 'endsAt must be strictly after startsAt.',
        details: [
          {
            field: 'endsAt',
            code: 'INVALID_SCHEDULE',
            message: 'endsAt must be strictly greater than startsAt',
          },
        ],
      });
    }

    return result;
  }

  /**
   * Validates target replacement payload for a campaign.
   */
  validateCampaignTargetsInput(raw: unknown): UpdateCampaignTargetsInput {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
      throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
        message: 'Target replacement payload must be a non-null object.',
      });
    }

    const payload = raw as Record<string, unknown>;

    for (const key of Object.keys(payload)) {
      if (key !== 'targets') {
        throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
          message: `Unknown field in targets payload: "${key}".`,
          details: [
            { field: key, code: 'UNKNOWN_FIELD', message: 'Unknown property' },
          ],
        });
      }
    }

    if (!Array.isArray(payload.targets)) {
      throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
        message: 'Property "targets" must be an array.',
        details: [
          { field: 'targets', code: 'INVALID_TYPE', message: 'Array expected' },
        ],
      });
    }

    if (payload.targets.length > CAMPAIGN_CONSTANTS.MAX_TARGETS) {
      throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
        message: `Campaign targets cannot exceed ${CAMPAIGN_CONSTANTS.MAX_TARGETS}. Received: ${payload.targets.length}.`,
        details: [
          {
            field: 'targets',
            code: 'CAPACITY_EXCEEDED',
            message: `Maximum allowed targets is ${CAMPAIGN_CONSTANTS.MAX_TARGETS}`,
          },
        ],
      });
    }

    const seenTargets = new Set<string>();
    const targets: TargetInput[] = [];

    for (let i = 0; i < payload.targets.length; i++) {
      const item = payload.targets[i];
      if (!item || typeof item !== 'object' || Array.isArray(item)) {
        throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
          message: `Target at index ${i} must be a valid object.`,
        });
      }

      const rawItem = item as Record<string, unknown>;
      for (const k of Object.keys(rawItem)) {
        if (!ALLOWED_TARGET_FIELDS.has(k)) {
          throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
            message: `Unknown field "${k}" in target at index ${i}.`,
            details: [
              {
                field: `targets[${i}].${k}`,
                code: 'UNKNOWN_FIELD',
                message: 'Unknown property',
              },
            ],
          });
        }
      }

      if (
        typeof rawItem.kind !== 'string' ||
        !VALID_TARGET_KINDS.has(rawItem.kind as TargetKind)
      ) {
        throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
          message: `Target kind at index ${i} must be one of: ${Array.from(VALID_TARGET_KINDS).join(', ')}.`,
          details: [
            {
              field: `targets[${i}].kind`,
              code: 'INVALID_ENUM',
              message: 'Invalid target kind',
            },
          ],
        });
      }

      const kind = rawItem.kind as TargetKind;
      const targetId = this.validateUuid(
        rawItem.targetId,
        `targets[${i}].targetId`,
      );

      let priority = 0;
      if (rawItem.priority !== undefined) {
        if (
          typeof rawItem.priority !== 'number' ||
          !Number.isInteger(rawItem.priority) ||
          rawItem.priority < CAMPAIGN_CONSTANTS.MIN_TARGET_PRIORITY ||
          rawItem.priority > CAMPAIGN_CONSTANTS.MAX_TARGET_PRIORITY
        ) {
          throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
            message: `Target priority at index ${i} must be an integer between ${CAMPAIGN_CONSTANTS.MIN_TARGET_PRIORITY} and ${CAMPAIGN_CONSTANTS.MAX_TARGET_PRIORITY}.`,
            details: [
              {
                field: `targets[${i}].priority`,
                code: 'OUT_OF_RANGE',
                message: 'Priority out of range',
              },
            ],
          });
        }
        priority = rawItem.priority;
      }

      const dedupeKey = `${kind}:${targetId}`;
      if (seenTargets.has(dedupeKey)) {
        throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
          message: `Duplicate target in payload: ${kind} with ID ${targetId}.`,
          details: [
            {
              field: `targets[${i}]`,
              code: 'DUPLICATE_TARGET',
              message: 'Target already included in update payload',
            },
          ],
        });
      }
      seenTargets.add(dedupeKey);

      targets.push({
        kind,
        targetId,
        priority,
      });
    }

    return { targets };
  }

  /**
   * Validates query parameters for admin campaign search / list.
   */
  validateCampaignQuery(raw: unknown): AdminCampaignQuery {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
      return { limit: CAMPAIGN_CONSTANTS.DEFAULT_LIMIT };
    }

    const query = raw as Record<string, unknown>;

    for (const key of Object.keys(query)) {
      if (!ALLOWED_QUERY_FIELDS.has(key)) {
        throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
          message: `Unknown query parameter: "${key}".`,
          details: [
            { field: key, code: 'UNKNOWN_FIELD', message: 'Unknown property' },
          ],
        });
      }
    }

    let limit: number = CAMPAIGN_CONSTANTS.DEFAULT_LIMIT;
    if (query.limit !== undefined) {
      const parsed = Number(query.limit);
      if (
        !Number.isInteger(parsed) ||
        parsed < 1 ||
        parsed > CAMPAIGN_CONSTANTS.MAX_LIMIT
      ) {
        throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
          message: `Limit must be an integer between 1 and ${CAMPAIGN_CONSTANTS.MAX_LIMIT}.`,
          details: [
            {
              field: 'limit',
              code: 'OUT_OF_RANGE',
              message: 'Limit out of range',
            },
          ],
        });
      }
      limit = parsed;
    }

    let status: CampaignStatus | undefined;
    if (query.status !== undefined) {
      if (
        typeof query.status !== 'string' ||
        !VALID_STATUSES.has(query.status as CampaignStatus)
      ) {
        throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
          message: `Status must be one of: ${Array.from(VALID_STATUSES).join(', ')}.`,
          details: [
            {
              field: 'status',
              code: 'INVALID_ENUM',
              message: 'Invalid campaign status',
            },
          ],
        });
      }
      status = query.status as CampaignStatus;
    }

    let cursor: string | undefined;
    if (query.cursor !== undefined) {
      if (typeof query.cursor !== 'string' || query.cursor.trim() === '') {
        throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
          message: 'Cursor must be a nonempty string.',
          details: [
            {
              field: 'cursor',
              code: 'INVALID_CURSOR',
              message: 'Invalid cursor',
            },
          ],
        });
      }
      cursor = query.cursor.trim();
    }

    let q: string | undefined;
    if (query.q !== undefined) {
      if (typeof query.q !== 'string') {
        throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
          message: 'q must be a string.',
          details: [
            { field: 'q', code: 'INVALID_TYPE', message: 'String expected' },
          ],
        });
      }
      const trimmed = query.q.trim();
      if (trimmed.length > 100) {
        throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
          message: 'q cannot exceed 100 characters.',
          details: [
            { field: 'q', code: 'TOO_LONG', message: 'Query too long' },
          ],
        });
      }
      if (trimmed.length > 0) {
        q = trimmed;
      }
    }

    return {
      limit,
      status,
      cursor,
      q,
    };
  }

  private validatePublicCode(val: unknown): string {
    if (typeof val !== 'string') {
      throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
        message: 'publicCode is required and must be a string.',
        details: [
          { field: 'publicCode', code: 'REQUIRED', message: 'String expected' },
        ],
      });
    }

    const trimmed = val.trim();
    if (
      trimmed.length < 1 ||
      trimmed.length > CAMPAIGN_CONSTANTS.MAX_CODE_LENGTH ||
      !PUBLIC_CODE_REGEX.test(trimmed)
    ) {
      throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
        message: `publicCode must be 1..${CAMPAIGN_CONSTANTS.MAX_CODE_LENGTH} alphanumeric/underscore/hyphen characters.`,
        details: [
          {
            field: 'publicCode',
            code: 'INVALID_FORMAT',
            message: 'Invalid public code format',
          },
        ],
      });
    }

    return trimmed;
  }

  private validateName(val: unknown): string {
    if (typeof val !== 'string') {
      throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
        message: 'name is required and must be a string.',
        details: [
          { field: 'name', code: 'REQUIRED', message: 'String expected' },
        ],
      });
    }

    const trimmed = val.trim();
    if (
      trimmed.length === 0 ||
      trimmed.length > CAMPAIGN_CONSTANTS.MAX_NAME_LENGTH
    ) {
      throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
        message: `name must be between 1 and ${CAMPAIGN_CONSTANTS.MAX_NAME_LENGTH} characters.`,
        details: [
          { field: 'name', code: 'INVALID_LENGTH', message: 'Invalid length' },
        ],
      });
    }

    return trimmed;
  }

  private validateSource(val: unknown): string {
    if (typeof val !== 'string') {
      throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
        message: 'source is required and must be a string.',
        details: [
          { field: 'source', code: 'REQUIRED', message: 'String expected' },
        ],
      });
    }

    const trimmed = val.trim();
    if (
      trimmed.length === 0 ||
      trimmed.length > CAMPAIGN_CONSTANTS.MAX_SOURCE_LENGTH
    ) {
      throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
        message: `source must be between 1 and ${CAMPAIGN_CONSTANTS.MAX_SOURCE_LENGTH} characters.`,
        details: [
          {
            field: 'source',
            code: 'INVALID_LENGTH',
            message: 'Invalid length',
          },
        ],
      });
    }

    return trimmed;
  }

  private validateMedium(val: unknown): string {
    if (typeof val !== 'string') {
      throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
        message: 'medium is required and must be a string.',
        details: [
          { field: 'medium', code: 'REQUIRED', message: 'String expected' },
        ],
      });
    }

    const trimmed = val.trim();
    if (
      trimmed.length === 0 ||
      trimmed.length > CAMPAIGN_CONSTANTS.MAX_MEDIUM_LENGTH
    ) {
      throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
        message: `medium must be between 1 and ${CAMPAIGN_CONSTANTS.MAX_MEDIUM_LENGTH} characters.`,
        details: [
          {
            field: 'medium',
            code: 'INVALID_LENGTH',
            message: 'Invalid length',
          },
        ],
      });
    }

    return trimmed;
  }

  private validateCreative(val: unknown): string {
    if (typeof val !== 'string') {
      throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
        message: 'creative must be a string.',
        details: [
          {
            field: 'creative',
            code: 'INVALID_TYPE',
            message: 'String expected',
          },
        ],
      });
    }

    const trimmed = val.trim();
    if (trimmed.length > CAMPAIGN_CONSTANTS.MAX_CREATIVE_LENGTH) {
      throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
        message: `creative cannot exceed ${CAMPAIGN_CONSTANTS.MAX_CREATIVE_LENGTH} characters.`,
        details: [
          { field: 'creative', code: 'TOO_LONG', message: 'String too long' },
        ],
      });
    }

    return trimmed;
  }

  private validateLandingPath(val: unknown): string {
    if (typeof val !== 'string') {
      throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
        message: 'landingPath must be a string.',
        details: [
          {
            field: 'landingPath',
            code: 'INVALID_TYPE',
            message: 'String expected',
          },
        ],
      });
    }

    const trimmed = val.trim();
    if (
      !trimmed.startsWith('/') ||
      trimmed.startsWith('//') ||
      trimmed.startsWith('/\\') ||
      trimmed.toLowerCase().includes('javascript:') ||
      trimmed.length > CAMPAIGN_CONSTANTS.MAX_LANDING_PATH_LENGTH
    ) {
      throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
        message: `landingPath must be a local URL path starting with a single '/' and <= ${CAMPAIGN_CONSTANTS.MAX_LANDING_PATH_LENGTH} characters.`,
        details: [
          {
            field: 'landingPath',
            code: 'INVALID_URL',
            message: 'Must be a valid local URL path',
          },
        ],
      });
    }

    return trimmed;
  }

  private validateUuid(val: unknown, fieldName: string): string {
    if (typeof val !== 'string' || !UUID_REGEX.test(val.trim())) {
      throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
        message: `${fieldName} must be a valid UUID.`,
        details: [
          {
            field: fieldName,
            code: 'INVALID_UUID',
            message: 'Invalid UUID format',
          },
        ],
      });
    }

    return val.trim().toLowerCase();
  }

  private validateIsoDate(
    val: unknown,
    fieldName: string,
    required: boolean,
  ): string | null {
    if (val === undefined || val === null) {
      if (required) {
        throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
          message: `${fieldName} is required.`,
          details: [
            { field: fieldName, code: 'REQUIRED', message: 'Field required' },
          ],
        });
      }
      return null;
    }

    if (typeof val !== 'string') {
      throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
        message: `${fieldName} must be an ISO 8601 date string.`,
        details: [
          {
            field: fieldName,
            code: 'INVALID_TYPE',
            message: 'String expected',
          },
        ],
      });
    }

    const parsed = Date.parse(val);
    if (Number.isNaN(parsed)) {
      throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
        message: `${fieldName} must be a valid ISO 8601 date timestamp.`,
        details: [
          {
            field: fieldName,
            code: 'INVALID_DATE',
            message: 'Invalid ISO 8601 date',
          },
        ],
      });
    }

    return new Date(parsed).toISOString();
  }

  private validatePresentation(val: unknown): CampaignPresentation {
    if (!val || typeof val !== 'object' || Array.isArray(val)) {
      throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
        message: 'presentation must be an object.',
        details: [
          {
            field: 'presentation',
            code: 'INVALID_TYPE',
            message: 'Object expected',
          },
        ],
      });
    }

    const raw = val as Record<string, unknown>;

    for (const key of Object.keys(raw)) {
      if (!ALLOWED_PRESENTATION_FIELDS.has(key)) {
        throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
          message: `Unknown presentation attribute: "${key}". Allowed: ${Array.from(ALLOWED_PRESENTATION_FIELDS).join(', ')}.`,
          details: [
            {
              field: `presentation.${key}`,
              code: 'UNKNOWN_FIELD',
              message: 'Unknown presentation field',
            },
          ],
        });
      }
    }

    const serialized = JSON.stringify(raw);
    const bytes = Buffer.byteLength(serialized, 'utf8');
    if (bytes > CAMPAIGN_CONSTANTS.MAX_PRESENTATION_BYTES) {
      throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
        message: `presentation size cannot exceed ${CAMPAIGN_CONSTANTS.MAX_PRESENTATION_BYTES} bytes. Received: ${bytes} bytes.`,
        details: [
          {
            field: 'presentation',
            code: 'PAYLOAD_TOO_LARGE',
            message: 'Presentation JSON exceeded byte limit',
          },
        ],
      });
    }

    let layout: 'standard' | 'focused' = 'standard';
    if (raw.layout !== undefined) {
      if (raw.layout !== 'standard' && raw.layout !== 'focused') {
        throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
          message: 'presentation.layout must be "standard" or "focused".',
          details: [
            {
              field: 'presentation.layout',
              code: 'INVALID_ENUM',
              message: 'Invalid layout enum',
            },
          ],
        });
      }
      layout = raw.layout;
    }

    let accentColor: string | undefined;
    if (raw.accentColor !== undefined && raw.accentColor !== null) {
      if (
        typeof raw.accentColor !== 'string' ||
        !HEX_COLOR_REGEX.test(raw.accentColor)
      ) {
        throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
          message:
            'presentation.accentColor must be a valid hex color code matching #RRGGBB.',
          details: [
            {
              field: 'presentation.accentColor',
              code: 'INVALID_FORMAT',
              message: 'Must match #RRGGBB',
            },
          ],
        });
      }
      accentColor = raw.accentColor.toUpperCase();
    }

    return {
      layout,
      ...(accentColor ? { accentColor } : {}),
    };
  }

  private validateBudgetMinor(val: unknown): string {
    let num: number;
    if (typeof val === 'number') {
      num = val;
    } else if (typeof val === 'string') {
      if (!/^\d+$/.test(val.trim())) {
        throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
          message: 'budgetMinor must be a non-negative integer representation.',
          details: [
            {
              field: 'budgetMinor',
              code: 'INVALID_FORMAT',
              message: 'Non-negative integer string or number required',
            },
          ],
        });
      }
      num = Number(val.trim());
    } else {
      throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
        message: 'budgetMinor must be a non-negative integer string or number.',
        details: [
          {
            field: 'budgetMinor',
            code: 'INVALID_TYPE',
            message: 'Integer string or number expected',
          },
        ],
      });
    }

    if (!Number.isSafeInteger(num) || num < 0) {
      throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
        message: 'budgetMinor must be a non-negative safe integer.',
        details: [
          {
            field: 'budgetMinor',
            code: 'OUT_OF_RANGE',
            message: 'Must be >= 0',
          },
        ],
      });
    }

    return String(num);
  }

  private validateCurrency(val: unknown): 'BDT' {
    if (val !== 'BDT') {
      throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
        message: 'Only currency "BDT" is supported at launch.',
        details: [
          {
            field: 'currency',
            code: 'INVALID_CURRENCY',
            message: 'Currency must be BDT',
          },
        ],
      });
    }
    return 'BDT';
  }

  private validateStatus(val: unknown): CampaignStatus {
    if (typeof val !== 'string' || !VALID_STATUSES.has(val as CampaignStatus)) {
      throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
        message: `status must be one of: ${Array.from(VALID_STATUSES).join(', ')}.`,
        details: [
          {
            field: 'status',
            code: 'INVALID_ENUM',
            message: 'Invalid campaign status',
          },
        ],
      });
    }

    return val as CampaignStatus;
  }
}
