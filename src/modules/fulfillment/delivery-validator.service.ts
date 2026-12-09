import { Injectable } from '@nestjs/common';
import { DomainException } from '../platform/errors/domain-exception.js';
import { DOMAIN_ERROR_CODES } from '../platform/errors/error-catalog.js';
import { DELIVERY_CONSTANTS } from './delivery.constants.js';
import { DeliveryDictionaryService } from './delivery-dictionary.service.js';
import type {
  DeliveryOptionsInput,
  DeliveryZoneInput,
  DeliveryZonePatchInput,
  DeliveryRateInput,
  DeliveryRatePatchInput,
  DeliveryAreaRules,
  DeliveryZoneRecord,
  DeliveryZoneQuery,
  DeliveryAreaQuery,
} from './delivery.types.js';

@Injectable()
export class DeliveryValidatorService {
  constructor(private readonly dictionaryService: DeliveryDictionaryService) {}

  /**
   * Validates public delivery options discovery input.
   * Conforms to API SPECIFICATION.md § 4.1.
   */
  validateDeliveryOptionsInput(raw: unknown): DeliveryOptionsInput {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
      throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
        message: 'Delivery options payload must be an object',
        details: [
          {
            field: 'body',
            code: 'INVALID_OBJECT',
            message: 'Payload must be an object',
          },
        ],
      });
    }

    const payload = raw as Record<string, unknown>;
    const allowedKeys = new Set(['shippingAddress', 'items']);
    for (const key of Object.keys(payload)) {
      if (!allowedKeys.has(key)) {
        throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
          message: `Unknown field: ${key}`,
          details: [
            {
              field: key,
              code: 'UNKNOWN_FIELD',
              message: `Unknown property: ${key}`,
            },
          ],
        });
      }
    }

    // 1. Validate shippingAddress
    if (
      !payload.shippingAddress ||
      typeof payload.shippingAddress !== 'object' ||
      Array.isArray(payload.shippingAddress)
    ) {
      throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
        message: 'shippingAddress is required and must be an object',
        details: [
          {
            field: 'shippingAddress',
            code: 'REQUIRED',
            message: 'shippingAddress is required',
          },
        ],
      });
    }

    const addr = payload.shippingAddress as Record<string, unknown>;
    const allowedAddrKeys = new Set([
      'recipientName',
      'phone',
      'email',
      'countryCode',
      'district',
      'area',
      'addressLine',
      'districtCode',
      'areaCode',
      'postalCode',
    ]);

    for (const key of Object.keys(addr)) {
      if (!allowedAddrKeys.has(key)) {
        throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
          message: `Unknown field in shippingAddress: ${key}`,
          details: [
            {
              field: `shippingAddress.${key}`,
              code: 'UNKNOWN_FIELD',
              message: `Unknown property: ${key}`,
            },
          ],
        });
      }
    }

    if (addr.countryCode !== DELIVERY_CONSTANTS.COUNTRY_CODE) {
      throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
        message: `Country code must be '${DELIVERY_CONSTANTS.COUNTRY_CODE}'`,
        details: [
          {
            field: 'shippingAddress.countryCode',
            code: 'INVALID_COUNTRY',
            message: `Must be '${DELIVERY_CONSTANTS.COUNTRY_CODE}'`,
          },
        ],
      });
    }

    if (
      !addr.districtCode ||
      typeof addr.districtCode !== 'string' ||
      addr.districtCode.trim().length === 0
    ) {
      throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
        message: 'districtCode is required',
        details: [
          {
            field: 'shippingAddress.districtCode',
            code: 'REQUIRED',
            message: 'districtCode is required',
          },
        ],
      });
    }

    const districtCode = addr.districtCode.trim();
    if (!this.dictionaryService.isValidDistrictCode(districtCode)) {
      throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
        message: `Unknown district code: ${districtCode}`,
        details: [
          {
            field: 'shippingAddress.districtCode',
            code: 'INVALID_DISTRICT',
            message: 'District code does not exist in delivery dictionary',
          },
        ],
      });
    }

    let areaCode: string | undefined;
    if (addr.areaCode !== undefined && addr.areaCode !== null) {
      if (
        typeof addr.areaCode !== 'string' ||
        addr.areaCode.trim().length === 0
      ) {
        throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
          message: 'areaCode must be a non-empty string when provided',
          details: [
            {
              field: 'shippingAddress.areaCode',
              code: 'INVALID_AREA',
              message: 'areaCode must be a string',
            },
          ],
        });
      }
      areaCode = addr.areaCode.trim();
      // Validates code and strict parent-child mapping!
      this.dictionaryService.assertAreaBelongsToDistrict(
        districtCode,
        areaCode,
      );
    }

    let postalCode: string | undefined;
    if (addr.postalCode !== undefined && addr.postalCode !== null) {
      if (
        typeof addr.postalCode !== 'string' ||
        addr.postalCode.length > DELIVERY_CONSTANTS.MAX_POSTAL_CODE_LENGTH
      ) {
        throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
          message: `postalCode must be a string up to ${DELIVERY_CONSTANTS.MAX_POSTAL_CODE_LENGTH} chars`,
          details: [
            {
              field: 'shippingAddress.postalCode',
              code: 'INVALID_POSTAL',
              message: 'Invalid postal code',
            },
          ],
        });
      }
      postalCode = addr.postalCode.trim();
    }

    // 2. Validate items
    if (
      !Array.isArray(payload.items) ||
      payload.items.length === 0 ||
      payload.items.length > DELIVERY_CONSTANTS.MAX_ITEMS_PER_DISCOVERY
    ) {
      throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
        message: `items must be an array between 1 and ${DELIVERY_CONSTANTS.MAX_ITEMS_PER_DISCOVERY} elements`,
        details: [
          {
            field: 'items',
            code: 'INVALID_ITEMS',
            message: 'Items array length invalid',
          },
        ],
      });
    }

    const uuidRegex =
      /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
    const validatedItems = payload.items.map((it, idx) => {
      if (!it || typeof it !== 'object' || Array.isArray(it)) {
        throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
          message: `Item at index ${idx} must be an object`,
          details: [
            {
              field: `items[${idx}]`,
              code: 'INVALID_ITEM',
              message: 'Item must be an object',
            },
          ],
        });
      }
      const itemObj = it as Record<string, unknown>;
      const allowedItemKeys = new Set(['variantId', 'quantity']);
      for (const k of Object.keys(itemObj)) {
        if (!allowedItemKeys.has(k)) {
          throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
            message: `Unknown field in item at index ${idx}: ${k}`,
            details: [
              {
                field: `items[${idx}].${k}`,
                code: 'UNKNOWN_FIELD',
                message: `Unknown property: ${k}`,
              },
            ],
          });
        }
      }

      if (
        !itemObj.variantId ||
        typeof itemObj.variantId !== 'string' ||
        !uuidRegex.test(itemObj.variantId)
      ) {
        throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
          message: `Item at index ${idx} has invalid variantId`,
          details: [
            {
              field: `items[${idx}].variantId`,
              code: 'INVALID_UUID',
              message: 'variantId must be a valid UUID',
            },
          ],
        });
      }

      if (
        typeof itemObj.quantity !== 'number' ||
        !Number.isInteger(itemObj.quantity) ||
        itemObj.quantity < 1 ||
        itemObj.quantity > DELIVERY_CONSTANTS.MAX_QUANTITY_PER_ITEM
      ) {
        throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
          message: `Item at index ${idx} quantity must be an integer between 1 and ${DELIVERY_CONSTANTS.MAX_QUANTITY_PER_ITEM}`,
          details: [
            {
              field: `items[${idx}].quantity`,
              code: 'INVALID_QUANTITY',
              message: 'Quantity out of range',
            },
          ],
        });
      }

      return {
        variantId: itemObj.variantId,
        quantity: itemObj.quantity,
      };
    });

    return {
      shippingAddress: {
        recipientName:
          typeof addr.recipientName === 'string'
            ? addr.recipientName.trim()
            : undefined,
        phone: typeof addr.phone === 'string' ? addr.phone.trim() : undefined,
        email: typeof addr.email === 'string' ? addr.email.trim() : undefined,
        countryCode: DELIVERY_CONSTANTS.COUNTRY_CODE,
        district:
          typeof addr.district === 'string' ? addr.district.trim() : undefined,
        area: typeof addr.area === 'string' ? addr.area.trim() : undefined,
        addressLine:
          typeof addr.addressLine === 'string'
            ? addr.addressLine.trim()
            : undefined,
        districtCode,
        areaCode,
        postalCode,
      },
      items: validatedItems,
    };
  }

  /**
   * Validates creation input for a delivery zone.
   * Conforms to API SPECIFICATION.md § 8.4.
   */
  validateDeliveryZoneInput(raw: unknown): DeliveryZoneInput {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
      throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
        message: 'Delivery zone payload must be an object',
        details: [
          {
            field: 'body',
            code: 'INVALID_OBJECT',
            message: 'Payload must be an object',
          },
        ],
      });
    }

    const payload = raw as Record<string, unknown>;
    const allowedKeys = new Set([
      'code',
      'name',
      'countryCode',
      'areaRules',
      'active',
    ]);
    for (const key of Object.keys(payload)) {
      if (!allowedKeys.has(key)) {
        throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
          message: `Unknown field: ${key}`,
          details: [
            {
              field: key,
              code: 'UNKNOWN_FIELD',
              message: `Unknown property: ${key}`,
            },
          ],
        });
      }
    }

    if (
      !payload.code ||
      typeof payload.code !== 'string' ||
      payload.code.trim().length === 0 ||
      payload.code.length > DELIVERY_CONSTANTS.MAX_CODE_LENGTH
    ) {
      throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
        message: `Zone code is required and must be between 1 and ${DELIVERY_CONSTANTS.MAX_CODE_LENGTH} characters`,
        details: [
          { field: 'code', code: 'INVALID_CODE', message: 'Invalid zone code' },
        ],
      });
    }

    const code = payload.code.trim();
    if (!/^[a-zA-Z0-9_\-]+$/.test(code)) {
      throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
        message:
          'Zone code must consist of alphanumeric characters, hyphens or underscores',
        details: [
          {
            field: 'code',
            code: 'INVALID_FORMAT',
            message: 'Invalid zone code characters',
          },
        ],
      });
    }

    if (
      !payload.name ||
      typeof payload.name !== 'string' ||
      payload.name.trim().length === 0 ||
      payload.name.length > DELIVERY_CONSTANTS.MAX_NAME_LENGTH
    ) {
      throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
        message: `Zone name is required and must be between 1 and ${DELIVERY_CONSTANTS.MAX_NAME_LENGTH} characters`,
        details: [
          { field: 'name', code: 'INVALID_NAME', message: 'Invalid zone name' },
        ],
      });
    }

    if (
      payload.countryCode !== undefined &&
      payload.countryCode !== null &&
      payload.countryCode !== DELIVERY_CONSTANTS.COUNTRY_CODE
    ) {
      throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
        message: `countryCode must be '${DELIVERY_CONSTANTS.COUNTRY_CODE}'`,
        details: [
          {
            field: 'countryCode',
            code: 'INVALID_COUNTRY',
            message: `Must be '${DELIVERY_CONSTANTS.COUNTRY_CODE}'`,
          },
        ],
      });
    }

    if (
      !payload.areaRules ||
      typeof payload.areaRules !== 'object' ||
      Array.isArray(payload.areaRules)
    ) {
      throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
        message: 'areaRules is required and must be an object',
        details: [
          {
            field: 'areaRules',
            code: 'REQUIRED',
            message: 'areaRules is required',
          },
        ],
      });
    }

    const areaRules = this.validateAreaRules(payload.areaRules);

    let active = true;
    if (payload.active !== undefined) {
      if (typeof payload.active !== 'boolean') {
        throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
          message: 'active must be a boolean',
          details: [
            {
              field: 'active',
              code: 'INVALID_BOOLEAN',
              message: 'active must be boolean',
            },
          ],
        });
      }
      active = payload.active;
    }

    return {
      code,
      name: payload.name.trim(),
      countryCode: DELIVERY_CONSTANTS.COUNTRY_CODE,
      areaRules,
      active,
    };
  }

  /**
   * Validates patch input for an existing delivery zone.
   */
  validateDeliveryZonePatchInput(raw: unknown): DeliveryZonePatchInput {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
      throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
        message: 'Patch payload must be an object',
        details: [
          {
            field: 'body',
            code: 'INVALID_OBJECT',
            message: 'Payload must be an object',
          },
        ],
      });
    }

    const payload = raw as Record<string, unknown>;
    const allowedKeys = new Set([
      'code',
      'name',
      'countryCode',
      'areaRules',
      'active',
    ]);
    for (const key of Object.keys(payload)) {
      if (!allowedKeys.has(key)) {
        throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
          message: `Unknown field: ${key}`,
          details: [
            {
              field: key,
              code: 'UNKNOWN_FIELD',
              message: `Unknown property: ${key}`,
            },
          ],
        });
      }
    }

    if (Object.keys(payload).length === 0) {
      throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
        message: 'At least one field must be supplied to patch zone',
        details: [
          {
            field: 'body',
            code: 'EMPTY_PATCH',
            message: 'Patch body cannot be empty',
          },
        ],
      });
    }

    const res: DeliveryZonePatchInput = {};

    if (payload.code !== undefined) {
      if (
        typeof payload.code !== 'string' ||
        payload.code.trim().length === 0 ||
        payload.code.length > DELIVERY_CONSTANTS.MAX_CODE_LENGTH
      ) {
        throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
          message: `Zone code must be between 1 and ${DELIVERY_CONSTANTS.MAX_CODE_LENGTH} characters`,
          details: [
            {
              field: 'code',
              code: 'INVALID_CODE',
              message: 'Invalid zone code',
            },
          ],
        });
      }
      const code = payload.code.trim();
      if (!/^[a-zA-Z0-9_\-]+$/.test(code)) {
        throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
          message:
            'Zone code must consist of alphanumeric characters, hyphens or underscores',
          details: [
            {
              field: 'code',
              code: 'INVALID_FORMAT',
              message: 'Invalid zone code characters',
            },
          ],
        });
      }
      res.code = code;
    }

    if (payload.name !== undefined) {
      if (
        typeof payload.name !== 'string' ||
        payload.name.trim().length === 0 ||
        payload.name.length > DELIVERY_CONSTANTS.MAX_NAME_LENGTH
      ) {
        throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
          message: `Zone name must be between 1 and ${DELIVERY_CONSTANTS.MAX_NAME_LENGTH} characters`,
          details: [
            {
              field: 'name',
              code: 'INVALID_NAME',
              message: 'Invalid zone name',
            },
          ],
        });
      }
      res.name = payload.name.trim();
    }

    if (payload.countryCode !== undefined && payload.countryCode !== null) {
      if (payload.countryCode !== DELIVERY_CONSTANTS.COUNTRY_CODE) {
        throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
          message: `countryCode must be '${DELIVERY_CONSTANTS.COUNTRY_CODE}'`,
          details: [
            {
              field: 'countryCode',
              code: 'INVALID_COUNTRY',
              message: `Must be '${DELIVERY_CONSTANTS.COUNTRY_CODE}'`,
            },
          ],
        });
      }
      res.countryCode = DELIVERY_CONSTANTS.COUNTRY_CODE;
    }

    if (payload.areaRules !== undefined) {
      if (
        !payload.areaRules ||
        typeof payload.areaRules !== 'object' ||
        Array.isArray(payload.areaRules)
      ) {
        throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
          message: 'areaRules must be an object',
          details: [
            {
              field: 'areaRules',
              code: 'INVALID_RULES',
              message: 'areaRules must be an object',
            },
          ],
        });
      }
      res.areaRules = this.validateAreaRules(payload.areaRules);
    }

    if (payload.active !== undefined) {
      if (typeof payload.active !== 'boolean') {
        throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
          message: 'active must be a boolean',
          details: [
            {
              field: 'active',
              code: 'INVALID_BOOLEAN',
              message: 'active must be boolean',
            },
          ],
        });
      }
      res.active = payload.active;
    }

    return res;
  }

  /**
   * Validates bounded areaRules object.
   * Conforms to API SPEC § 8.4:
   * "Rules contain allowlisted district/area codes and optional postal prefixes; no arbitrary expressions. Max1000 codes/64 KiB."
   */
  private validateAreaRules(rawRules: unknown): DeliveryAreaRules {
    const serialized = JSON.stringify(rawRules);
    if (serialized.length > DELIVERY_CONSTANTS.MAX_AREA_RULES_BYTES) {
      throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
        message: `areaRules JSON payload exceeds maximum size of ${DELIVERY_CONSTANTS.MAX_AREA_RULES_BYTES} bytes`,
        details: [
          {
            field: 'areaRules',
            code: 'PAYLOAD_TOO_LARGE',
            message: 'areaRules exceeds 64 KiB',
          },
        ],
      });
    }

    const rules = rawRules as Record<string, unknown>;
    const allowedKeys = new Set([
      'districtCodes',
      'areaCodes',
      'postalPrefixes',
      'isFallback',
    ]);
    for (const key of Object.keys(rules)) {
      if (!allowedKeys.has(key)) {
        throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
          message: `Unknown field in areaRules: ${key}`,
          details: [
            {
              field: `areaRules.${key}`,
              code: 'UNKNOWN_FIELD',
              message: `Unknown property: ${key}`,
            },
          ],
        });
      }
    }

    let districtCodes: string[] | undefined;
    if (rules.districtCodes !== undefined && rules.districtCodes !== null) {
      if (!Array.isArray(rules.districtCodes)) {
        throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
          message: 'districtCodes must be an array of strings',
          details: [
            {
              field: 'areaRules.districtCodes',
              code: 'INVALID_TYPE',
              message: 'Must be an array',
            },
          ],
        });
      }
      districtCodes = rules.districtCodes.map((c, i) => {
        if (
          typeof c !== 'string' ||
          !this.dictionaryService.isValidDistrictCode(c.trim())
        ) {
          throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
            message: `Invalid or unallowlisted district code at index ${i}: ${c}`,
            details: [
              {
                field: `areaRules.districtCodes[${i}]`,
                code: 'INVALID_DISTRICT',
                message: 'Not an approved district code',
              },
            ],
          });
        }
        return c.trim();
      });
    }

    let areaCodes: string[] | undefined;
    if (rules.areaCodes !== undefined && rules.areaCodes !== null) {
      if (!Array.isArray(rules.areaCodes)) {
        throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
          message: 'areaCodes must be an array of strings',
          details: [
            {
              field: 'areaRules.areaCodes',
              code: 'INVALID_TYPE',
              message: 'Must be an array',
            },
          ],
        });
      }
      areaCodes = rules.areaCodes.map((c, i) => {
        if (
          typeof c !== 'string' ||
          !this.dictionaryService.isValidAreaCode(c.trim())
        ) {
          throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
            message: `Invalid or unallowlisted area code at index ${i}: ${c}`,
            details: [
              {
                field: `areaRules.areaCodes[${i}]`,
                code: 'INVALID_AREA',
                message: 'Not an approved area code',
              },
            ],
          });
        }
        return c.trim();
      });
    }

    let postalPrefixes: string[] | undefined;
    if (rules.postalPrefixes !== undefined && rules.postalPrefixes !== null) {
      if (!Array.isArray(rules.postalPrefixes)) {
        throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
          message: 'postalPrefixes must be an array of strings',
          details: [
            {
              field: 'areaRules.postalPrefixes',
              code: 'INVALID_TYPE',
              message: 'Must be an array',
            },
          ],
        });
      }
      postalPrefixes = rules.postalPrefixes.map((p, i) => {
        if (typeof p !== 'string' || !/^\d{1,10}$/.test(p.trim())) {
          throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
            message: `Invalid postal prefix at index ${i}: ${p}`,
            details: [
              {
                field: `areaRules.postalPrefixes[${i}]`,
                code: 'INVALID_POSTAL_PREFIX',
                message: 'Must be numeric prefix',
              },
            ],
          });
        }
        return p.trim();
      });
    }

    let isFallback: boolean | undefined;
    if (rules.isFallback !== undefined && rules.isFallback !== null) {
      if (typeof rules.isFallback !== 'boolean') {
        throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
          message: 'isFallback must be a boolean',
          details: [
            {
              field: 'areaRules.isFallback',
              code: 'INVALID_BOOLEAN',
              message: 'Must be boolean',
            },
          ],
        });
      }
      isFallback = rules.isFallback;
    }

    const totalCodes =
      (districtCodes?.length ?? 0) +
      (areaCodes?.length ?? 0) +
      (postalPrefixes?.length ?? 0);
    if (totalCodes > DELIVERY_CONSTANTS.MAX_CODES_PER_ZONE) {
      throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
        message: `areaRules exceeds maximum of ${DELIVERY_CONSTANTS.MAX_CODES_PER_ZONE} total codes (received: ${totalCodes})`,
        details: [
          {
            field: 'areaRules',
            code: 'MAX_CODES_EXCEEDED',
            message: 'Too many codes in areaRules',
          },
        ],
      });
    }

    return {
      districtCodes,
      areaCodes,
      postalPrefixes,
      isFallback,
    };
  }

  /**
   * Validates creation input for a delivery rate.
   * Conforms to API SPECIFICATION.md § 8.4.
   */
  validateDeliveryRateInput(raw: unknown): DeliveryRateInput {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
      throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
        message: 'Delivery rate payload must be an object',
        details: [
          {
            field: 'body',
            code: 'INVALID_OBJECT',
            message: 'Payload must be an object',
          },
        ],
      });
    }

    const payload = raw as Record<string, unknown>;
    const allowedKeys = new Set([
      'methodCode',
      'baseMinor',
      'perKgMinor',
      'codFeeMinor',
      'freeThresholdMinor',
      'active',
    ]);
    for (const key of Object.keys(payload)) {
      if (!allowedKeys.has(key)) {
        throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
          message: `Unknown field: ${key}`,
          details: [
            {
              field: key,
              code: 'UNKNOWN_FIELD',
              message: `Unknown property: ${key}`,
            },
          ],
        });
      }
    }

    if (
      !payload.methodCode ||
      typeof payload.methodCode !== 'string' ||
      payload.methodCode.trim().length === 0 ||
      payload.methodCode.length > DELIVERY_CONSTANTS.MAX_METHOD_CODE_LENGTH
    ) {
      throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
        message: `methodCode is required and must be between 1 and ${DELIVERY_CONSTANTS.MAX_METHOD_CODE_LENGTH} characters`,
        details: [
          {
            field: 'methodCode',
            code: 'INVALID_METHOD_CODE',
            message: 'Invalid methodCode',
          },
        ],
      });
    }

    const methodCode = payload.methodCode.trim();
    if (!/^[a-zA-Z0-9_\-]+$/.test(methodCode)) {
      throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
        message:
          'methodCode must consist of alphanumeric characters, hyphens or underscores',
        details: [
          {
            field: 'methodCode',
            code: 'INVALID_FORMAT',
            message: 'Invalid methodCode characters',
          },
        ],
      });
    }

    const baseMinor = this.validateMoneyField(
      payload.baseMinor,
      'baseMinor',
      true,
    );
    const perKgMinor = this.validateMoneyField(
      payload.perKgMinor,
      'perKgMinor',
      true,
    );
    const codFeeMinor = this.validateMoneyField(
      payload.codFeeMinor,
      'codFeeMinor',
      true,
    );
    const freeThresholdMinor = this.validateMoneyField(
      payload.freeThresholdMinor,
      'freeThresholdMinor',
      false,
    );

    let active = true;
    if (payload.active !== undefined) {
      if (typeof payload.active !== 'boolean') {
        throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
          message: 'active must be a boolean',
          details: [
            {
              field: 'active',
              code: 'INVALID_BOOLEAN',
              message: 'active must be boolean',
            },
          ],
        });
      }
      active = payload.active;
    }

    return {
      methodCode,
      baseMinor,
      perKgMinor,
      codFeeMinor,
      freeThresholdMinor,
      active,
    };
  }

  /**
   * Validates patch input for an existing delivery rate.
   */
  validateDeliveryRatePatchInput(raw: unknown): DeliveryRatePatchInput {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
      throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
        message: 'Delivery rate patch payload must be an object',
        details: [
          {
            field: 'body',
            code: 'INVALID_OBJECT',
            message: 'Payload must be an object',
          },
        ],
      });
    }

    const payload = raw as Record<string, unknown>;
    const allowedKeys = new Set([
      'methodCode',
      'baseMinor',
      'perKgMinor',
      'codFeeMinor',
      'freeThresholdMinor',
      'active',
    ]);
    for (const key of Object.keys(payload)) {
      if (!allowedKeys.has(key)) {
        throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
          message: `Unknown field: ${key}`,
          details: [
            {
              field: key,
              code: 'UNKNOWN_FIELD',
              message: `Unknown property: ${key}`,
            },
          ],
        });
      }
    }

    if (Object.keys(payload).length === 0) {
      throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
        message: 'At least one field must be supplied to patch rate',
        details: [
          {
            field: 'body',
            code: 'EMPTY_PATCH',
            message: 'Patch body cannot be empty',
          },
        ],
      });
    }

    const res: DeliveryRatePatchInput = {};

    if (payload.methodCode !== undefined) {
      if (
        typeof payload.methodCode !== 'string' ||
        payload.methodCode.trim().length === 0 ||
        payload.methodCode.length > DELIVERY_CONSTANTS.MAX_METHOD_CODE_LENGTH
      ) {
        throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
          message: `methodCode must be between 1 and ${DELIVERY_CONSTANTS.MAX_METHOD_CODE_LENGTH} characters`,
          details: [
            {
              field: 'methodCode',
              code: 'INVALID_METHOD_CODE',
              message: 'Invalid methodCode',
            },
          ],
        });
      }
      const methodCode = payload.methodCode.trim();
      if (!/^[a-zA-Z0-9_\-]+$/.test(methodCode)) {
        throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
          message:
            'methodCode must consist of alphanumeric characters, hyphens or underscores',
          details: [
            {
              field: 'methodCode',
              code: 'INVALID_FORMAT',
              message: 'Invalid methodCode characters',
            },
          ],
        });
      }
      res.methodCode = methodCode;
    }

    if (payload.baseMinor !== undefined) {
      res.baseMinor = this.validateMoneyField(
        payload.baseMinor,
        'baseMinor',
        true,
      );
    }

    if (payload.perKgMinor !== undefined) {
      res.perKgMinor = this.validateMoneyField(
        payload.perKgMinor,
        'perKgMinor',
        true,
      );
    }

    if (payload.codFeeMinor !== undefined) {
      res.codFeeMinor = this.validateMoneyField(
        payload.codFeeMinor,
        'codFeeMinor',
        true,
      );
    }

    if (payload.freeThresholdMinor !== undefined) {
      res.freeThresholdMinor = this.validateMoneyField(
        payload.freeThresholdMinor,
        'freeThresholdMinor',
        false,
      );
    }

    if (payload.active !== undefined) {
      if (typeof payload.active !== 'boolean') {
        throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
          message: 'active must be a boolean',
          details: [
            {
              field: 'active',
              code: 'INVALID_BOOLEAN',
              message: 'active must be boolean',
            },
          ],
        });
      }
      res.active = payload.active;
    }

    return res;
  }

  /**
   * Helper to validate money minor amounts (nonnegative integer).
   */
  private validateMoneyField(
    value: unknown,
    fieldName: string,
    required: boolean,
  ): number {
    if (value === undefined || value === null) {
      if (required) {
        throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
          message: `${fieldName} is required`,
          details: [
            {
              field: fieldName,
              code: 'REQUIRED',
              message: `${fieldName} is required`,
            },
          ],
        });
      }
      return null as unknown as number;
    }

    if (typeof value !== 'number' || !Number.isInteger(value) || value < 0) {
      throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
        message: `${fieldName} must be a nonnegative integer minor unit`,
        details: [
          {
            field: fieldName,
            code: 'INVALID_MONEY',
            message: `${fieldName} must be >= 0 integer`,
          },
        ],
      });
    }

    return value;
  }

  /**
   * Validates query parameters for GET /delivery/areas.
   */
  validateDeliveryAreaQuery(raw: unknown): DeliveryAreaQuery {
    const q = (raw && typeof raw === 'object' ? raw : {}) as Record<
      string,
      unknown
    >;

    if (
      !q.districtCode ||
      typeof q.districtCode !== 'string' ||
      q.districtCode.trim().length === 0
    ) {
      throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
        message: 'districtCode query parameter is required',
        details: [
          {
            field: 'districtCode',
            code: 'REQUIRED',
            message: 'districtCode query parameter is required',
          },
        ],
      });
    }

    const districtCode = q.districtCode.trim();
    if (!this.dictionaryService.isValidDistrictCode(districtCode)) {
      throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
        message: `Unknown district code: ${districtCode}`,
        details: [
          {
            field: 'districtCode',
            code: 'INVALID_DISTRICT',
            message: 'District code does not exist in delivery dictionary',
          },
        ],
      });
    }

    let limit: number = DELIVERY_CONSTANTS.DEFAULT_PAGE_LIMIT;
    if (q.limit !== undefined && q.limit !== null && q.limit !== '') {
      const parsed = Number(q.limit);
      if (
        !Number.isInteger(parsed) ||
        parsed < 1 ||
        parsed > DELIVERY_CONSTANTS.MAX_PAGE_LIMIT
      ) {
        throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
          message: `limit must be an integer between 1 and ${DELIVERY_CONSTANTS.MAX_PAGE_LIMIT}`,
          details: [
            {
              field: 'limit',
              code: 'INVALID_LIMIT',
              message: 'Limit out of range',
            },
          ],
        });
      }
      limit = parsed;
    }

    let locale: 'en' | 'bn' = 'en';
    if (q.locale !== undefined && q.locale !== null && q.locale !== '') {
      if (q.locale !== 'en' && q.locale !== 'bn') {
        throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
          message: "locale must be 'en' or 'bn'",
          details: [
            {
              field: 'locale',
              code: 'INVALID_LOCALE',
              message: "Locale must be 'en' or 'bn'",
            },
          ],
        });
      }
      locale = q.locale;
    }

    const cursor =
      typeof q.cursor === 'string' && q.cursor.trim().length > 0
        ? q.cursor.trim()
        : undefined;

    return {
      districtCode,
      cursor,
      limit,
      locale,
    };
  }

  /**
   * Validates query parameters for GET /admin/delivery-zones.
   */
  validateDeliveryZoneQuery(raw: unknown): DeliveryZoneQuery {
    const q = (raw && typeof raw === 'object' ? raw : {}) as Record<
      string,
      unknown
    >;

    let limit: number = DELIVERY_CONSTANTS.DEFAULT_PAGE_LIMIT;
    if (q.limit !== undefined && q.limit !== null && q.limit !== '') {
      const parsed = Number(q.limit);
      if (
        !Number.isInteger(parsed) ||
        parsed < 1 ||
        parsed > DELIVERY_CONSTANTS.MAX_PAGE_LIMIT
      ) {
        throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
          message: `limit must be an integer between 1 and ${DELIVERY_CONSTANTS.MAX_PAGE_LIMIT}`,
          details: [
            {
              field: 'limit',
              code: 'INVALID_LIMIT',
              message: 'Limit out of range',
            },
          ],
        });
      }
      limit = parsed;
    }

    let active: boolean | undefined;
    if (q.active !== undefined && q.active !== null && q.active !== '') {
      if (q.active === 'true' || q.active === true) {
        active = true;
      } else if (q.active === 'false' || q.active === false) {
        active = false;
      } else {
        throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
          message: "active query parameter must be 'true' or 'false'",
          details: [
            {
              field: 'active',
              code: 'INVALID_BOOLEAN',
              message: 'Must be true or false',
            },
          ],
        });
      }
    }

    const cursor =
      typeof q.cursor === 'string' && q.cursor.trim().length > 0
        ? q.cursor.trim()
        : undefined;

    return {
      cursor,
      limit,
      active,
    };
  }

  /**
   * Asserts that candidate active zone does NOT have equal-specificity overlaps with any existing active zones.
   * Conforms to API SPEC § 8.4:
   * "Exact area takes precedence over district, which takes precedence over a configured fallback; equally specific overlaps are rejected."
   */
  assertNoZoneOverlap(
    candidate: {
      id?: string;
      code: string;
      areaRules: DeliveryAreaRules;
      active: boolean;
    },
    existingActiveZones: DeliveryZoneRecord[],
  ): void {
    if (!candidate.active) {
      return; // Inactive zones do not compete for active dispatch
    }

    for (const existing of existingActiveZones) {
      if (candidate.id && existing.id === candidate.id) {
        continue; // Skip self when updating
      }
      if (!existing.active) {
        continue;
      }

      // 1. Equal-specificity Area Overlap
      if (candidate.areaRules.areaCodes && existing.area_rules?.areaCodes) {
        const existingAreaSet = new Set(existing.area_rules.areaCodes);
        for (const area of candidate.areaRules.areaCodes) {
          if (existingAreaSet.has(area)) {
            throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
              message: `Equal-specificity overlap: area code '${area}' is already covered by active zone '${existing.code}'`,
              details: [
                {
                  field: 'areaRules.areaCodes',
                  code: 'ZONE_OVERLAP_CONFLICT',
                  message: `Area '${area}' overlaps with active zone '${existing.code}'`,
                },
              ],
            });
          }
        }
      }

      // 2. Equal-specificity Postal Prefix Overlap
      if (
        candidate.areaRules.postalPrefixes &&
        existing.area_rules?.postalPrefixes
      ) {
        const existingPostalSet = new Set(existing.area_rules.postalPrefixes);
        for (const prefix of candidate.areaRules.postalPrefixes) {
          if (existingPostalSet.has(prefix)) {
            throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
              message: `Equal-specificity overlap: postal prefix '${prefix}' is already covered by active zone '${existing.code}'`,
              details: [
                {
                  field: 'areaRules.postalPrefixes',
                  code: 'ZONE_OVERLAP_CONFLICT',
                  message: `Postal prefix '${prefix}' overlaps with active zone '${existing.code}'`,
                },
              ],
            });
          }
        }
      }

      // 3. Equal-specificity District Overlap
      if (
        candidate.areaRules.districtCodes &&
        existing.area_rules?.districtCodes
      ) {
        const existingDistrictSet = new Set(existing.area_rules.districtCodes);
        for (const dist of candidate.areaRules.districtCodes) {
          if (existingDistrictSet.has(dist)) {
            throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
              message: `Equal-specificity overlap: district code '${dist}' is already covered by active zone '${existing.code}'`,
              details: [
                {
                  field: 'areaRules.districtCodes',
                  code: 'ZONE_OVERLAP_CONFLICT',
                  message: `District '${dist}' overlaps with active zone '${existing.code}'`,
                },
              ],
            });
          }
        }
      }

      // 4. Equal-specificity Fallback Overlap
      if (candidate.areaRules.isFallback && existing.area_rules?.isFallback) {
        throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
          message: `Equal-specificity overlap: active fallback zone already exists ('${existing.code}')`,
          details: [
            {
              field: 'areaRules.isFallback',
              code: 'ZONE_OVERLAP_CONFLICT',
              message: `Active zone '${existing.code}' is already configured as fallback`,
            },
          ],
        });
      }
    }
  }
}
