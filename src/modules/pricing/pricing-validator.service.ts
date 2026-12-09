import { Injectable } from '@nestjs/common';
import { DomainException } from '../platform/errors/domain-exception.js';
import { DOMAIN_ERROR_CODES } from '../platform/errors/error-catalog.js';
import { parseMoney } from '../platform/finance/money.util.js';
import {
  PRICING_CONSTANTS,
  PERCENTAGE_REGEX,
  UUID_REGEX,
  TRIGGER_TYPES,
  BENEFIT_TYPES,
  TARGET_SCOPES,
  DELIVERY_POLICIES,
  PROMOTION_STATUSES,
  TARGET_KINDS,
  COUPON_STATUSES,
  CUSTOMER_SCOPES,
  COUPON_CODE_REGEX,
} from './pricing.constants.js';
import type {
  BenefitType,
  CouponInput,
  CouponPatchInput,
  CouponQuery,
  CouponRecord,
  CouponStatus,
  CustomerScope,
  DeliveryPolicy,
  PromotionInput,
  PromotionPatchInput,
  PromotionPreviewInput,
  PromotionPreviewItem,
  PromotionQuery,
  PromotionRecord,
  PromotionStatus,
  PromotionTargetRecord,
  PromotionTierInput,
  TargetInput,
  TargetKind,
  TargetScope,
  TriggerType,
} from './pricing.types.js';

const VALID_TRIGGER_TYPES = new Set<string>(TRIGGER_TYPES);
const VALID_BENEFIT_TYPES = new Set<string>(BENEFIT_TYPES);
const VALID_TARGET_SCOPES = new Set<string>(TARGET_SCOPES);
const VALID_DELIVERY_POLICIES = new Set<string>(DELIVERY_POLICIES);
const VALID_PROMOTION_STATUSES = new Set<string>(PROMOTION_STATUSES);
const VALID_TARGET_KINDS = new Set<string>(TARGET_KINDS);
const VALID_COUPON_STATUSES = new Set<string>(COUPON_STATUSES);
const VALID_CUSTOMER_SCOPES = new Set<string>(CUSTOMER_SCOPES);

const ALLOWED_PROMOTION_FIELDS = new Set<string>([
  'name',
  'triggerType',
  'benefitType',
  'startsAt',
  'endsAt',
  'amountMinor',
  'percentage',
  'minSubtotalMinor',
  'minQuantity',
  'maxDiscountMinor',
  'targetScope',
  'targets',
  'tiers',
  'deliveryPolicy',
  'stackingGroup',
  'stackable',
  'priority',
  'status',
]);

const ALLOWED_TARGET_FIELDS = new Set<string>(['kind', 'targetId', 'priority']);

const ALLOWED_TIER_FIELDS = new Set<string>([
  'minQuantity',
  'benefitType',
  'amountMinor',
  'percentage',
]);

const ALLOWED_PREVIEW_FIELDS = new Set<string>([
  'items',
  'deliveryZoneId',
  'deliveryRateId',
  'customerId',
  'couponCode',
  'proposedPromotion',
]);

const ALLOWED_PREVIEW_ITEM_FIELDS = new Set<string>(['variantId', 'quantity']);

const ALLOWED_COUPON_FIELDS = new Set<string>([
  'promotionId',
  'code',
  'campaignId',
  'maxRedemptions',
  'perCustomerLimit',
  'customerScope',
  'customerIds',
  'expiresAt',
  'status',
]);

const ALLOWED_COUPON_QUERY_FIELDS = new Set<string>([
  'limit',
  'cursor',
  'status',
  'code',
]);

