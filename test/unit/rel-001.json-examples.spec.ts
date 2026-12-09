import { describe, it, expect } from 'vitest';
import {
  CORE_SCHEMAS,
  RESPONSE_ENUMS,
} from '../../scripts/generate-openapi.mjs';

/**
 * Validates objects against schema definition rules:
 * - required fields
 * - types (string, integer, boolean, object, array)
 * - regex patterns (e.g. UUID, MoneyMinor, Phone)
 * - enum memberships
 * - additionalProperties: false
 */
function validateSchema(
  data: any,
  schema: any,
  path = 'root',
): { valid: boolean; errors: string[] } {
  const errors: string[] = [];

  if (schema.$ref) {
    const refKey = schema.$ref.replace('#/components/schemas/', '');
    const targetSchema =
      (CORE_SCHEMAS as Record<string, any>)[refKey] ||
      (RESPONSE_ENUMS as Record<string, any>)[refKey];
    if (!targetSchema) {
      errors.push(`${path}: Unknown $ref target "${refKey}"`);
      return { valid: false, errors };
    }
    if (Array.isArray(targetSchema)) {
      // It's an enum array
      if (!targetSchema.includes(data)) {
        errors.push(
          `${path}: Value "${data}" is not a valid member of enum [${targetSchema.join(', ')}]`,
        );
      }
      return { valid: errors.length === 0, errors };
    }
    return validateSchema(data, targetSchema, path);
  }

  // Type validation
  if (schema.type) {
    const types = Array.isArray(schema.type) ? schema.type : [schema.type];
    const isInteger = typeof data === 'number' && Number.isInteger(data);
    const actualType =
      data === null ? 'null' : Array.isArray(data) ? 'array' : typeof data;

    const matches = types.some((t: string) => {
      if (t === 'integer') return isInteger;
      return t === actualType;
    });

    if (!matches) {
      errors.push(
        `${path}: Expected type [${types.join(', ')}], got "${actualType}"`,
      );
      return { valid: false, errors };
    }
  }

  // Enum validation
  if (schema.enum && !schema.enum.includes(data)) {
    errors.push(
      `${path}: Value "${data}" is not one of [${schema.enum.join(', ')}]`,
    );
  }

  // Pattern validation
  if (schema.pattern && typeof data === 'string') {
    const regex = new RegExp(schema.pattern);
    if (!regex.test(data)) {
      errors.push(
        `${path}: String "${data}" does not match pattern ${schema.pattern}`,
      );
    }
  }

  // String bounds
  if (typeof data === 'string') {
    if (schema.minLength !== undefined && data.length < schema.minLength) {
      errors.push(
        `${path}: String length ${data.length} < minLength ${schema.minLength}`,
      );
    }
    if (schema.maxLength !== undefined && data.length > schema.maxLength) {
      errors.push(
        `${path}: String length ${data.length} > maxLength ${schema.maxLength}`,
      );
    }
  }

  // Number bounds
  if (typeof data === 'number') {
    if (schema.minimum !== undefined && data < schema.minimum) {
      errors.push(`${path}: Number ${data} < minimum ${schema.minimum}`);
    }
    if (schema.maximum !== undefined && data > schema.maximum) {
      errors.push(`${path}: Number ${data} > maximum ${schema.maximum}`);
    }
  }

  // Object validation
  if (schema.type === 'object' && typeof data === 'object' && data !== null) {
    if (schema.required) {
      for (const reqProp of schema.required) {
        if (!(reqProp in data) || data[reqProp] === undefined) {
          errors.push(`${path}: Missing required property "${reqProp}"`);
        }
      }
    }

    if (schema.additionalProperties === false && schema.properties) {
      for (const key of Object.keys(data)) {
        if (!schema.properties[key]) {
          errors.push(`${path}: Disallowed additional property "${key}"`);
        }
      }
    }

    if (schema.properties) {
      for (const [key, propSchema] of Object.entries(schema.properties)) {
        if (key in data && data[key] !== undefined) {
          const res = validateSchema(data[key], propSchema, `${path}.${key}`);
          errors.push(...res.errors);
        }
      }
    }
  }

  // Array validation
  if (schema.type === 'array' && Array.isArray(data) && schema.items) {
    data.forEach((item, index) => {
      const res = validateSchema(item, schema.items, `${path}[${index}]`);
      errors.push(...res.errors);
    });
  }

  return { valid: errors.length === 0, errors };
}

