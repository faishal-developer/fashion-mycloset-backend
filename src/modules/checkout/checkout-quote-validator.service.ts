import { Injectable } from '@nestjs/common';
import { DomainException } from '../platform/errors/domain-exception.js';
import { DOMAIN_ERROR_CODES } from '../platform/errors/error-catalog.js';
import type { QuoteInput, CheckoutAddress } from './checkout.types.js';

const UUID_REGEX =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

const BD_PHONE_REGEX = /^(?:\+?880|0)?1[3-9]\d{8}$/;
const EMAIL_REGEX = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

const ALLOWED_QUOTE_INPUT_FIELDS = new Set([
  'cartRevision',
  'directItem',
  'shippingAddress',
  'billingAddress',
  'deliveryMethodCode',
  'paymentMethod',
  'couponCode',
  'locale',
]);

const ALLOWED_DIRECT_ITEM_FIELDS = new Set(['variantId', 'quantity']);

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
export class CheckoutQuoteValidatorService {
  /**
   * Validates mandatory Idempotency-Key header. Must be a valid RFC 4122 UUID.
   */
  validateIdempotencyKey(key?: string | string[]): string {
    const rawKey = Array.isArray(key) ? key[0] : key;
    if (!rawKey || !rawKey.trim()) {
      throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
        message: 'Idempotency-Key header is required for checkout quotes.',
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
   * Validates QuoteInput body. Enforces strict schema, paymentMethod='cod',
   * BD country code, and guest coupon restrictions.
   */
  validateQuoteInput(body: unknown, isGuest: boolean): QuoteInput {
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

    // 1. Reject unknown root fields
    const unknownKeys = Object.keys(record).filter(
      (k) => !ALLOWED_QUOTE_INPUT_FIELDS.has(k),
    );
    if (unknownKeys.length > 0) {
      throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
        message: `Unknown fields in quote request: ${unknownKeys.join(', ')}`,
        details: unknownKeys.map((k) => ({
          field: k,
          code: 'UNKNOWN_FIELD',
          message: `Field "${k}" is not permitted in quote input.`,
        })),
      });
    }

    // 2. Validate directItem or cartRevision
    let directItem: QuoteInput['directItem'];
    if (record.directItem !== undefined && record.directItem !== null) {
      if (typeof record.directItem !== 'object' || Array.isArray(record.directItem)) {
        throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
          message: 'Field "directItem" must be an object.',
          details: [
            {
              field: 'directItem',
              code: 'INVALID_TYPE',
              message: 'Field "directItem" must be an object.',
            },
          ],
        });
      }
      const directRec = record.directItem as Record<string, unknown>;
      const unknownDirect = Object.keys(directRec).filter(
        (k) => !ALLOWED_DIRECT_ITEM_FIELDS.has(k),
      );
      if (unknownDirect.length > 0) {
        throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
          message: `Unknown fields in directItem: ${unknownDirect.join(', ')}`,
          details: unknownDirect.map((k) => ({
            field: `directItem.${k}`,
            code: 'UNKNOWN_FIELD',
            message: `Field "${k}" is not permitted in directItem.`,
          })),
        });
      }

      if (
        typeof directRec.variantId !== 'string' ||
        !UUID_REGEX.test(directRec.variantId.trim())
      ) {
        throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
          message: 'Field "directItem.variantId" must be a valid UUID.',
          details: [
            {
              field: 'directItem.variantId',
              code: 'INVALID_UUID',
              message: 'Field "directItem.variantId" must be a valid UUID.',
            },
          ],
        });
      }

      const qNum = Number(directRec.quantity);
      if (!Number.isInteger(qNum) || qNum < 1 || qNum > 10) {
        throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
          message: 'Field "directItem.quantity" must be an integer between 1 and 10.',
          details: [
            {
              field: 'directItem.quantity',
              code: 'INVALID_RANGE',
              message: 'Field "directItem.quantity" must be between 1 and 10.',
            },
          ],
        });
      }

      directItem = {
        variantId: directRec.variantId.trim(),
        quantity: qNum,
      };
    } else {
      if (record.cartRevision === undefined || record.cartRevision === null) {
        throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
          message: 'Field "cartRevision" is required when directItem is not provided.',
          details: [
            {
              field: 'cartRevision',
              code: 'REQUIRED_FIELD',
              message: 'Field "cartRevision" is required when directItem is not provided.',
            },
          ],
        });
      }
      const revNum = Number(record.cartRevision);
      if (!Number.isInteger(revNum) || revNum < 1) {
        throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
          message: 'Field "cartRevision" must be a positive integer.',
          details: [
            {
              field: 'cartRevision',
              code: 'INVALID_INPUT',
              message: 'Field "cartRevision" must be a positive integer.',
            },
          ],
        });
      }
    }

    // 3. Validate shippingAddress
    if (!record.shippingAddress || typeof record.shippingAddress !== 'object') {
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
      if (typeof record.billingAddress !== 'object') {
        throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
          message: 'Field "billingAddress" must be an address object.',
          details: [
            {
              field: 'billingAddress',
              code: 'INVALID_INPUT',
              message: 'Field "billingAddress" must be an address object.',
            },
          ],
        });
      }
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

    // 7. Validate couponCode & guest prohibition
    let couponCode: string | undefined;
    if (record.couponCode !== undefined && record.couponCode !== null) {
      if (
        typeof record.couponCode !== 'string' ||
        !record.couponCode.trim() ||
        record.couponCode.trim().length > 64
      ) {
        throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
          message: 'Coupon code must be between 1 and 64 characters.',
          details: [
            {
              field: 'couponCode',
              code: 'INVALID_INPUT',
              message: 'Coupon code must be between 1 and 64 characters.',
            },
          ],
        });
      }
      couponCode = record.couponCode.trim();

      if (isGuest) {
        throw new DomainException(DOMAIN_ERROR_CODES.CUSTOMER_REQUIRED, {
          message:
            'A registered customer account is required to apply coupon discounts.',
          details: [
            {
              field: 'couponCode',
              code: 'CUSTOMER_REQUIRED',
              message:
                'A registered customer account is required to apply coupons.',
            },
          ],
        });
      }
    }

    return {
      cartRevision: record.cartRevision !== undefined && record.cartRevision !== null ? String(record.cartRevision) : undefined,
      directItem,
      shippingAddress,
      billingAddress,
      deliveryMethodCode: record.deliveryMethodCode.trim(),
      paymentMethod: 'cod',
      couponCode,
      locale:
        typeof record.locale === 'string' && record.locale.trim()
          ? record.locale.trim()
          : undefined,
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
