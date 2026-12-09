import { Injectable } from '@nestjs/common';
import { DomainException } from '../platform/errors/domain-exception.js';
import { DOMAIN_ERROR_CODES } from '../platform/errors/error-catalog.js';
import type {
  AdminQuoteInput,
  AdminQuoteItemInput,
  AdminPlaceOrderInput,
  CheckoutAddress,
} from './checkout.types.js';

const UUID_REGEX =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

const BD_PHONE_REGEX = /^(?:\+?880|0)?1[3-9]\d{8}$/;
const EMAIL_REGEX = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const FINGERPRINT_REGEX = /^sha256:[a-f0-9]{64}$/;

const ALLOWED_ADMIN_QUOTE_FIELDS = new Set([
  'items',
  'shippingAddress',
  'billingAddress',
  'deliveryMethodCode',
  'paymentMethod',
  'locale',
  'customerId',
  'replacementForReturnId',
]);

const ALLOWED_ADMIN_ITEM_FIELDS = new Set(['variantId', 'quantity']);

const ALLOWED_ADMIN_PLACE_FIELDS = new Set([
  'quoteFingerprint',
  'acceptedTermsVersion',
]);

const ALLOWED_ADDRESS_FIELDS = new Set([
  'recipientName',
  'phone',
  'countryCode',
  'district',
  'area',
  'addressLine',
  'districtCode',
  'areaCode',
  'email',
]);