describe('REL-001: All 7 Documented JSON Examples Validation (Unit)', () => {
  it('1. validates § 2.3 Single-resource envelope example with illustrative IDs as fixtures', () => {
    const example = {
      data: {
        id: '10000000-0000-4000-8000-000000000001',
        status: 'pending',
        payableMinor: '156000',
        currency: 'BDT',
      },
      meta: {
        asOf: '2026-10-20T03:15:00.000Z',
      },
    };

    const schema = {
      type: 'object',
      required: ['data'],
      additionalProperties: false,
      properties: {
        data: {
          type: 'object',
          required: ['id', 'status', 'payableMinor', 'currency'],
          additionalProperties: false,
          properties: {
            id: { $ref: '#/components/schemas/UUID' },
            status: { type: 'string' },
            payableMinor: { $ref: '#/components/schemas/MoneyMinor' },
            currency: { type: 'string', enum: ['BDT'] },
          },
        },
        meta: {
          type: 'object',
          additionalProperties: false,
          properties: {
            asOf: { $ref: '#/components/schemas/DateTimeString' },
          },
        },
      },
    };

    const res = validateSchema(example, schema);
    expect(res.errors).toEqual([]);
    expect(res.valid).toBe(true);
  });

  it('2. validates § 2.3 Error envelope example with illustrative IDs as fixtures', () => {
    const example = {
      error: {
        code: 'VALIDATION_FAILED',
        message: 'Please correct the highlighted fields.',
        requestId: '20000000-0000-4000-8000-000000000001',
        retryable: false,
        details: [
          {
            field: 'shippingAddress.phone',
            code: 'INVALID_PHONE',
            message: 'Enter a valid phone number.',
          },
        ],
      },
    };

    const res = validateSchema(example, CORE_SCHEMAS.ErrorEnvelope);
    expect(res.errors).toEqual([]);
    expect(res.valid).toBe(true);
  });

  it('3. validates § 2.4 Cursor pagination envelope example', () => {
    const example = {
      data: [],
      meta: {
        pagination: {
          limit: 24,
          hasMore: false,
          nextCursor: null,
        },
      },
    };

    const schema = {
      type: 'object',
      required: ['data', 'meta'],
      additionalProperties: false,
      properties: {
        data: { type: 'array' },
        meta: {
          type: 'object',
          required: ['pagination'],
          additionalProperties: false,
          properties: {
            pagination: { $ref: '#/components/schemas/PageInfo' },
          },
        },
      },
    };

    const res = validateSchema(example, schema);
    expect(res.errors).toEqual([]);
    expect(res.valid).toBe(true);
  });

  it('4. validates § 6.1 QuoteInput example', () => {
    const example = {
      cartRevision: '4',
      shippingAddress: {
        recipientName: 'Example Customer',
        phone: '+8801700000000',
        countryCode: 'BD',
        district: 'Dhaka',
        area: 'Example service area',
        addressLine: 'Example road, house 12',
        districtCode: 'BD-13',
        areaCode: 'BD-13-EXAMPLE',
      },
      deliveryMethodCode: 'standard',
      paymentMethod: 'cod',
      locale: 'en',
    };

    const res = validateSchema(example, CORE_SCHEMAS.QuoteInput);
    expect(res.errors).toEqual([]);
    expect(res.valid).toBe(true);
  });

  it('5. validates § 6.3 PlacedOrder example with illustrative IDs as fixtures', () => {
    const example = {
      data: {
        orderId: '10000000-0000-4000-8000-000000000001',
        publicNumber: 'CM-EXAMPLE-RANDOM',
        checkoutId: '30000000-0000-4000-8000-000000000001',
        fulfillmentStatus: 'pending',
        paymentStatus: 'pending',
        paymentMethod: 'cod',
        payableMinor: '156000',
        currency: 'BDT',
        placedAt: '2026-10-20T03:15:00.000Z',
        receiptToken: null,
      },
    };

    const schema = {
      type: 'object',
      required: ['data'],
      additionalProperties: false,
      properties: {
        data: { $ref: '#/components/schemas/PlacedOrder' },
      },
    };

    const res = validateSchema(example, schema);
    expect(res.errors).toEqual([]);
    expect(res.valid).toBe(true);
  });

  it('6. validates § 14.1 Schedule edit (SchedulePatch) example', () => {
    const example = {
      cronExpression: '45 5 * * *',
      timezone: 'Asia/Dhaka',
      batchSize: 150,
      enabled: true,
      reason: 'Move cleanup after the verified summary window.',
    };

    const res = validateSchema(example, CORE_SCHEMAS.JobSchedulePatch);
    expect(res.errors).toEqual([]);
    expect(res.valid).toBe(true);
  });

  it('7. validates § 16 Client sequences placement body (PlaceOrderInput) example', () => {
    const example = {
      quoteFingerprint: 'sha256:example-accepted-quote',
      acceptedTermsVersion: 'terms-2026-10',
      demographics: {
        ageBand: '25_34',
        gender: 'prefer_not_to_say',
        consent: {
          decision: 'grant',
          policyVersion: 'order-demographics-2026-10',
        },
      },
    };

    const res = validateSchema(example, CORE_SCHEMAS.PlaceOrderInput);
    expect(res.errors).toEqual([]);
    expect(res.valid).toBe(true);
  });

  it('8. negative test: rejects floating-point or negative money amounts in MoneyMinor', () => {
    expect(validateSchema('1560.50', CORE_SCHEMAS.MoneyMinor).valid).toBe(
      false,
    );
    expect(validateSchema('-1560', CORE_SCHEMAS.MoneyMinor).valid).toBe(false);
    expect(validateSchema('156000', CORE_SCHEMAS.MoneyMinor).valid).toBe(true);
    expect(validateSchema('0', CORE_SCHEMAS.MoneyMinor).valid).toBe(true);
  });

  it('9. negative test: rejects invalid demographic ageBand or non-allowlisted consent decision', () => {
    const invalidDemographics = {
      quoteFingerprint: 'sha256:example',
      acceptedTermsVersion: 'terms-v1',
      demographics: {
        ageBand: 'under_18', // invalid age band
        gender: 'man',
        consent: {
          decision: 'grant',
          policyVersion: 'v1',
        },
      },
    };
    expect(
      validateSchema(invalidDemographics, CORE_SCHEMAS.PlaceOrderInput).valid,
    ).toBe(false);
  });

  it('10. negative test: rejects unknown top-level payload properties (additionalProperties: false)', () => {
    const unknownField = {
      cronExpression: '45 5 * * *',
      reason: 'Valid reason here',
      maliciousField: 'exploit',
    };
    expect(
      validateSchema(unknownField, CORE_SCHEMAS.JobSchedulePatch).valid,
    ).toBe(false);
  });
});
