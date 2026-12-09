import { Injectable } from '@nestjs/common';
import { DomainException } from '../platform/errors/domain-exception.js';
import { DOMAIN_ERROR_CODES } from '../platform/errors/error-catalog.js';
import {
  CART_CONSTANTS,
  ALLOWED_CART_ITEM_PUT_FIELDS,
} from './cart.constants.js';
import type { CartItemPutInput } from './cart.types.js';

const UUID_REGEX =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

@Injectable()
export class CartValidatorService {
  /**
   * Validates POST /cart body. Must be an empty JSON object {} or null/undefined.
   */
  validatePostCartBody(body: unknown): void {
    if (body === undefined || body === null) {
      return;
    }
    if (typeof body !== 'object' || Array.isArray(body)) {
      throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
        message: 'Invalid request body: expected an empty JSON object.',
        details: [
          {
            field: 'body',
            code: 'INVALID_BODY',
            message: 'Body must be an empty JSON object.',
          },
        ],
      });
    }

    const keys = Object.keys(body as Record<string, unknown>);
    if (keys.length > 0) {
      throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
        message: `Unknown fields provided in cart creation body: ${keys.join(', ')}`,
        details: keys.map((key) => ({
          field: key,
          code: 'UNKNOWN_FIELD',
          message: `Field "${key}" is not permitted in cart creation.`,
        })),
      });
    }
  }

  /**
   * Validates POST /cart/merge body. Must be an empty JSON object {} or null/undefined.
   */
  validateMergeCartBody(body: unknown): void {
    if (body === undefined || body === null) {
      return;
    }
    if (typeof body !== 'object' || Array.isArray(body)) {
      throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
        message: 'Invalid request body: expected an empty JSON object.',
        details: [
          {
            field: 'body',
            code: 'INVALID_BODY',
            message: 'Body must be an empty JSON object.',
          },
        ],
      });
    }

    const keys = Object.keys(body as Record<string, unknown>);
    if (keys.length > 0) {
      throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
        message: `Unknown fields provided in cart merge body: ${keys.join(', ')}`,
        details: keys.map((key) => ({
          field: key,
          code: 'UNKNOWN_FIELD',
          message: `Field "${key}" is not permitted in cart merge.`,
        })),
      });
    }
  }

  /**
   * Validates PUT /cart/items/:variantId body.
   * Expects { quantity: integer } with 1 <= quantity <= 100.
   */
  validatePutItemBody(body: unknown): CartItemPutInput {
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
    const keys = Object.keys(record);

    // Reject unknown keys
    const unknownKeys = keys.filter(
      (key) => !ALLOWED_CART_ITEM_PUT_FIELDS.has(key),
    );
    if (unknownKeys.length > 0) {
      throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
        message: `Unknown fields provided in cart item update: ${unknownKeys.join(', ')}`,
        details: unknownKeys.map((key) => ({
          field: key,
          code: 'UNKNOWN_FIELD',
          message: `Field "${key}" is not recognized on cart item update.`,
        })),
      });
    }

    // Validate quantity
    if (record.quantity === undefined || record.quantity === null) {
      throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
        message: 'Field "quantity" is required.',
        details: [
          {
            field: 'quantity',
            code: 'REQUIRED_FIELD',
            message: 'Field "quantity" is required.',
          },
        ],
      });
    }

    const qty = record.quantity;
    if (
      typeof qty !== 'number' ||
      !Number.isInteger(qty) ||
      qty < CART_CONSTANTS.MIN_ITEM_QUANTITY ||
      qty > CART_CONSTANTS.MAX_ITEM_QUANTITY
    ) {
      throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
        message: `Quantity must be an integer between ${CART_CONSTANTS.MIN_ITEM_QUANTITY} and ${CART_CONSTANTS.MAX_ITEM_QUANTITY}, received ${qty}.`,
        details: [
          {
            field: 'quantity',
            code: 'QUANTITY_OUT_OF_RANGE',
            message: `Quantity must be an integer between ${CART_CONSTANTS.MIN_ITEM_QUANTITY} and ${CART_CONSTANTS.MAX_ITEM_QUANTITY}.`,
          },
        ],
      });
    }

    return { quantity: qty };
  }

  /**
   * Validates UUID string format.
   */
  validateVariantId(variantId: string): void {
    if (
      !variantId ||
      typeof variantId !== 'string' ||
      !UUID_REGEX.test(variantId)
    ) {
      throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
        message: `Invalid variant ID "${variantId}": must be a valid UUID.`,
        details: [
          {
            field: 'variantId',
            code: 'INVALID_UUID',
            message: 'Variant ID must be a valid UUID v4 format.',
          },
        ],
      });
    }
  }
}