@Injectable()
export class AdminOrderQuoteValidatorService {
  /**
   * Validates mandatory Idempotency-Key header. Must be a valid RFC 4122 UUID.
   */
  validateIdempotencyKey(key?: string | string[]): string {
    const rawKey = Array.isArray(key) ? key[0] : key;
    if (!rawKey || !rawKey.trim()) {
      throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
        message: 'Idempotency-Key header is required.',
        details: [
          {
            field: 'idempotency-key',
            code: 'REQUIRED_FIELD',
            message: 'Idempotency-Key header is required.',
          },
        ],
      });
    }

    const trimmed = rawKey.trim();
    if (!UUID_REGEX.test(trimmed)) {
      throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
        message: 'Idempotency-Key header must be a valid UUID.',
        details: [
          {
            field: 'idempotency-key',
            code: 'INVALID_UUID',
            message: 'Idempotency-Key header must be a valid UUID.',
          },
        ],
      });
    }

    return trimmed;
  }

  /**
   * Validates checkoutId route param. Must be a valid RFC 4122 UUID.
   */
  validateCheckoutId(id?: string): string {
    if (!id || typeof id !== 'string' || !UUID_REGEX.test(id.trim())) {
      throw new DomainException(DOMAIN_ERROR_CODES.NOT_FOUND, {
        message: 'Quote not found.',
      });
    }
    return id.trim();
  }

  /**
   * Validates AdminQuoteInput.
   * Conforms to API SPECIFICATION.md § 11.1:
   * "AdminQuoteInput: customer QuoteInput without cartRevision/couponCode plus R items:[{variantId,quantity}] 1..50,
   * O customerId, O replacementForReturnId."
   */
  validateAdminQuoteInput(body: unknown): AdminQuoteInput {
    if (!body || typeof body !== 'object' || Array.isArray(body)) {
      throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
        message: 'Request body must be a JSON object.',
        details: [
          {
            field: 'body',
            code: 'INVALID_BODY',
            message: 'Request body must be a JSON object.',
          },
        ],
      });
    }

    const record = body as Record<string, unknown>;

    // 1. Strict root property rejection
    const unknownKeys = Object.keys(record).filter(
      (k) => !ALLOWED_ADMIN_QUOTE_FIELDS.has(k),
    );
    if (unknownKeys.length > 0) {
      throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
        message: `Unknown fields in payload: ${unknownKeys.join(', ')}`,
        details: unknownKeys.map((k) => ({
          field: k,
          code: 'UNKNOWN_FIELD',
          message: `Field "${k}" is not permitted in AdminQuoteInput.`,
        })),
      });
    }

    // 2. Validate items array (1..50 lines)
    if (!Array.isArray(record.items) || record.items.length === 0) {
      throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
        message:
          'Field "items" is required and must contain between 1 and 50 items.',
        details: [
          {
            field: 'items',
            code: 'INVALID_ITEMS',
            message: 'items array must not be empty.',
          },
        ],
      });
    }

    if (record.items.length > 50) {
      throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
        message: 'A maximum of 50 distinct items can be quoted.',
        details: [
          {
            field: 'items',
            code: 'MAX_ITEMS_EXCEEDED',
            message: 'items array cannot exceed 50 items.',
          },
        ],
      });
    }

    const seenVariants = new Set<string>();
    const validatedItems: AdminQuoteItemInput[] = [];

    for (let i = 0; i < record.items.length; i++) {
      const it = record.items[i];
      if (!it || typeof it !== 'object' || Array.isArray(it)) {
        throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
          message: `items[${i}] must be an object.`,
          details: [
            {
              field: `items[${i}]`,
              code: 'INVALID_ITEM',
              message: 'Item must be an object.',
            },
          ],
        });
      }

      const itemObj = it as Record<string, unknown>;
      const itemUnknown = Object.keys(itemObj).filter(
        (k) => !ALLOWED_ADMIN_ITEM_FIELDS.has(k),
      );
      if (itemUnknown.length > 0) {
        throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
          message: `Unknown fields in items[${i}]: ${itemUnknown.join(', ')}`,
          details: itemUnknown.map((k) => ({
            field: `items[${i}].${k}`,
            code: 'UNKNOWN_FIELD',
            message: `Field "${k}" is not permitted in item.`,
          })),
        });
      }

      // variantId
      if (
        typeof itemObj.variantId !== 'string' ||
        !UUID_REGEX.test(itemObj.variantId.trim())
      ) {
        throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
          message: `items[${i}].variantId must be a valid UUID.`,
          details: [
            {
              field: `items[${i}].variantId`,
              code: 'INVALID_UUID',
              message: 'variantId must be a valid UUID.',
            },
          ],
        });
      }
      const variantId = itemObj.variantId.trim();

      if (seenVariants.has(variantId)) {
        throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
          message: `Duplicate variantId "${variantId}" in items list.`,
          details: [
            {
              field: `items[${i}].variantId`,
              code: 'DUPLICATE_ITEM',
              message: 'Duplicate variantId in items list.',
            },
          ],
        });
      }
      seenVariants.add(variantId);

      // quantity
      if (
        typeof itemObj.quantity !== 'number' ||
        !Number.isInteger(itemObj.quantity) ||
        itemObj.quantity < 1 ||
        itemObj.quantity > 50
      ) {
        throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
          message: `items[${i}].quantity must be an integer between 1 and 50.`,
          details: [
            {
              field: `items[${i}].quantity`,
              code: 'INVALID_QUANTITY',
              message: 'quantity must be an integer between 1 and 50.',
            },
          ],
        });
      }

      validatedItems.push({
        variantId,
        quantity: itemObj.quantity,
      });
    }

    // 3. Validate shippingAddress
    if (!record.shippingAddress) {
      throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
        message: 'Field "shippingAddress" is required.',
        details: [
          {
            field: 'shippingAddress',
            code: 'REQUIRED_FIELD',
            message: 'Field "shippingAddress" is required.',
          },
        ],
      });
    }
    const shippingAddress = this.validateAddress(
      record.shippingAddress,
      'shippingAddress',
    );

    // 4. Validate billingAddress (optional)
    let billingAddress: CheckoutAddress | undefined;
    if (record.billingAddress !== undefined && record.billingAddress !== null) {
      billingAddress = this.validateAddress(
        record.billingAddress,
        'billingAddress',
      );
    }

    // 5. Validate deliveryMethodCode
    if (
      typeof record.deliveryMethodCode !== 'string' ||
      !record.deliveryMethodCode.trim()
    ) {
      throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
        message: 'Field "deliveryMethodCode" is required.',
        details: [
          {
            field: 'deliveryMethodCode',
            code: 'REQUIRED_FIELD',
            message: 'Field "deliveryMethodCode" is required.',
          },
        ],
      });
    }

    // 6. Validate paymentMethod (strictly 'cod')
    if (record.paymentMethod !== 'cod') {
      throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
        message: `Payment method "${record.paymentMethod}" is unsupported. Only "cod" is supported.`,
        details: [
          {
            field: 'paymentMethod',
            code: 'PAYMENT_METHOD_UNSUPPORTED',
            message: 'Only Cash on Delivery (cod) is currently supported.',
          },
        ],
      });
    }

    // 7. Validate customerId (optional)
    let customerId: string | undefined;
    if (record.customerId !== undefined && record.customerId !== null) {
      if (
        typeof record.customerId !== 'string' ||
        !UUID_REGEX.test(record.customerId.trim())
      ) {
        throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
          message: 'customerId must be a valid UUID.',
          details: [
            {
              field: 'customerId',
              code: 'INVALID_UUID',
              message: 'customerId must be a valid UUID.',
            },
          ],
        });
      }
      customerId = record.customerId.trim();
    }

    // 8. Validate replacementForReturnId (optional)
    let replacementForReturnId: string | undefined;
    if (
      record.replacementForReturnId !== undefined &&
      record.replacementForReturnId !== null
    ) {
      if (
        typeof record.replacementForReturnId !== 'string' ||
        !UUID_REGEX.test(record.replacementForReturnId.trim())
      ) {
        throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
          message: 'replacementForReturnId must be a valid UUID.',
          details: [
            {
              field: 'replacementForReturnId',
              code: 'INVALID_UUID',
              message: 'replacementForReturnId must be a valid UUID.',
            },
          ],
        });
      }
      replacementForReturnId = record.replacementForReturnId.trim();
    }

    // 9. Validate locale (optional)
    let locale: 'en' | 'bn' | undefined;
    if (record.locale !== undefined && record.locale !== null) {
      if (record.locale !== 'en' && record.locale !== 'bn') {
        throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
          message: 'locale must be either "en" or "bn".',
          details: [
            {
              field: 'locale',
              code: 'INVALID_LOCALE',
              message: 'locale must be either "en" or "bn".',
            },
          ],
        });
      }
      locale = record.locale;
    }

    return {
      items: validatedItems,
      shippingAddress,
      billingAddress,
      deliveryMethodCode: record.deliveryMethodCode.trim(),
      paymentMethod: 'cod',
      customerId,
      replacementForReturnId,
      locale,
    };
  }

  /**
   * Validates AdminPlaceOrderInput.
   * Conforms to API SPECIFICATION.md § 11.1:
   * "AdminPlaceOrderInput: only R quoteFingerprint/acceptedTermsVersion;
   * no demographics, marketingConsent, campaignCode or customer impersonation."
   */
  validateAdminPlaceOrderInput(body: unknown): AdminPlaceOrderInput {
    if (!body || typeof body !== 'object' || Array.isArray(body)) {
      throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
        message: 'Request body must be a JSON object.',
        details: [
          {
            field: 'body',
            code: 'INVALID_BODY',
            message: 'Request body must be a JSON object.',
          },
        ],
      });
    }

    const record = body as Record<string, unknown>;

    // 1. Strict property rejection
    const unknownKeys = Object.keys(record).filter(
      (k) => !ALLOWED_ADMIN_PLACE_FIELDS.has(k),
    );
    if (unknownKeys.length > 0) {
      throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
        message: `Unknown fields in placement payload: ${unknownKeys.join(', ')}`,
        details: unknownKeys.map((k) => ({
          field: k,
          code: 'UNKNOWN_FIELD',
          message: `Field "${k}" is not permitted in AdminPlaceOrderInput.`,
        })),
      });
    }

    // 2. Validate quoteFingerprint
    if (
      typeof record.quoteFingerprint !== 'string' ||
      !FINGERPRINT_REGEX.test(record.quoteFingerprint.trim())
    ) {
      throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
        message: 'quoteFingerprint is required and must match sha256:<hex64>.',
        details: [
          {
            field: 'quoteFingerprint',
            code: 'INVALID_FINGERPRINT',
            message:
              'quoteFingerprint is required and must match sha256:<hex64>.',
          },
        ],
      });
    }

    // 3. Validate acceptedTermsVersion
    if (
      typeof record.acceptedTermsVersion !== 'string' ||
      !record.acceptedTermsVersion.trim() ||
      record.acceptedTermsVersion.trim().length > 64
    ) {
      throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
        message:
          'acceptedTermsVersion is required and must be between 1 and 64 characters.',
        details: [
          {
            field: 'acceptedTermsVersion',
            code: 'INVALID_TERMS_VERSION',
            message:
              'acceptedTermsVersion is required and must be between 1 and 64 characters.',
          },
        ],
      });
    }

    return {
      quoteFingerprint: record.quoteFingerprint.trim(),
      acceptedTermsVersion: record.acceptedTermsVersion.trim(),
    };
  }

  private validateAddress(
    addrRaw: unknown,
    fieldPrefix: string,
  ): CheckoutAddress {
    if (!addrRaw || typeof addrRaw !== 'object' || Array.isArray(addrRaw)) {
      throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
        message: `${fieldPrefix} must be an object.`,
        details: [
          {
            field: fieldPrefix,
            code: 'INVALID_INPUT',
            message: `${fieldPrefix} must be an object.`,
          },
        ],
      });
    }

    const addr = addrRaw as Record<string, unknown>;
    const unknownKeys = Object.keys(addr).filter(
      (k) => !ALLOWED_ADDRESS_FIELDS.has(k),
    );
    if (unknownKeys.length > 0) {
      throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
        message: `Unknown fields in ${fieldPrefix}: ${unknownKeys.join(', ')}`,
        details: unknownKeys.map((k) => ({
          field: `${fieldPrefix}.${k}`,
          code: 'UNKNOWN_FIELD',
          message: `Field "${k}" is not permitted in address.`,
        })),
      });
    }

    const requireString = (
      val: unknown,
      name: string,
      maxLen = 255,
    ): string => {
      if (
        typeof val !== 'string' ||
        !val.trim() ||
        val.trim().length > maxLen
      ) {
        throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
          message: `Field "${fieldPrefix}.${name}" is required and must not exceed ${maxLen} characters.`,
          details: [
            {
              field: `${fieldPrefix}.${name}`,
              code: 'REQUIRED_FIELD',
              message: `Field "${fieldPrefix}.${name}" is required.`,
            },
          ],
        });
      }
      return val.trim();
    };

    const recipientName = requireString(
      addr.recipientName,
      'recipientName',
      100,
    );
    const phone = requireString(addr.phone, 'phone', 20);
    if (!BD_PHONE_REGEX.test(phone)) {
      throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
        message: `Field "${fieldPrefix}.phone" must be a valid Bangladesh phone number.`,
        details: [
          {
            field: `${fieldPrefix}.phone`,
            code: 'INVALID_PHONE',
            message: 'Must be a valid Bangladesh mobile phone number.',
          },
        ],
      });
    }

    const countryCode = addr.countryCode;
    if (countryCode !== 'BD') {
      throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
        message: `Only countryCode "BD" is supported. Received "${countryCode}".`,
        details: [
          {
            field: `${fieldPrefix}.countryCode`,
            code: 'INVALID_COUNTRY',
            message: 'Only Bangladesh (BD) is currently supported.',
          },
        ],
      });
    }

    const district = requireString(addr.district, 'district', 100);
    const area = requireString(addr.area, 'area', 100);
    const addressLine = requireString(addr.addressLine, 'addressLine', 255);
    const districtCode = requireString(addr.districtCode, 'districtCode', 32);
    const areaCode = requireString(addr.areaCode, 'areaCode', 64);

    let email: string | undefined;
    if (addr.email !== undefined && addr.email !== null) {
      if (
        typeof addr.email !== 'string' ||
        !EMAIL_REGEX.test(addr.email.trim())
      ) {
        throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
          message: `Field "${fieldPrefix}.email" must be a valid email address.`,
          details: [
            {
              field: `${fieldPrefix}.email`,
              code: 'INVALID_EMAIL',
              message: 'Invalid email address format.',
            },
          ],
        });
      }
      email = addr.email.trim().toLowerCase();
    }

    return {
      recipientName,
      phone,
      countryCode: 'BD',
      district,
      area,
      addressLine,
      districtCode,
      areaCode,
      email,
    };
  }
}
