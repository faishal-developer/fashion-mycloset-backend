import {
  PipeTransform,
  Injectable,
  ArgumentMetadata,
  HttpException,
  HttpStatus,
} from '@nestjs/common';
import type { ErrorDetail } from '../filters/global-exception.filter.js';

export type ValidatorFn = (value: unknown) => {
  readonly valid: boolean;
  readonly code?: string;
  readonly message?: string;
};

export interface FieldRule {
  readonly required?: boolean;
  readonly validator?: ValidatorFn;
}

export interface SchemaDefinition {
  readonly fields: Record<string, FieldRule>;
  readonly allowUnknown?: boolean;
}

const SCHEMA_METADATA_KEY = Symbol('DTO_SCHEMA_METADATA');

/**
 * Decorator to attach validation schema to DTO class
 */
export function DtoSchema(schema: SchemaDefinition): ClassDecorator {
  return (target: object) => {
    Reflect.defineMetadata(SCHEMA_METADATA_KEY, schema, target);
  };
}

export function getSchemaMetadata(
  target: object,
): SchemaDefinition | undefined {
  return Reflect.getMetadata(SCHEMA_METADATA_KEY, target) as
    SchemaDefinition | undefined;
}

@Injectable()
export class PlatformValidationPipe implements PipeTransform {
  transform(value: unknown, metadata: ArgumentMetadata): unknown {
    if (metadata.type !== 'body' || !value || typeof value !== 'object') {
      return value;
    }

    const metatype = metadata.metatype;
    if (!metatype) {
      return value;
    }

    const schema = getSchemaMetadata(metatype);
    if (!schema) {
      return value;
    }

    const details: ErrorDetail[] = [];
    const record = value as Record<string, unknown>;
    const receivedKeys = Object.keys(record);

    // 1. Check for unknown fields (forbidNonWhitelisted)
    if (!schema.allowUnknown) {
      const allowedKeys = new Set(Object.keys(schema.fields));
      for (const key of receivedKeys) {
        if (!allowedKeys.has(key)) {
          details.push({
            field: key,
            code: 'UNKNOWN_FIELD',
            message: `Field "${key}" is not permitted.`,
          });
        }
      }
    }

    // 2. Validate declared fields
    for (const [fieldName, rule] of Object.entries(schema.fields)) {
      const val = record[fieldName];

      if (val === undefined || val === null) {
        if (rule.required) {
          details.push({
            field: fieldName,
            code: 'REQUIRED_FIELD',
            message: `Field "${fieldName}" is required.`,
          });
        }
        continue;
      }

      if (rule.validator) {
        const result = rule.validator(val);
        if (!result.valid) {
          details.push({
            field: fieldName,
            code: result.code ?? 'INVALID_VALUE',
            message: result.message ?? `Invalid value for "${fieldName}".`,
          });
        }
      }
    }

    if (details.length > 0) {
      throw new HttpException(
        {
          code: 'VALIDATION_FAILED',
          message: 'Please correct the highlighted fields.',
          details,
        },
        HttpStatus.UNPROCESSABLE_ENTITY,
      );
    }

    return value;
  }
}