@Injectable()
export class PricingValidatorService {
  /**
   * Asserts no unknown fields exist on an input object.
   */
  private assertNoUnknownFields(
    obj: Record<string, unknown>,
    allowed: Set<string>,
    context: string,
  ): void {
    const unknownKeys = Object.keys(obj).filter((key) => !allowed.has(key));
    if (unknownKeys.length > 0) {
      throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
        message: `Unknown fields provided in ${context}: ${unknownKeys.join(', ')}`,
        details: unknownKeys.map((key) => ({
          field: key,
          code: 'UNKNOWN_FIELD',
          message: `Field ${key} is not recognized`,
        })),
      });
    }
  }

  /**
   * Validates a TargetInput item.
   */
  public validateTargetInput(item: unknown, index: number): TargetInput {
    if (!item || typeof item !== 'object' || Array.isArray(item)) {
      throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
        message: `Target at index ${index} must be an object`,
        details: [
          {
            field: `targets[${index}]`,
            code: 'INVALID_TARGET',
            message: 'Target must be an object',
          },
        ],
      });
    }

    const raw = item as Record<string, unknown>;
    this.assertNoUnknownFields(raw, ALLOWED_TARGET_FIELDS, `targets[${index}]`);

    const kind = raw.kind as TargetKind;
    if (!kind || typeof kind !== 'string' || !VALID_TARGET_KINDS.has(kind)) {
      throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
        message: `Target at index ${index} has invalid kind: must be one of ${Array.from(VALID_TARGET_KINDS).join(', ')}`,
        details: [
          {
            field: `targets[${index}].kind`,
            code: 'INVALID_TARGET_KIND',
            message: 'Invalid target kind',
          },
        ],
      });
    }

    const targetId = raw.targetId as string;
    if (
      !targetId ||
      typeof targetId !== 'string' ||
      !UUID_REGEX.test(targetId)
    ) {
      throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
        message: `Target at index ${index} has invalid targetId: must be a valid UUID`,
        details: [
          {
            field: `targets[${index}].targetId`,
            code: 'INVALID_UUID',
            message: 'Invalid targetId UUID',
          },
        ],
      });
    }

    let priority: number | undefined;
    if (raw.priority !== undefined && raw.priority !== null) {
      if (
        typeof raw.priority !== 'number' ||
        !Number.isInteger(raw.priority) ||
        raw.priority < PRICING_CONSTANTS.MIN_TARGET_PRIORITY ||
        raw.priority > PRICING_CONSTANTS.MAX_TARGET_PRIORITY
      ) {
        throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
          message: `Target priority at index ${index} must be an integer between ${PRICING_CONSTANTS.MIN_TARGET_PRIORITY} and ${PRICING_CONSTANTS.MAX_TARGET_PRIORITY}`,
          details: [
            {
              field: `targets[${index}].priority`,
              code: 'INVALID_PRIORITY',
              message: 'Invalid target priority',
            },
          ],
        });
      }
      priority = raw.priority;
    }

    return {
      kind,
      targetId,
      ...(priority !== undefined ? { priority } : {}),
    };
  }

  /**
   * Validates a PromotionTierInput item.
   */
  public validateTierInput(item: unknown, index: number): PromotionTierInput {
    if (!item || typeof item !== 'object' || Array.isArray(item)) {
      throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
        message: `Tier at index ${index} must be an object`,
        details: [
          {
            field: `tiers[${index}]`,
            code: 'INVALID_TIER',
            message: 'Tier must be an object',
          },
        ],
      });
    }

    const raw = item as Record<string, unknown>;
    this.assertNoUnknownFields(raw, ALLOWED_TIER_FIELDS, `tiers[${index}]`);

    const minQuantity = raw.minQuantity;
    if (
      typeof minQuantity !== 'number' ||
      !Number.isInteger(minQuantity) ||
      minQuantity <= 0
    ) {
      throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
        message: `Tier at index ${index} minQuantity must be a positive integer`,
        details: [
          {
            field: `tiers[${index}].minQuantity`,
            code: 'INVALID_QUANTITY',
            message: 'minQuantity must be > 0',
          },
        ],
      });
    }

    const benefitType = raw.benefitType;
    if (benefitType !== 'fixed' && benefitType !== 'percentage') {
      throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
        message: `Tier at index ${index} benefitType must be 'fixed' or 'percentage'`,
        details: [
          {
            field: `tiers[${index}].benefitType`,
            code: 'INVALID_BENEFIT_TYPE',
            message: 'Invalid tier benefitType',
          },
        ],
      });
    }

    if (benefitType === 'fixed') {
      if (raw.percentage !== undefined && raw.percentage !== null) {
        throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
          message: `Fixed tier at index ${index} cannot specify percentage`,
          details: [
            {
              field: `tiers[${index}].percentage`,
              code: 'FORBIDDEN_FIELD',
              message: 'percentage is forbidden for fixed tier',
            },
          ],
        });
      }
      if (raw.amountMinor === undefined || raw.amountMinor === null) {
        throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
          message: `Fixed tier at index ${index} requires amountMinor`,
          details: [
            {
              field: `tiers[${index}].amountMinor`,
              code: 'REQUIRED_FIELD',
              message: 'amountMinor required for fixed tier',
            },
          ],
        });
      }
      parseMoney(String(raw.amountMinor));
      return {
        minQuantity,
        benefitType: 'fixed',
        amountMinor: String(raw.amountMinor),
      };
    } else {
      if (raw.amountMinor !== undefined && raw.amountMinor !== null) {
        throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
          message: `Percentage tier at index ${index} cannot specify amountMinor`,
          details: [
            {
              field: `tiers[${index}].amountMinor`,
              code: 'FORBIDDEN_FIELD',
              message: 'amountMinor is forbidden for percentage tier',
            },
          ],
        });
      }
      if (
        raw.percentage === undefined ||
        raw.percentage === null ||
        typeof raw.percentage !== 'string' ||
        !PERCENTAGE_REGEX.test(raw.percentage)
      ) {
        throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
          message: `Percentage tier at index ${index} requires valid decimal percentage string (0..100)`,
          details: [
            {
              field: `tiers[${index}].percentage`,
              code: 'REQUIRED_FIELD',
              message: 'percentage required for percentage tier',
            },
          ],
        });
      }
      const numPct = parseFloat(raw.percentage);
      if (numPct < 0 || numPct > 100) {
        throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
          message: `Percentage tier at index ${index} must be between 0 and 100`,
          details: [
            {
              field: `tiers[${index}].percentage`,
              code: 'OUT_OF_RANGE',
              message: 'percentage must be between 0 and 100',
            },
          ],
        });
      }
      return {
        minQuantity,
        benefitType: 'percentage',
        percentage: raw.percentage,
      };
    }
  }

  /**
   * Validates full PromotionInput for creation.
   */
  public validateCreatePromotionInput(input: unknown): PromotionInput {
    if (!input || typeof input !== 'object' || Array.isArray(input)) {
      throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
        message: 'Promotion input must be a non-null object',
        details: [
          {
            field: 'body',
            code: 'INVALID_BODY',
            message: 'Body must be an object',
          },
        ],
      });
    }

    const raw = input as Record<string, unknown>;
    this.assertNoUnknownFields(raw, ALLOWED_PROMOTION_FIELDS, 'PromotionInput');

    // Name
    const name = raw.name;
    if (
      typeof name !== 'string' ||
      name.trim().length === 0 ||
      name.length > PRICING_CONSTANTS.MAX_NAME_LENGTH
    ) {
      throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
        message: `Promotion name must be a string between 1 and ${PRICING_CONSTANTS.MAX_NAME_LENGTH} characters`,
        details: [
          {
            field: 'name',
            code: 'INVALID_NAME',
            message: 'Invalid promotion name',
          },
        ],
      });
    }

    // Trigger Type
    const triggerType = raw.triggerType as TriggerType;
    if (
      !triggerType ||
      typeof triggerType !== 'string' ||
      !VALID_TRIGGER_TYPES.has(triggerType)
    ) {
      throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
        message: `triggerType must be one of: ${Array.from(VALID_TRIGGER_TYPES).join(', ')}`,
        details: [
          {
            field: 'triggerType',
            code: 'INVALID_TRIGGER_TYPE',
            message: 'Invalid triggerType',
          },
        ],
      });
    }

    // Benefit Type
    const benefitType = raw.benefitType as BenefitType;
    if (
      !benefitType ||
      typeof benefitType !== 'string' ||
      !VALID_BENEFIT_TYPES.has(benefitType)
    ) {
      throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
        message: `benefitType must be one of: ${Array.from(VALID_BENEFIT_TYPES).join(', ')}`,
        details: [
          {
            field: 'benefitType',
            code: 'INVALID_BENEFIT_TYPE',
            message: 'Invalid benefitType',
          },
        ],
      });
    }

    // StartsAt
    const startsAt = raw.startsAt;
    if (typeof startsAt !== 'string' || isNaN(Date.parse(startsAt))) {
      throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
        message: 'startsAt must be a valid ISO 8601 timestamp string',
        details: [
          {
            field: 'startsAt',
            code: 'INVALID_TIMESTAMP',
            message: 'Invalid startsAt timestamp',
          },
        ],
      });
    }
    const startsAtDate = new Date(startsAt);

    // EndsAt
    let endsAt: string | null = null;
    if (raw.endsAt !== undefined && raw.endsAt !== null) {
      if (typeof raw.endsAt !== 'string' || isNaN(Date.parse(raw.endsAt))) {
        throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
          message: 'endsAt must be a valid ISO 8601 timestamp string',
          details: [
            {
              field: 'endsAt',
              code: 'INVALID_TIMESTAMP',
              message: 'Invalid endsAt timestamp',
            },
          ],
        });
      }
      const endsAtDate = new Date(raw.endsAt);
      if (endsAtDate <= startsAtDate) {
        throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
          message: 'endsAt must be strictly greater than startsAt',
          details: [
            {
              field: 'endsAt',
              code: 'INVALID_RANGE',
              message: 'endsAt must be > startsAt',
            },
          ],
        });
      }
      endsAt = raw.endsAt;
    }

    // Status
    let status: PromotionStatus = PRICING_CONSTANTS.DEFAULT_STATUS;
    if (raw.status !== undefined && raw.status !== null) {
      if (
        typeof raw.status !== 'string' ||
        !VALID_PROMOTION_STATUSES.has(raw.status as PromotionStatus)
      ) {
        throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
          message: `status must be one of: ${Array.from(VALID_PROMOTION_STATUSES).join(', ')}`,
          details: [
            {
              field: 'status',
              code: 'INVALID_STATUS',
              message: 'Invalid status',
            },
          ],
        });
      }
      status = raw.status as PromotionStatus;
    }

    // MinSubtotalMinor
    let minSubtotalMinor: string = PRICING_CONSTANTS.DEFAULT_MIN_SUBTOTAL_MINOR;
    if (raw.minSubtotalMinor !== undefined && raw.minSubtotalMinor !== null) {
      parseMoney(String(raw.minSubtotalMinor));
      minSubtotalMinor = String(raw.minSubtotalMinor);
    }

    // MinQuantity
    let minQuantity: number = PRICING_CONSTANTS.DEFAULT_MIN_QUANTITY;
    if (raw.minQuantity !== undefined && raw.minQuantity !== null) {
      if (
        typeof raw.minQuantity !== 'number' ||
        !Number.isInteger(raw.minQuantity) ||
        raw.minQuantity <= 0
      ) {
        throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
          message: 'minQuantity must be a positive integer (> 0)',
          details: [
            {
              field: 'minQuantity',
              code: 'INVALID_QUANTITY',
              message: 'minQuantity must be > 0',
            },
          ],
        });
      }
      minQuantity = raw.minQuantity;
    }

    // MaxDiscountMinor
    let maxDiscountMinor: string | null = null;
    if (raw.maxDiscountMinor !== undefined && raw.maxDiscountMinor !== null) {
      parseMoney(String(raw.maxDiscountMinor));
      maxDiscountMinor = String(raw.maxDiscountMinor);
    }

    // Priority
    let priority: number = PRICING_CONSTANTS.DEFAULT_PRIORITY;
    if (raw.priority !== undefined && raw.priority !== null) {
      if (typeof raw.priority !== 'number' || !Number.isInteger(raw.priority)) {
        throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
          message: 'priority must be an integer',
          details: [
            {
              field: 'priority',
              code: 'INVALID_PRIORITY',
              message: 'priority must be an integer',
            },
          ],
        });
      }
      priority = raw.priority;
    }

    // Stackable
    let stackable: boolean = PRICING_CONSTANTS.DEFAULT_STACKABLE;
    if (raw.stackable !== undefined && raw.stackable !== null) {
      if (typeof raw.stackable !== 'boolean') {
        throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
          message: 'stackable must be a boolean',
          details: [
            {
              field: 'stackable',
              code: 'INVALID_BOOLEAN',
              message: 'stackable must be a boolean',
            },
          ],
        });
      }
      stackable = raw.stackable;
    }

    // TargetScope
    let targetScope: TargetScope = PRICING_CONSTANTS.DEFAULT_TARGET_SCOPE;
    if (raw.targetScope !== undefined && raw.targetScope !== null) {
      if (
        typeof raw.targetScope !== 'string' ||
        !VALID_TARGET_SCOPES.has(raw.targetScope as TargetScope)
      ) {
        throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
          message: `targetScope must be one of: ${Array.from(VALID_TARGET_SCOPES).join(', ')}`,
          details: [
            {
              field: 'targetScope',
              code: 'INVALID_TARGET_SCOPE',
              message: 'Invalid targetScope',
            },
          ],
        });
      }
      targetScope = raw.targetScope as TargetScope;
    }

    // DeliveryPolicy
    let deliveryPolicy: DeliveryPolicy =
      PRICING_CONSTANTS.DEFAULT_DELIVERY_POLICY;
    if (raw.deliveryPolicy !== undefined && raw.deliveryPolicy !== null) {
      if (
        typeof raw.deliveryPolicy !== 'string' ||
        !VALID_DELIVERY_POLICIES.has(raw.deliveryPolicy as DeliveryPolicy)
      ) {
        throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
          message: `deliveryPolicy must be one of: ${Array.from(VALID_DELIVERY_POLICIES).join(', ')}`,
          details: [
            {
              field: 'deliveryPolicy',
              code: 'INVALID_DELIVERY_POLICY',
              message: 'Invalid deliveryPolicy',
            },
          ],
        });
      }
      deliveryPolicy = raw.deliveryPolicy as DeliveryPolicy;
    }

    // StackingGroup
    let stackingGroup: string | null = null;
    if (raw.stackingGroup !== undefined && raw.stackingGroup !== null) {
      if (
        typeof raw.stackingGroup !== 'string' ||
        raw.stackingGroup.length > 64
      ) {
        throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
          message: 'stackingGroup must be a string up to 64 characters',
          details: [
            {
              field: 'stackingGroup',
              code: 'INVALID_STACKING_GROUP',
              message: 'Invalid stackingGroup',
            },
          ],
        });
      }
      stackingGroup = raw.stackingGroup;
    }

    // Benefit-specific coherence
    let amountMinor: string | null = null;
    let percentage: string | null = null;

    if (benefitType === 'fixed') {
      if (raw.percentage !== undefined && raw.percentage !== null) {
        throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
          message: 'percentage is forbidden for fixed benefitType',
          details: [
            {
              field: 'percentage',
              code: 'FORBIDDEN_FIELD',
              message: 'percentage is forbidden for fixed benefitType',
            },
          ],
        });
      }
      if (raw.amountMinor === undefined || raw.amountMinor === null) {
        throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
          message: 'amountMinor is required for fixed benefitType',
          details: [
            {
              field: 'amountMinor',
              code: 'REQUIRED_FIELD',
              message: 'amountMinor is required for fixed benefitType',
            },
          ],
        });
      }
      const parsedAmount = parseMoney(String(raw.amountMinor));
      if (parsedAmount <= 0n) {
        throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
          message: 'amountMinor must be greater than 0 for fixed benefitType',
          details: [
            {
              field: 'amountMinor',
              code: 'INVALID_AMOUNT',
              message: 'amountMinor must be > 0',
            },
          ],
        });
      }
      amountMinor = String(raw.amountMinor);
    } else if (benefitType === 'percentage') {
      if (raw.amountMinor !== undefined && raw.amountMinor !== null) {
        throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
          message: 'amountMinor is forbidden for percentage benefitType',
          details: [
            {
              field: 'amountMinor',
              code: 'FORBIDDEN_FIELD',
              message: 'amountMinor is forbidden for percentage benefitType',
            },
          ],
        });
      }
      if (
        raw.percentage === undefined ||
        raw.percentage === null ||
        typeof raw.percentage !== 'string' ||
        !PERCENTAGE_REGEX.test(raw.percentage)
      ) {
        throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
          message:
            'percentage is required for percentage benefitType (0..100 with <= 4 decimal places)',
          details: [
            {
              field: 'percentage',
              code: 'REQUIRED_FIELD',
              message: 'percentage is required for percentage benefitType',
            },
          ],
        });
      }
      const numPct = parseFloat(raw.percentage);
      if (numPct < 0 || numPct > 100) {
        throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
          message: 'percentage must be between 0 and 100',
          details: [
            {
              field: 'percentage',
              code: 'OUT_OF_RANGE',
              message: 'percentage must be between 0 and 100',
            },
          ],
        });
      }
      percentage = raw.percentage;
    } else if (benefitType === 'free_delivery') {
      if (raw.amountMinor !== undefined && raw.amountMinor !== null) {
        throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
          message: 'amountMinor is forbidden for free_delivery benefitType',
          details: [
            {
              field: 'amountMinor',
              code: 'FORBIDDEN_FIELD',
              message: 'amountMinor forbidden for free_delivery',
            },
          ],
        });
      }
      if (raw.percentage !== undefined && raw.percentage !== null) {
        throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
          message: 'percentage is forbidden for free_delivery benefitType',
          details: [
            {
              field: 'percentage',
              code: 'FORBIDDEN_FIELD',
              message: 'percentage forbidden for free_delivery',
            },
          ],
        });
      }
      if (deliveryPolicy === 'none') {
        throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
          message:
            "free_delivery benefitType requires deliveryPolicy to be 'eligible_items' or 'whole_order'",
          details: [
            {
              field: 'deliveryPolicy',
              code: 'INVALID_DELIVERY_POLICY',
              message: "deliveryPolicy cannot be 'none' for free_delivery",
            },
          ],
        });
      }
    } else if (benefitType === 'quantity_tier') {
      if (raw.amountMinor !== undefined && raw.amountMinor !== null) {
        throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
          message:
            'amountMinor is forbidden on root of quantity_tier benefitType',
          details: [
            {
              field: 'amountMinor',
              code: 'FORBIDDEN_FIELD',
              message: 'amountMinor forbidden on root for quantity_tier',
            },
          ],
        });
      }
      if (raw.percentage !== undefined && raw.percentage !== null) {
        throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
          message:
            'percentage is forbidden on root of quantity_tier benefitType',
          details: [
            {
              field: 'percentage',
              code: 'FORBIDDEN_FIELD',
              message: 'percentage forbidden on root for quantity_tier',
            },
          ],
        });
      }
    }

    // Tiers validation
    let validatedTiers: PromotionTierInput[] | undefined;
    if (raw.tiers !== undefined && raw.tiers !== null) {
      if (!Array.isArray(raw.tiers)) {
        throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
          message: 'tiers must be an array of PromotionTier',
          details: [
            {
              field: 'tiers',
              code: 'INVALID_TIERS',
              message: 'tiers must be an array',
            },
          ],
        });
      }
      if (raw.tiers.length > 10) {
        throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
          message: 'A promotion can have at most 10 tiers',
          details: [
            {
              field: 'tiers',
              code: 'EXCEEDED_LIMIT',
              message: 'At most 10 tiers allowed',
            },
          ],
        });
      }
      validatedTiers = raw.tiers.map((t, idx) =>
        this.validateTierInput(t, idx),
      );
      // Verify strictly increasing minQuantity
      for (let i = 1; i < validatedTiers.length; i++) {
        if (
          validatedTiers[i].minQuantity <= validatedTiers[i - 1].minQuantity
        ) {
          throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
            message:
              'Promotion tiers must have strictly increasing minQuantity',
            details: [
              {
                field: `tiers[${i}].minQuantity`,
                code: 'NOT_STRICTLY_INCREASING',
                message: 'Tier quantities must strictly increase',
              },
            ],
          });
        }
      }
    }

    // Targets validation
    let validatedTargets: TargetInput[] | undefined;
    if (targetScope === 'selected') {
      if (
        !raw.targets ||
        !Array.isArray(raw.targets) ||
        raw.targets.length === 0
      ) {
        throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
          message:
            "selected targetScope requires a non-empty 'targets' array (1..100 targets)",
          details: [
            {
              field: 'targets',
              code: 'REQUIRED_FIELD',
              message: 'targets array required for selected scope',
            },
          ],
        });
      }
      if (raw.targets.length > PRICING_CONSTANTS.MAX_TARGETS) {
        throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
          message: `selected targetScope allows at most ${PRICING_CONSTANTS.MAX_TARGETS} targets`,
          details: [
            {
              field: 'targets',
              code: 'EXCEEDED_LIMIT',
              message: `At most ${PRICING_CONSTANTS.MAX_TARGETS} targets allowed`,
            },
          ],
        });
      }

      const seen = new Set<string>();
      validatedTargets = raw.targets.map((t, idx) => {
        const validated = this.validateTargetInput(t, idx);
        const key = `${validated.kind}:${validated.targetId}`;
        if (seen.has(key)) {
          throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
            message: `Duplicate target in list: ${key}`,
            details: [
              {
                field: `targets[${idx}]`,
                code: 'DUPLICATE_TARGET',
                message: 'Duplicate target specified',
              },
            ],
          });
        }
        seen.add(key);
        return validated;
      });
    } else {
      // targetScope === 'all'
      if (
        raw.targets !== undefined &&
        raw.targets !== null &&
        Array.isArray(raw.targets) &&
        raw.targets.length > 0
      ) {
        throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
          message: "targets array is forbidden when targetScope is 'all'",
          details: [
            {
              field: 'targets',
              code: 'FORBIDDEN_FIELD',
              message: "targets forbidden for 'all' scope",
            },
          ],
        });
      }
    }

    // Activation completeness check
    if (
      status === 'active' &&
      targetScope === 'selected' &&
      (!validatedTargets || validatedTargets.length === 0)
    ) {
      throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
        message: 'Cannot activate a selected-scope promotion with no targets',
        details: [
          {
            field: 'status',
            code: 'INCOMPLETE_TARGETS',
            message: 'Activation requires at least one target',
          },
        ],
      });
    }

    return {
      name: name.trim(),
      triggerType,
      benefitType,
      startsAt,
      endsAt,
      amountMinor,
      percentage,
      minSubtotalMinor,
      minQuantity,
      maxDiscountMinor,
      targetScope,
      targets: validatedTargets,
      tiers: validatedTiers,
      deliveryPolicy,
      stackingGroup,
      stackable,
      priority,
      status,
    };
  }

  /**
   * Validates partial PromotionPatchInput against an existing PromotionRecord and its targets.
   */
  public validatePatchPromotionInput(
    patch: unknown,
    current: PromotionRecord,
    currentTargets: PromotionTargetRecord[],
  ): PromotionInput {
    if (!patch || typeof patch !== 'object' || Array.isArray(patch)) {
      throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
        message: 'Promotion patch input must be a non-null object',
        details: [
          {
            field: 'body',
            code: 'INVALID_BODY',
            message: 'Body must be an object',
          },
        ],
      });
    }

    const raw = patch as Record<string, unknown>;
    this.assertNoUnknownFields(
      raw,
      ALLOWED_PROMOTION_FIELDS,
      'PromotionPatchInput',
    );

    // Convert current target records to TargetInput format for merging
    const currentTargetsAsInput: TargetInput[] = currentTargets.map((t) => {
      let kind: TargetKind = 'product';
      let targetId = t.product_id ?? '';
      if (t.category_id) {
        kind = 'category';
        targetId = t.category_id;
      } else if (t.collection_id) {
        kind = 'collection';
        targetId = t.collection_id;
      }
      return { kind, targetId };
    });

    // Merge current record with incoming patch fields
    const merged: Record<string, unknown> = {
      name: raw.name !== undefined ? raw.name : current.name,
      triggerType:
        raw.triggerType !== undefined ? raw.triggerType : current.trigger_type,
      benefitType:
        raw.benefitType !== undefined ? raw.benefitType : current.benefit_type,
      startsAt: raw.startsAt !== undefined ? raw.startsAt : current.starts_at,
      endsAt: raw.endsAt !== undefined ? raw.endsAt : current.ends_at,
      amountMinor:
        raw.amountMinor !== undefined ? raw.amountMinor : current.amount_minor,
      percentage:
        raw.percentage !== undefined ? raw.percentage : current.percentage,
      minSubtotalMinor:
        raw.minSubtotalMinor !== undefined
          ? raw.minSubtotalMinor
          : current.min_subtotal_minor,
      minQuantity:
        raw.minQuantity !== undefined ? raw.minQuantity : current.min_quantity,
      maxDiscountMinor:
        raw.maxDiscountMinor !== undefined
          ? raw.maxDiscountMinor
          : current.max_discount_minor,
      targetScope:
        raw.targetScope !== undefined ? raw.targetScope : current.target_scope,
      targets:
        raw.targets !== undefined
          ? raw.targets
          : current.target_scope === 'selected'
            ? currentTargetsAsInput
            : undefined,
      tiers: raw.tiers !== undefined ? raw.tiers : undefined,
      deliveryPolicy:
        raw.deliveryPolicy !== undefined
          ? raw.deliveryPolicy
          : current.delivery_policy,
      stackingGroup:
        raw.stackingGroup !== undefined
          ? raw.stackingGroup
          : current.stacking_group,
      stackable:
        raw.stackable !== undefined ? raw.stackable : current.stackable,
      priority: raw.priority !== undefined ? raw.priority : current.priority,
      status: raw.status !== undefined ? raw.status : current.status,
    };

    // If benefitType is being changed, clear out inappropriate field from previous type if not explicitly supplied
    if (
      raw.benefitType !== undefined &&
      raw.benefitType !== current.benefit_type
    ) {
      if (raw.benefitType === 'fixed' && raw.percentage === undefined) {
        merged.percentage = null;
      } else if (
        raw.benefitType === 'percentage' &&
        raw.amountMinor === undefined
      ) {
        merged.amountMinor = null;
      }
    }

    // If targetScope is being changed to 'all', clear targets
    if (raw.targetScope === 'all') {
      merged.targets = undefined;
    }

    // Validate the merged object as a complete create input
    return this.validateCreatePromotionInput(merged);
  }

  /**
   * Validates list query parameters.
   */
  public validatePromotionQuery(query: unknown): PromotionQuery {
    if (!query || typeof query !== 'object') {
      return { limit: PRICING_CONSTANTS.DEFAULT_LIMIT };
    }

    const raw = query as Record<string, unknown>;
    let limit: number = PRICING_CONSTANTS.DEFAULT_LIMIT;
    if (raw.limit !== undefined && raw.limit !== null) {
      const parsed =
        typeof raw.limit === 'number'
          ? raw.limit
          : parseInt(String(raw.limit), 10);
      if (isNaN(parsed) || parsed < 1 || parsed > PRICING_CONSTANTS.MAX_LIMIT) {
        throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
          message: `limit must be an integer between 1 and ${PRICING_CONSTANTS.MAX_LIMIT}`,
          details: [
            { field: 'limit', code: 'INVALID_LIMIT', message: 'Invalid limit' },
          ],
        });
      }
      limit = parsed;
    }

    let cursor: string | undefined;
    if (raw.cursor !== undefined && raw.cursor !== null) {
      if (typeof raw.cursor !== 'string' || raw.cursor.trim().length === 0) {
        throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
          message: 'cursor must be a non-empty string',
          details: [
            {
              field: 'cursor',
              code: 'INVALID_CURSOR',
              message: 'Invalid cursor',
            },
          ],
        });
      }
      cursor = raw.cursor;
    }

    let triggerType: TriggerType | undefined;
    if (raw.triggerType !== undefined && raw.triggerType !== null) {
      if (
        typeof raw.triggerType !== 'string' ||
        !VALID_TRIGGER_TYPES.has(raw.triggerType as TriggerType)
      ) {
        throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
          message: `triggerType must be one of: ${Array.from(VALID_TRIGGER_TYPES).join(', ')}`,
          details: [
            {
              field: 'triggerType',
              code: 'INVALID_TRIGGER_TYPE',
              message: 'Invalid triggerType',
            },
          ],
        });
      }
      triggerType = raw.triggerType as TriggerType;
    }

    let status: PromotionStatus | undefined;
    if (raw.status !== undefined && raw.status !== null) {
      if (
        typeof raw.status !== 'string' ||
        !VALID_PROMOTION_STATUSES.has(raw.status as PromotionStatus)
      ) {
        throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
          message: `status must be one of: ${Array.from(VALID_PROMOTION_STATUSES).join(', ')}`,
          details: [
            {
              field: 'status',
              code: 'INVALID_STATUS',
              message: 'Invalid status',
            },
          ],
        });
      }
      status = raw.status as PromotionStatus;
    }

    return { limit, cursor, triggerType, status };
  }

  /**
   * Validates PromotionPreviewInput for POST /admin/promotions/preview.
   */
  public validatePromotionPreviewInput(input: unknown): PromotionPreviewInput {
    if (!input || typeof input !== 'object' || Array.isArray(input)) {
      throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
        message: 'PromotionPreviewInput must be a non-null object',
        details: [
          {
            field: 'body',
            code: 'INVALID_BODY',
            message: 'Body must be an object',
          },
        ],
      });
    }

    const raw = input as Record<string, unknown>;
    this.assertNoUnknownFields(
      raw,
      ALLOWED_PREVIEW_FIELDS,
      'PromotionPreviewInput',
    );

    if (!raw.items || !Array.isArray(raw.items) || raw.items.length === 0) {
      throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
        message: 'items array is required and must not be empty',
        details: [
          {
            field: 'items',
            code: 'REQUIRED_FIELD',
            message: 'items must be a non-empty array',
          },
        ],
      });
    }

    if (raw.items.length > PRICING_CONSTANTS.MAX_CART_LINES) {
      throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
        message: `items array exceeds maximum ceiling of ${PRICING_CONSTANTS.MAX_CART_LINES} items`,
        details: [
          {
            field: 'items',
            code: 'EXCEEDED_CEILING',
            message: `At most ${PRICING_CONSTANTS.MAX_CART_LINES} items allowed`,
          },
        ],
      });
    }

    const items: PromotionPreviewItem[] = raw.items.map((it, idx) => {
      if (!it || typeof it !== 'object' || Array.isArray(it)) {
        throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
          message: `items[${idx}] must be an object`,
          details: [
            {
              field: `items[${idx}]`,
              code: 'INVALID_ITEM',
              message: 'Item must be an object',
            },
          ],
        });
      }
      const rawItem = it as Record<string, unknown>;
      this.assertNoUnknownFields(
        rawItem,
        ALLOWED_PREVIEW_ITEM_FIELDS,
        `items[${idx}]`,
      );

      const variantId = rawItem.variantId;
      if (typeof variantId !== 'string' || !UUID_REGEX.test(variantId)) {
        throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
          message: `items[${idx}].variantId must be a valid UUID`,
          details: [
            {
              field: `items[${idx}].variantId`,
              code: 'INVALID_UUID',
              message: 'Invalid variant UUID',
            },
          ],
        });
      }

      const quantity = rawItem.quantity;
      if (
        typeof quantity !== 'number' ||
        !Number.isInteger(quantity) ||
        quantity <= 0
      ) {
        throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
          message: `items[${idx}].quantity must be a positive integer`,
          details: [
            {
              field: `items[${idx}].quantity`,
              code: 'INVALID_QUANTITY',
              message: 'Quantity must be > 0',
            },
          ],
        });
      }

      return { variantId, quantity };
    });

    const deliveryZoneId = raw.deliveryZoneId;
    if (
      typeof deliveryZoneId !== 'string' ||
      !UUID_REGEX.test(deliveryZoneId)
    ) {
      throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
        message: 'deliveryZoneId must be a valid UUID',
        details: [
          {
            field: 'deliveryZoneId',
            code: 'INVALID_UUID',
            message: 'Invalid deliveryZoneId UUID',
          },
        ],
      });
    }

    let deliveryRateId: string | undefined;
    if (raw.deliveryRateId !== undefined && raw.deliveryRateId !== null) {
      if (
        typeof raw.deliveryRateId !== 'string' ||
        !UUID_REGEX.test(raw.deliveryRateId)
      ) {
        throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
          message: 'deliveryRateId must be a valid UUID',
          details: [
            {
              field: 'deliveryRateId',
              code: 'INVALID_UUID',
              message: 'Invalid deliveryRateId UUID',
            },
          ],
        });
      }
      deliveryRateId = raw.deliveryRateId;
    }

    let customerId: string | null = null;
    if (raw.customerId !== undefined && raw.customerId !== null) {
      if (
        typeof raw.customerId !== 'string' ||
        !UUID_REGEX.test(raw.customerId)
      ) {
        throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
          message: 'customerId must be a valid UUID',
          details: [
            {
              field: 'customerId',
              code: 'INVALID_UUID',
              message: 'Invalid customerId UUID',
            },
          ],
        });
      }
      customerId = raw.customerId;
    }

    let couponCode: string | null = null;
    if (raw.couponCode !== undefined && raw.couponCode !== null) {
      if (
        typeof raw.couponCode !== 'string' ||
        raw.couponCode.trim().length === 0 ||
        raw.couponCode.trim().length > PRICING_CONSTANTS.MAX_COUPON_CODE_LENGTH
      ) {
        throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
          message: `couponCode must be a string up to ${PRICING_CONSTANTS.MAX_COUPON_CODE_LENGTH} characters`,
          details: [
            {
              field: 'couponCode',
              code: 'INVALID_COUPON_CODE',
              message: 'Invalid coupon code format',
            },
          ],
        });
      }
      couponCode = raw.couponCode.trim().toUpperCase();
    }

    let proposedPromotion: PromotionInput | undefined;
    if (raw.proposedPromotion !== undefined && raw.proposedPromotion !== null) {
      proposedPromotion = this.validateCreatePromotionInput(
        raw.proposedPromotion,
      );
    }

    return {
      items,
      deliveryZoneId,
      deliveryRateId,
      customerId,
      couponCode,
      proposedPromotion,
    };
  }

  /**
   * Validates CouponInput for creation.
   */
  public validateCouponInput(input: unknown): CouponInput {
    if (!input || typeof input !== 'object' || Array.isArray(input)) {
      throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
        message: 'Coupon input must be a non-null object',
        details: [
          {
            field: 'body',
            code: 'INVALID_BODY',
            message: 'Body must be an object',
          },
        ],
      });
    }

    const raw = input as Record<string, unknown>;
    this.assertNoUnknownFields(raw, ALLOWED_COUPON_FIELDS, 'CouponInput');

    const promotionId = raw.promotionId;
    if (typeof promotionId !== 'string' || !UUID_REGEX.test(promotionId)) {
      throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
        message: 'promotionId must be a valid UUID',
        details: [
          {
            field: 'promotionId',
            code: 'INVALID_UUID',
            message: 'Invalid promotionId UUID',
          },
        ],
      });
    }

    const code = raw.code;
    if (
      typeof code !== 'string' ||
      code.trim().length === 0 ||
      code.trim().length > PRICING_CONSTANTS.MAX_COUPON_CODE_LENGTH
    ) {
      throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
        message: `code must be a non-empty string up to ${PRICING_CONSTANTS.MAX_COUPON_CODE_LENGTH} characters`,
        details: [
          {
            field: 'code',
            code: 'INVALID_CODE',
            message: 'Invalid coupon code length',
          },
        ],
      });
    }
    const normalizedCode = code.trim().toUpperCase();
    if (!COUPON_CODE_REGEX.test(normalizedCode)) {
      throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
        message:
          'code must contain only alphanumeric characters, underscores, or hyphens',
        details: [
          {
            field: 'code',
            code: 'INVALID_FORMAT',
            message: 'Coupon code format is invalid',
          },
        ],
      });
    }

    let campaignId: string | null = null;
    if (raw.campaignId !== undefined && raw.campaignId !== null) {
      if (
        typeof raw.campaignId !== 'string' ||
        !UUID_REGEX.test(raw.campaignId)
      ) {
        throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
          message: 'campaignId must be a valid UUID',
          details: [
            {
              field: 'campaignId',
              code: 'INVALID_UUID',
              message: 'Invalid campaignId UUID',
            },
          ],
        });
      }
      campaignId = raw.campaignId;
    }

    let maxRedemptions: number | null = null;
    if (raw.maxRedemptions !== undefined && raw.maxRedemptions !== null) {
      if (
        typeof raw.maxRedemptions !== 'number' ||
        !Number.isInteger(raw.maxRedemptions) ||
        raw.maxRedemptions <= 0
      ) {
        throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
          message: 'maxRedemptions must be a positive integer (> 0)',
          details: [
            {
              field: 'maxRedemptions',
              code: 'INVALID_LIMIT',
              message: 'maxRedemptions must be > 0',
            },
          ],
        });
      }
      maxRedemptions = raw.maxRedemptions;
    }

    let perCustomerLimit: number = PRICING_CONSTANTS.DEFAULT_PER_CUSTOMER_LIMIT;
    if (raw.perCustomerLimit !== undefined && raw.perCustomerLimit !== null) {
      if (
        typeof raw.perCustomerLimit !== 'number' ||
        !Number.isInteger(raw.perCustomerLimit) ||
        raw.perCustomerLimit <= 0
      ) {
        throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
          message: 'perCustomerLimit must be a positive integer (> 0)',
          details: [
            {
              field: 'perCustomerLimit',
              code: 'INVALID_LIMIT',
              message: 'perCustomerLimit must be > 0',
            },
          ],
        });
      }
      perCustomerLimit = raw.perCustomerLimit;
    }

    let customerScope: CustomerScope = PRICING_CONSTANTS.DEFAULT_CUSTOMER_SCOPE;
    if (raw.customerScope !== undefined && raw.customerScope !== null) {
      if (
        typeof raw.customerScope !== 'string' ||
        !VALID_CUSTOMER_SCOPES.has(raw.customerScope as CustomerScope)
      ) {
        throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
          message: `customerScope must be one of: ${Array.from(VALID_CUSTOMER_SCOPES).join(', ')}`,
          details: [
            {
              field: 'customerScope',
              code: 'INVALID_CUSTOMER_SCOPE',
              message: 'Invalid customerScope',
            },
          ],
        });
      }
      customerScope = raw.customerScope as CustomerScope;
    }

    let validatedCustomerIds: string[] | undefined;
    if (customerScope === 'selected') {
      if (
        !raw.customerIds ||
        !Array.isArray(raw.customerIds) ||
        raw.customerIds.length === 0
      ) {
        throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
          message:
            "selected customerScope requires a non-empty 'customerIds' array (1..500 customers)",
          details: [
            {
              field: 'customerIds',
              code: 'REQUIRED_FIELD',
              message: 'customerIds array required for selected scope',
            },
          ],
        });
      }
      if (raw.customerIds.length > PRICING_CONSTANTS.MAX_COUPON_CUSTOMERS) {
        throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
          message: `selected customerScope allows at most ${PRICING_CONSTANTS.MAX_COUPON_CUSTOMERS} customers`,
          details: [
            {
              field: 'customerIds',
              code: 'EXCEEDED_LIMIT',
              message: `At most ${PRICING_CONSTANTS.MAX_COUPON_CUSTOMERS} customers allowed`,
            },
          ],
        });
      }
      const seen = new Set<string>();
      validatedCustomerIds = raw.customerIds.map((cId, idx) => {
        if (typeof cId !== 'string' || !UUID_REGEX.test(cId)) {
          throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
            message: `customerIds[${idx}] must be a valid UUID`,
            details: [
              {
                field: `customerIds[${idx}]`,
                code: 'INVALID_UUID',
                message: 'Invalid customer UUID',
              },
            ],
          });
        }
        if (seen.has(cId)) {
          throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
            message: `Duplicate customerId in list: ${cId}`,
            details: [
              {
                field: `customerIds[${idx}]`,
                code: 'DUPLICATE_CUSTOMER',
                message: 'Duplicate customer ID',
              },
            ],
          });
        }
        seen.add(cId);
        return cId;
      });
    } else {
      if (
        raw.customerIds !== undefined &&
        raw.customerIds !== null &&
        Array.isArray(raw.customerIds) &&
        raw.customerIds.length > 0
      ) {
        throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
          message:
            "customerIds array is forbidden when customerScope is 'all_registered'",
          details: [
            {
              field: 'customerIds',
              code: 'FORBIDDEN_FIELD',
              message: "customerIds forbidden for 'all_registered' scope",
            },
          ],
        });
      }
    }

    let expiresAt: string | null = null;
    if (raw.expiresAt !== undefined && raw.expiresAt !== null) {
      if (
        typeof raw.expiresAt !== 'string' ||
        isNaN(Date.parse(raw.expiresAt))
      ) {
        throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
          message: 'expiresAt must be a valid ISO 8601 timestamp string',
          details: [
            {
              field: 'expiresAt',
              code: 'INVALID_TIMESTAMP',
              message: 'Invalid expiresAt timestamp',
            },
          ],
        });
      }
      expiresAt = raw.expiresAt;
    }

    let status: CouponStatus = PRICING_CONSTANTS.DEFAULT_COUPON_STATUS;
    if (raw.status !== undefined && raw.status !== null) {
      if (
        typeof raw.status !== 'string' ||
        !VALID_COUPON_STATUSES.has(raw.status as CouponStatus)
      ) {
        throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
          message: `status must be one of: ${Array.from(VALID_COUPON_STATUSES).join(', ')}`,
          details: [
            {
              field: 'status',
              code: 'INVALID_STATUS',
              message: 'Invalid coupon status',
            },
          ],
        });
      }
      status = raw.status as CouponStatus;
    }

    return {
      promotionId,
      code: normalizedCode,
      campaignId,
      maxRedemptions,
      perCustomerLimit,
      customerScope,
      customerIds: validatedCustomerIds,
      expiresAt,
      status,
    };
  }

  /**
   * Validates CouponPatchInput against existing CouponRecord.
   */
  public validatePatchCouponInput(
    patch: unknown,
    current: CouponRecord,
    currentCustomers: string[],
    existingClaimsCount: number,
  ): CouponInput {
    if (!patch || typeof patch !== 'object' || Array.isArray(patch)) {
      throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
        message: 'Coupon patch input must be a non-null object',
        details: [
          {
            field: 'body',
            code: 'INVALID_BODY',
            message: 'Body must be an object',
          },
        ],
      });
    }

    const raw = patch as Record<string, unknown>;
    this.assertNoUnknownFields(raw, ALLOWED_COUPON_FIELDS, 'CouponPatchInput');

    if (existingClaimsCount > 0) {
      if (
        raw.promotionId !== undefined &&
        raw.promotionId !== current.promotion_id
      ) {
        throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
          message:
            'Cannot reassign promotionId on a coupon that already has usage claims',
          details: [
            {
              field: 'promotionId',
              code: 'IMMUTABLE_ONCE_CLAIMED',
              message: 'promotionId cannot be changed once claims exist',
            },
          ],
        });
      }
      if (
        raw.code !== undefined &&
        typeof raw.code === 'string' &&
        raw.code.trim().toUpperCase() !== current.code_normalized
      ) {
        throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
          message:
            'Cannot reassign code on a coupon that already has usage claims',
          details: [
            {
              field: 'code',
              code: 'IMMUTABLE_ONCE_CLAIMED',
              message: 'code cannot be changed once claims exist',
            },
          ],
        });
      }
    }

    if (raw.maxRedemptions !== undefined && raw.maxRedemptions !== null) {
      if (
        typeof raw.maxRedemptions === 'number' &&
        raw.maxRedemptions < existingClaimsCount
      ) {
        throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
          message: `Cannot lower maxRedemptions (${raw.maxRedemptions}) below existing claims count (${existingClaimsCount})`,
          details: [
            {
              field: 'maxRedemptions',
              code: 'CANNOT_LOWER_BELOW_CLAIMS',
              message: `maxRedemptions must be >= ${existingClaimsCount}`,
            },
          ],
        });
      }
    }

    const merged: Record<string, unknown> = {
      promotionId:
        raw.promotionId !== undefined ? raw.promotionId : current.promotion_id,
      code: raw.code !== undefined ? raw.code : current.code_normalized,
      campaignId:
        raw.campaignId !== undefined ? raw.campaignId : current.campaign_id,
      maxRedemptions:
        raw.maxRedemptions !== undefined
          ? raw.maxRedemptions
          : current.max_redemptions,
      perCustomerLimit:
        raw.perCustomerLimit !== undefined
          ? raw.perCustomerLimit
          : current.per_customer_limit,
      customerScope:
        raw.customerScope !== undefined
          ? raw.customerScope
          : current.customer_scope,
      customerIds:
        raw.customerIds !== undefined
          ? raw.customerIds
          : current.customer_scope === 'selected'
            ? currentCustomers
            : undefined,
      expiresAt:
        raw.expiresAt !== undefined ? raw.expiresAt : current.expires_at,
      status: raw.status !== undefined ? raw.status : current.status,
    };

    if (raw.customerScope === 'all_registered') {
      merged.customerIds = undefined;
    }

    return this.validateCouponInput(merged);
  }

  /**
   * Validates coupon list query.
   */
  public validateCouponQuery(query: unknown): CouponQuery {
    if (!query || typeof query !== 'object') {
      return { limit: PRICING_CONSTANTS.DEFAULT_LIMIT };
    }

    const raw = query as Record<string, unknown>;
    this.assertNoUnknownFields(raw, ALLOWED_COUPON_QUERY_FIELDS, 'CouponQuery');

    let limit: number = PRICING_CONSTANTS.DEFAULT_LIMIT;
    if (raw.limit !== undefined && raw.limit !== null) {
      const parsed =
        typeof raw.limit === 'number'
          ? raw.limit
          : parseInt(String(raw.limit), 10);
      if (isNaN(parsed) || parsed < 1 || parsed > PRICING_CONSTANTS.MAX_LIMIT) {
        throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
          message: `limit must be an integer between 1 and ${PRICING_CONSTANTS.MAX_LIMIT}`,
          details: [
            {
              field: 'limit',
              code: 'INVALID_LIMIT',
              message: 'Invalid limit',
            },
          ],
        });
      }
      limit = parsed;
    }

    let cursor: string | undefined;
    if (raw.cursor !== undefined && raw.cursor !== null) {
      if (typeof raw.cursor !== 'string' || raw.cursor.trim().length === 0) {
        throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
          message: 'cursor must be a non-empty string',
          details: [
            {
              field: 'cursor',
              code: 'INVALID_CURSOR',
              message: 'Invalid cursor',
            },
          ],
        });
      }
      cursor = raw.cursor;
    }

    let status: CouponStatus | undefined;
    if (raw.status !== undefined && raw.status !== null) {
      if (
        typeof raw.status !== 'string' ||
        !VALID_COUPON_STATUSES.has(raw.status as CouponStatus)
      ) {
        throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
          message: `status must be one of: ${Array.from(VALID_COUPON_STATUSES).join(', ')}`,
          details: [
            {
              field: 'status',
              code: 'INVALID_STATUS',
              message: 'Invalid status',
            },
          ],
        });
      }
      status = raw.status as CouponStatus;
    }

    let code: string | undefined;
    if (raw.code !== undefined && raw.code !== null) {
      if (typeof raw.code !== 'string' || raw.code.trim().length === 0) {
        throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
          message: 'code must be a non-empty string',
          details: [
            {
              field: 'code',
              code: 'INVALID_CODE',
              message: 'Invalid code',
            },
          ],
        });
      }
      code = raw.code.trim().toUpperCase();
    }

    return { limit, cursor, status, code };
  }
}
