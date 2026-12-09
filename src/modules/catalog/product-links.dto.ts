import { DomainException } from '../platform/errors/domain-exception.js';
import { DOMAIN_ERROR_CODES } from '../platform/errors/error-catalog.js';
import { PRODUCT_LINKS_CONSTANTS, UUID_REGEX } from './brand.constants.js';

export interface ProductLinkInput {
  relatedProductId: string;
  kind: 'related' | 'complementary';
  sortOrder: number;
}

export interface ProductLinksInput {
  items: ProductLinkInput[];
}

export interface ProductLinkItem {
  id?: string;
  productId?: string;
  relatedProductId: string;
  kind: 'related' | 'complementary';
  sortOrder: number;
  createdAt?: string;
}

export type { AdminProduct } from './product.dto.js';

export function validateProductLinksInput(
  raw: unknown,
  currentProductId?: string,
): ProductLinksInput {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
      message:
        'Product links payload must be a JSON object containing "items" array.',
      details: [
        {
          field: 'body',
          code: 'INVALID_OBJECT',
          message: 'Payload must be an object',
        },
      ],
    });
  }

  const obj = raw as Record<string, unknown>;
  if (!Array.isArray(obj.items)) {
    throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
      message: '"items" must be an array of product link items.',
      details: [
        { field: 'items', code: 'INVALID_ITEMS', message: 'Must be an array' },
      ],
    });
  }

  if (obj.items.length > PRODUCT_LINKS_CONSTANTS.MAX_LINKS) {
    throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
      message: `A product cannot have more than ${PRODUCT_LINKS_CONSTANTS.MAX_LINKS} cross-links.`,
      details: [
        {
          field: 'items',
          code: 'LIMIT_EXCEEDED',
          message: `Max ${PRODUCT_LINKS_CONSTANTS.MAX_LINKS} links allowed`,
        },
      ],
    });
  }

  const items: ProductLinkInput[] = [];
  const seenPairs = new Set<string>();

  for (let i = 0; i < obj.items.length; i++) {
    const item = obj.items[i];
    if (!item || typeof item !== 'object' || Array.isArray(item)) {
      throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
        message: `Item at index ${i} must be an object with "relatedProductId", "kind", and "sortOrder".`,
        details: [
          {
            field: `items[${i}]`,
            code: 'INVALID_ITEM',
            message: 'Must be an object',
          },
        ],
      });
    }

    const { relatedProductId, kind, sortOrder } = item as Record<
      string,
      unknown
    >;

    // Validate relatedProductId
    if (
      typeof relatedProductId !== 'string' ||
      !UUID_REGEX.test(relatedProductId)
    ) {
      throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
        message: `Item at index ${i} has invalid "relatedProductId". Must be a valid UUID.`,
        details: [
          {
            field: `items[${i}].relatedProductId`,
            code: 'INVALID_UUID',
            message: 'Must be UUID',
          },
        ],
      });
    }

    // Check self-link
    if (currentProductId && relatedProductId === currentProductId) {
      throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
        message: `Cannot link product to itself at index ${i}.`,
        details: [
          {
            field: `items[${i}].relatedProductId`,
            code: 'SELF_LINK_PROHIBITED',
            message: 'Product cannot link to itself',
          },
        ],
      });
    }

    // Validate kind
    if (
      typeof kind !== 'string' ||
      !PRODUCT_LINKS_CONSTANTS.ALLOWED_KINDS.includes(kind as any)
    ) {
      throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
        message: `Item at index ${i} has invalid "kind". Must be one of: ${PRODUCT_LINKS_CONSTANTS.ALLOWED_KINDS.join(', ')}.`,
        details: [
          {
            field: `items[${i}].kind`,
            code: 'INVALID_KIND',
            message: 'Invalid link kind',
          },
        ],
      });
    }

    // Check duplicate pair (relatedProductId, kind)
    const pairKey = `${relatedProductId}:${kind}`;
    if (seenPairs.has(pairKey)) {
      throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
        message: `Duplicate link pair (${relatedProductId}, ${kind}) at index ${i}.`,
        details: [
          {
            field: `items[${i}]`,
            code: 'DUPLICATE_LINK',
            message: 'Duplicate target and kind',
          },
        ],
      });
    }
    seenPairs.add(pairKey);

    // Validate sortOrder
    if (
      sortOrder === undefined ||
      sortOrder === null ||
      typeof sortOrder !== 'number' ||
      !Number.isInteger(sortOrder) ||
      sortOrder < 0
    ) {
      throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
        message: `Item at index ${i} has invalid "sortOrder". Must be an integer >= 0.`,
        details: [
          {
            field: `items[${i}].sortOrder`,
            code: 'INVALID_SORT_ORDER',
            message: 'Must be integer >= 0',
          },
        ],
      });
    }

    items.push({
      relatedProductId,
      kind: kind as 'related' | 'complementary',
      sortOrder,
    });
  }

  return { items };
}
