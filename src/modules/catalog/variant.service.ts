import { Injectable, Logger } from '@nestjs/common';
import { DatabaseService } from '../platform/database/database.service.js';
import { UnitOfWorkService } from '../platform/command/unit-of-work.service.js';
import { ETagService } from '../platform/concurrency/etag.service.js';
import { DomainException } from '../platform/errors/domain-exception.js';
import { DOMAIN_ERROR_CODES } from '../platform/errors/error-catalog.js';
import type { EffectiveStaffAuthority } from '../identity/identity.types.js';
import type { ActorContext } from './category.service.js';
import { ProductService } from './product.service.js';
import type { AdminProduct } from './product.dto.js';
import { computeCanonicalSignature } from './variant-signature.util.js';
import type {
  ProductOptionsInput,
  VariantInput,
  VariantPatchInput,
  AdminVariant,
} from './variant.dto.js';

interface ProductRow {
  id: string;
  brand_id: string | null;
  primary_category_id: string;
  status: 'draft' | 'published' | 'archived';
  base_cost_minor: string | number;
  specifications: Record<string, unknown>;
  youtube_video_id: string | null;
  video_thumbnail_asset_id: string | null;
  revision: string | number;
  published_at: Date | string | null;
  created_at: Date | string;
  updated_at: Date | string;
}

interface VariantRow {
  id: string;
  product_id: string;
  sku: string;
  option_signature: string;
  price_minor: string | number;
  compare_at_minor: string | number | null;
  weight_grams: number | null;
  low_stock_threshold: number;
  status: 'active' | 'archived';
  revision: string | number;
  created_at: Date | string;
  updated_at: Date | string;
}

interface ProductOptionRow {
  id: string;
  product_id: string;
  code: string;
  label_i18n: Record<string, string>;
  sort_order: number;
  created_at: Date | string;
}

interface OptionValueRow {
  id: string;
  option_id: string;
  code: string;
  label_i18n: Record<string, string>;
  sort_order: number;
  created_at: Date | string;
}

interface VariantOptionMappingRow {
  option_id: string;
  option_code: string;
  option_label: Record<string, string>;
  value_id: string;
  value_code: string;
  value_label: Record<string, string>;
}

@Injectable()
export class VariantService {
  private readonly logger = new Logger(VariantService.name);

  constructor(
    private readonly db: DatabaseService,
    private readonly uow: UnitOfWorkService,
    private readonly etagService: ETagService,
    private readonly productService: ProductService,
  ) {}

  private async queryHelper<T>(
    executor: { query: Function },
    sql: string,
    params?: unknown[],
  ): Promise<{ rows: T[] }> {
    return (await executor.query(sql, params)) as { rows: T[] };
  }

  /**
   * PUT /admin/products/{productId}/options
   * Defines or replaces product option dimensions and their discrete values.
   * Conforms to API SPECIFICATION.md § 8.1 line 591.
   * Protects referenced signatures: any option or value in use by existing variants cannot be removed.
   */
  async setProductOptions(
    productId: string,
    input: ProductOptionsInput,
    ifMatch: string | undefined,
    actor: ActorContext,
    staffAuthority?: EffectiveStaffAuthority,
  ): Promise<{ product: AdminProduct; etag: string }> {
    if (!ifMatch) {
      throw new DomainException(DOMAIN_ERROR_CODES.PRECONDITION_REQUIRED, {
        message: 'If-Match header is required for mutating product options.',
      });
    }

    return await this.uow.execute(async (ctx) => {
      // 1. Fetch and lock parent product
      const prodRes = await this.queryHelper<ProductRow>(
        ctx.client,
        `SELECT * FROM products WHERE id = $1 FOR UPDATE;`,
        [productId],
      );

      if (prodRes.rows.length === 0) {
        throw new DomainException(DOMAIN_ERROR_CODES.NOT_FOUND, {
          message: `Product with ID "${productId}" not found.`,
        });
      }

      const product = prodRes.rows[0];

      // 2. Concurrency ETag verification
      const currentETag = this.etagService.computeRevisionETag(
        'product',
        product.id,
        Number(product.revision),
      );

      if (ifMatch.trim() !== currentETag && ifMatch.trim() !== '*') {
        throw new DomainException(DOMAIN_ERROR_CODES.EDIT_CONFLICT, {
          message:
            'Product has been modified by another transaction. Please reload and retry.',
          details: [
            {
              field: 'headers.if-match',
              code: 'ETAG_MISMATCH',
              message: `Expected ETag ${currentETag}, got ${ifMatch}`,
            },
          ],
        });
      }

      // 3. Protect referenced signatures: fetch any options/values currently referenced by variants
      const referencedRes = await this.queryHelper<{
        option_code: string;
        value_code: string;
      }>(
        ctx.client,
        `SELECT DISTINCT
          po.code AS option_code,
          ov.code AS value_code
        FROM variant_option_values vov
        JOIN product_options po ON po.id = vov.option_id
        JOIN option_values ov ON ov.id = vov.value_id
        JOIN variants v ON v.id = vov.variant_id
        WHERE v.product_id = $1;`,
        [productId],
      );

      // Build quick lookup for incoming options
      const incomingOptionMap = new Map<string, Set<string>>();
      for (const opt of input.options) {
        const valSet = new Set<string>();
        for (const val of opt.values) {
          valSet.add(val.code);
        }
        incomingOptionMap.set(opt.code, valSet);
      }

      // Verify that every referenced (option_code, value_code) is retained
      for (const ref of referencedRes.rows) {
        const incomingValues = incomingOptionMap.get(ref.option_code);
        if (!incomingValues) {
          throw new DomainException(DOMAIN_ERROR_CODES.RESOURCE_IN_USE, {
            message: `Cannot remove option dimension "${ref.option_code}" because it is referenced by existing product variants.`,
            details: [
              {
                field: 'options',
                code: 'REFERENCED_OPTION_PROTECTED',
                message: `Referenced option "${ref.option_code}" cannot be removed`,
              },
            ],
          });
        }
        if (!incomingValues.has(ref.value_code)) {
          throw new DomainException(DOMAIN_ERROR_CODES.RESOURCE_IN_USE, {
            message: `Cannot remove option value "${ref.value_code}" from option "${ref.option_code}" because it is referenced by existing product variants.`,
            details: [
              {
                field: 'options',
                code: 'REFERENCED_OPTION_VALUE_PROTECTED',
                message: `Referenced value "${ref.value_code}" under option "${ref.option_code}" cannot be removed`,
              },
            ],
          });
        }
      }

      // 4. Fetch existing options and values in DB
      const existingOptionsRes = await this.queryHelper<ProductOptionRow>(
        ctx.client,
        `SELECT * FROM product_options WHERE product_id = $1;`,
        [productId],
      );
      const existingOptionsByCode = new Map<string, ProductOptionRow>();
      for (const opt of existingOptionsRes.rows) {
        existingOptionsByCode.set(opt.code, opt);
      }

      // 5. Upsert options and values
      const retainedOptionIds = new Set<string>();

      for (const optInput of input.options) {
        let optionId: string;
        const existingOpt = existingOptionsByCode.get(optInput.code);

        if (existingOpt) {
          optionId = existingOpt.id;
          await ctx.client.query(
            `UPDATE product_options
             SET label_i18n = $1, sort_order = $2
             WHERE id = $3;`,
            [JSON.stringify(optInput.label), optInput.sortOrder, optionId],
          );
        } else {
          const insertOptRes = await this.queryHelper<{ id: string }>(
            ctx.client,
            `INSERT INTO product_options (product_id, code, label_i18n, sort_order, created_at)
             VALUES ($1, $2, $3, $4, NOW())
             RETURNING id;`,
            [
              productId,
              optInput.code,
              JSON.stringify(optInput.label),
              optInput.sortOrder,
            ],
          );
          optionId = insertOptRes.rows[0].id;
        }

        retainedOptionIds.add(optionId);

        // Manage values for this option
        const existingValuesRes = await this.queryHelper<OptionValueRow>(
          ctx.client,
          `SELECT * FROM option_values WHERE option_id = $1;`,
          [optionId],
        );
        const existingValuesByCode = new Map<string, OptionValueRow>();
        for (const val of existingValuesRes.rows) {
          existingValuesByCode.set(val.code, val);
        }

        const retainedValueIds = new Set<string>();

        for (const valInput of optInput.values) {
          let valueId: string;
          const existingVal = existingValuesByCode.get(valInput.code);

          if (existingVal) {
            valueId = existingVal.id;
            await ctx.client.query(
              `UPDATE option_values
               SET label_i18n = $1, sort_order = $2
               WHERE id = $3;`,
              [JSON.stringify(valInput.label), valInput.sortOrder, valueId],
            );
          } else {
            const insertValRes = await this.queryHelper<{ id: string }>(
              ctx.client,
              `INSERT INTO option_values (option_id, code, label_i18n, sort_order, created_at)
               VALUES ($1, $2, $3, $4, NOW())
               RETURNING id;`,
              [
                optionId,
                valInput.code,
                JSON.stringify(valInput.label),
                valInput.sortOrder,
              ],
            );
            valueId = insertValRes.rows[0].id;
          }

          retainedValueIds.add(valueId);
        }

        // Delete unreferenced removed values for this option
        for (const existingVal of existingValuesRes.rows) {
          if (!retainedValueIds.has(existingVal.id)) {
            await ctx.client.query(`DELETE FROM option_values WHERE id = $1;`, [
              existingVal.id,
            ]);
          }
        }
      }

      // Delete unreferenced removed options and their values
      for (const existingOpt of existingOptionsRes.rows) {
        if (!retainedOptionIds.has(existingOpt.id)) {
          await ctx.client.query(
            `DELETE FROM option_values WHERE option_id = $1;`,
            [existingOpt.id],
          );
          await ctx.client.query(`DELETE FROM product_options WHERE id = $1;`, [
            existingOpt.id,
          ]);
        }
      }

      // 6. Increment parent product revision
      const newProductRevision = Number(product.revision) + 1;
      await ctx.client.query(
        `UPDATE products
         SET revision = $1, updated_at = NOW()
         WHERE id = $2;`,
        [newProductRevision, productId],
      );

      // 7. Record audit & outbox events
      ctx.recordAudit({
        actorUserId: actor.userId || null,
        actorSnapshot: { staffId: actor.id, role: actor.role },
        action: 'catalog.product_options_updated',
        resourceType: 'product',
        resourceIdentity: productId,
        correlationId: ctx.correlationId,
        afterRedacted: {
          productId,
          revision: newProductRevision,
          optionCount: input.options.length,
        },
      });

      ctx.recordOutbox({
        eventKey: `product:options_updated:${productId}:${newProductRevision}`,
        topic: 'catalog.product_changed',
        aggregateType: 'product',
        aggregateIdentity: productId,
        payload: {
          action: 'options_updated',
          productId,
          revision: newProductRevision,
          optionCount: input.options.length,
        },
      });

      // 8. Re-fetch full admin product representation
      const { entity, etag } = await this.productService.getAdminProductById(
        productId,
        staffAuthority,
      );

      return { product: entity, etag };
    });
  }

  /**
   * POST /admin/products/{productId}/variants
   * Creates an additional product variant with parent ETag check and zero initial inventory balance.
   * Conforms to API SPECIFICATION.md § 8.1 line 592.
   */
  async createVariant(
    productId: string,
    input: VariantInput,
    ifMatch: string | undefined,
    actor: ActorContext,
  ): Promise<{ variant: AdminVariant; etag: string }> {
    if (!ifMatch) {
      throw new DomainException(DOMAIN_ERROR_CODES.PRECONDITION_REQUIRED, {
        message:
          'If-Match header with parent product ETag is required to create a variant.',
      });
    }

    return await this.uow.execute(async (ctx) => {
      // 1. Fetch and lock parent product
      const prodRes = await this.queryHelper<ProductRow>(
        ctx.client,
        `SELECT * FROM products WHERE id = $1 FOR UPDATE;`,
        [productId],
      );

      if (prodRes.rows.length === 0) {
        throw new DomainException(DOMAIN_ERROR_CODES.NOT_FOUND, {
          message: `Parent product with ID "${productId}" not found.`,
        });
      }

      const product = prodRes.rows[0];

      // 2. Concurrency ETag verification against parent product
      const parentETag = this.etagService.computeRevisionETag(
        'product',
        product.id,
        Number(product.revision),
      );

      if (ifMatch.trim() !== parentETag && ifMatch.trim() !== '*') {
        throw new DomainException(DOMAIN_ERROR_CODES.EDIT_CONFLICT, {
          message:
            'Parent product has been modified by another transaction. Please reload and retry.',
          details: [
            {
              field: 'headers.if-match',
              code: 'ETAG_MISMATCH',
              message: `Expected parent ETag ${parentETag}, got ${ifMatch}`,
            },
          ],
        });
      }

      // 3. Fetch defined product options & values
      const optRowsRes = await this.queryHelper<{
        option_id: string;
        option_code: string;
        value_id: string;
        value_code: string;
      }>(
        ctx.client,
        `SELECT
          po.id AS option_id,
          po.code AS option_code,
          ov.id AS value_id,
          ov.code AS value_code
        FROM product_options po
        JOIN option_values ov ON ov.option_id = po.id
        WHERE po.product_id = $1;`,
        [productId],
      );

      // Group defined options and their allowed values
      const definedOptions = new Map<
        string,
        { optionId: string; values: Map<string, string> }
      >();
      for (const r of optRowsRes.rows) {
        if (!definedOptions.has(r.option_code)) {
          definedOptions.set(r.option_code, {
            optionId: r.option_id,
            values: new Map(),
          });
        }
        definedOptions.get(r.option_code)!.values.set(r.value_code, r.value_id);
      }

      const selectedOptionValues = input.optionValues ?? [];

      // Validate option completeness
      if (definedOptions.size > 0) {
        if (selectedOptionValues.length !== definedOptions.size) {
          throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
            message: `Product defines ${definedOptions.size} option dimensions. Variant must specify exactly one value for each option dimension.`,
            details: [
              {
                field: 'optionValues',
                code: 'INCOMPLETE_OPTION_AXES',
                message: `Expected ${definedOptions.size} option axes, got ${selectedOptionValues.length}`,
              },
            ],
          });
        }

        for (const pair of selectedOptionValues) {
          const optDef = definedOptions.get(pair.optionCode);
          if (!optDef) {
            throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
              message: `Option axis "${pair.optionCode}" is not defined on this product.`,
              details: [
                {
                  field: 'optionValues',
                  code: 'UNDEFINED_OPTION_AXIS',
                  message: `Undefined option axis: ${pair.optionCode}`,
                },
              ],
            });
          }

          if (!optDef.values.has(pair.valueCode)) {
            throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
              message: `Value "${pair.valueCode}" is not defined for option "${pair.optionCode}".`,
              details: [
                {
                  field: 'optionValues',
                  code: 'UNDEFINED_OPTION_VALUE',
                  message: `Undefined option value "${pair.valueCode}" for option "${pair.optionCode}"`,
                },
              ],
            });
          }
        }
      } else {
        if (selectedOptionValues.length > 0) {
          throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
            message:
              'Product defines no option dimensions. Variant cannot specify option values.',
            details: [
              {
                field: 'optionValues',
                code: 'CHOICES_NOT_DEFINED',
                message: 'No option dimensions exist on this product',
              },
            ],
          });
        }
      }

      // Compute canonical signature
      const optionSignature = computeCanonicalSignature(selectedOptionValues);

      // 4. Validate SKU uniqueness globally
      const dupSkuRes = await this.queryHelper<{ id: string }>(
        ctx.client,
        `SELECT id FROM variants WHERE sku = $1;`,
        [input.sku],
      );

      if (dupSkuRes.rows.length > 0) {
        throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
          message: `Variant with SKU "${input.sku}" already exists.`,
          details: [
            {
              field: 'sku',
              code: 'DUPLICATE_SKU',
              message: 'SKU must be globally unique',
            },
          ],
        });
      }

      // 5. Validate duplicate signature on this product
      const dupSigRes = await this.queryHelper<{ id: string }>(
        ctx.client,
        `SELECT id FROM variants WHERE product_id = $1 AND option_signature = $2;`,
        [productId, optionSignature],
      );

      if (dupSigRes.rows.length > 0) {
        throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
          message: `A variant with signature "${optionSignature}" already exists for this product.`,
          details: [
            {
              field: 'optionValues',
              code: 'DUPLICATE_VARIANT_SIGNATURE',
              message: 'A variant with this choice signature already exists',
            },
          ],
        });
      }

      // 6. Insert variant row
      const varRes = await this.queryHelper<VariantRow>(
        ctx.client,
        `INSERT INTO variants (
          product_id,
          sku,
          option_signature,
          price_minor,
          compare_at_minor,
          weight_grams,
          low_stock_threshold,
          status,
          revision,
          created_at,
          updated_at
        ) VALUES ($1, $2, $3, $4, $5, $6, $7, 'active', 1, NOW(), NOW())
        RETURNING *;`,
        [
          productId,
          input.sku,
          optionSignature,
          input.priceMinor,
          input.compareAtMinor ?? null,
          input.weightGrams ?? null,
          input.lowStockThreshold ?? 0,
        ],
      );
      const variant = varRes.rows[0];

      // 7. Insert variant_option_values mapping
      for (const pair of selectedOptionValues) {
        const optDef = definedOptions.get(pair.optionCode)!;
        const valueId = optDef.values.get(pair.valueCode)!;

        await ctx.client.query(
          `INSERT INTO variant_option_values (variant_id, option_id, value_id, created_at)
           VALUES ($1, $2, $3, NOW());`,
          [variant.id, optDef.optionId, valueId],
        );
      }

      // 8. Initialize zero-stock inventory balance
      await ctx.client.query(
        `INSERT INTO inventory_balances (
          variant_id,
          sellable_on_hand,
          reserved_quantity,
          quarantine_quantity,
          damaged_quantity,
          weighted_average_cost,
          revision,
          created_at,
          updated_at
        ) VALUES ($1, 0, 0, 0, 0, '0', 1, NOW(), NOW());`,
        [variant.id],
      );

      // 9. Increment parent product revision
      const newParentRevision = Number(product.revision) + 1;
      await ctx.client.query(
        `UPDATE products
         SET revision = $1, updated_at = NOW()
         WHERE id = $2;`,
        [newParentRevision, productId],
      );

      // 10. Record audit and outbox events
      ctx.recordAudit({
        actorUserId: actor.userId || null,
        actorSnapshot: { staffId: actor.id, role: actor.role },
        action: 'catalog.variant_created',
        resourceType: 'variant',
        resourceIdentity: variant.id,
        correlationId: ctx.correlationId,
        afterRedacted: {
          variantId: variant.id,
          productId,
          sku: variant.sku,
          optionSignature,
          priceMinor: String(variant.price_minor),
        },
      });

      ctx.recordOutbox({
        eventKey: `variant:created:${variant.id}:1`,
        topic: 'catalog.variant_changed',
        aggregateType: 'variant',
        aggregateIdentity: variant.id,
        payload: {
          action: 'created',
          variantId: variant.id,
          productId,
          sku: variant.sku,
          optionSignature,
          revision: 1,
        },
      });

      // 11. Assemble AdminVariant output
      const adminVariant = await this.assembleAdminVariant(variant, ctx.client);
      const etag = this.etagService.computeRevisionETag(
        'variant',
        variant.id,
        1,
      );

      return { variant: adminVariant, etag };
    });
  }

  /**
   * PATCH /admin/variants/{variantId}
   * Updates variant pricing, SKU, status, or option values.
   * Conforms to API SPECIFICATION.md § 8.1 line 593.
   * If optionValues are updated, blocks mutation if historical orders or stock movements exist.
   * Atomically increments both variant revision and parent product publication revision.
   */
  async updateVariant(
    variantId: string,
    input: VariantPatchInput,
    ifMatch: string | undefined,
    actor: ActorContext,
  ): Promise<{ variant: AdminVariant; etag: string }> {
    if (!ifMatch) {
      throw new DomainException(DOMAIN_ERROR_CODES.PRECONDITION_REQUIRED, {
        message:
          'If-Match header with variant ETag is required to update a variant.',
      });
    }

    return await this.uow.execute(async (ctx) => {
      // 1. Fetch and lock variant
      const varRes = await this.queryHelper<VariantRow>(
        ctx.client,
        `SELECT * FROM variants WHERE id = $1 FOR UPDATE;`,
        [variantId],
      );

      if (varRes.rows.length === 0) {
        throw new DomainException(DOMAIN_ERROR_CODES.NOT_FOUND, {
          message: `Variant with ID "${variantId}" not found.`,
        });
      }

      const variant = varRes.rows[0];

      // 2. Lock parent product
      const prodRes = await this.queryHelper<ProductRow>(
        ctx.client,
        `SELECT * FROM products WHERE id = $1 FOR UPDATE;`,
        [variant.product_id],
      );
      const product = prodRes.rows[0];

      // 3. Concurrency ETag verification
      const currentETag = this.etagService.computeRevisionETag(
        'variant',
        variant.id,
        Number(variant.revision),
      );

      if (ifMatch.trim() !== currentETag && ifMatch.trim() !== '*') {
        throw new DomainException(DOMAIN_ERROR_CODES.EDIT_CONFLICT, {
          message:
            'Variant has been modified by another transaction. Please reload and retry.',
          details: [
            {
              field: 'headers.if-match',
              code: 'ETAG_MISMATCH',
              message: `Expected ETag ${currentETag}, got ${ifMatch}`,
            },
          ],
        });
      }

      // 4. Validate effective compareAt and price equation
      const effectivePriceMinor =
        input.priceMinor !== undefined
          ? input.priceMinor
          : String(variant.price_minor);

      const effectiveCompareAtMinor =
        input.compareAtMinor !== undefined
          ? input.compareAtMinor
          : variant.compare_at_minor !== null
            ? String(variant.compare_at_minor)
            : null;

      if (
        effectiveCompareAtMinor !== null &&
        BigInt(effectiveCompareAtMinor) < BigInt(effectivePriceMinor)
      ) {
        throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
          message: 'Variant compareAtMinor cannot be less than priceMinor.',
          details: [
            {
              field: 'compareAtMinor',
              code: 'COMPARE_AT_LESS_THAN_PRICE',
              message: 'Compare-at price cannot be below selling price',
            },
          ],
        });
      }

      // 5. Validate SKU uniqueness if changing
      if (input.sku !== undefined && input.sku !== variant.sku) {
        const dupSkuRes = await this.queryHelper<{ id: string }>(
          ctx.client,
          `SELECT id FROM variants WHERE sku = $1 AND id <> $2;`,
          [input.sku, variantId],
        );
        if (dupSkuRes.rows.length > 0) {
          throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
            message: `Variant with SKU "${input.sku}" already exists.`,
            details: [
              {
                field: 'sku',
                code: 'DUPLICATE_SKU',
                message: 'SKU must be globally unique',
              },
            ],
          });
        }
      }

      // 6. Handle option values / signature update if supplied
      let targetSignature = variant.option_signature;

      if (input.optionValues !== undefined) {
        // Fetch defined options and values on parent product
        const optRowsRes = await this.queryHelper<{
          option_id: string;
          option_code: string;
          value_id: string;
          value_code: string;
        }>(
          ctx.client,
          `SELECT
            po.id AS option_id,
            po.code AS option_code,
            ov.id AS value_id,
            ov.code AS value_code
          FROM product_options po
          JOIN option_values ov ON ov.option_id = po.id
          WHERE po.product_id = $1;`,
          [variant.product_id],
        );

        const definedOptions = new Map<
          string,
          { optionId: string; values: Map<string, string> }
        >();
        for (const r of optRowsRes.rows) {
          if (!definedOptions.has(r.option_code)) {
            definedOptions.set(r.option_code, {
              optionId: r.option_id,
              values: new Map(),
            });
          }
          definedOptions
            .get(r.option_code)!
            .values.set(r.value_code, r.value_id);
        }

        const selectedOptionValues = input.optionValues;

        if (definedOptions.size > 0) {
          if (selectedOptionValues.length !== definedOptions.size) {
            throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
              message: `Product defines ${definedOptions.size} option dimensions. Variant must specify exactly one value for each option dimension.`,
              details: [
                {
                  field: 'optionValues',
                  code: 'INCOMPLETE_OPTION_AXES',
                  message: `Expected ${definedOptions.size} option axes, got ${selectedOptionValues.length}`,
                },
              ],
            });
          }

          for (const pair of selectedOptionValues) {
            const optDef = definedOptions.get(pair.optionCode);
            if (!optDef) {
              throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
                message: `Option axis "${pair.optionCode}" is not defined on this product.`,
                details: [
                  {
                    field: 'optionValues',
                    code: 'UNDEFINED_OPTION_AXIS',
                    message: `Undefined option axis: ${pair.optionCode}`,
                  },
                ],
              });
            }

            if (!optDef.values.has(pair.valueCode)) {
              throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
                message: `Value "${pair.valueCode}" is not defined for option "${pair.optionCode}".`,
                details: [
                  {
                    field: 'optionValues',
                    code: 'UNDEFINED_OPTION_VALUE',
                    message: `Undefined option value "${pair.valueCode}" for option "${pair.optionCode}"`,
                  },
                ],
              });
            }
          }
        } else {
          if (selectedOptionValues.length > 0) {
            throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
              message:
                'Product defines no option dimensions. Variant cannot specify option values.',
              details: [
                {
                  field: 'optionValues',
                  code: 'CHOICES_NOT_DEFINED',
                  message: 'No option dimensions exist on this product',
                },
              ],
            });
          }
        }

        const newSignature = computeCanonicalSignature(selectedOptionValues);

        if (newSignature !== variant.option_signature) {
          // Check historical immutability: orders and stock movements
          const orderItemsRes = await this.queryHelper<{ id: string }>(
            ctx.client,
            `SELECT id FROM order_items WHERE variant_id = $1 LIMIT 1;`,
            [variantId],
          );

          if (orderItemsRes.rows.length > 0) {
            throw new DomainException(DOMAIN_ERROR_CODES.RESOURCE_IN_USE, {
              message:
                'Variant option signature is immutable because historical orders exist for this variant.',
              details: [
                {
                  field: 'optionValues',
                  code: 'VARIANT_SIGNATURE_IMMUTABLE',
                  message: 'Historical order items reference this variant',
                },
              ],
            });
          }

          const stockMovementsRes = await this.queryHelper<{ id: string }>(
            ctx.client,
            `SELECT id FROM stock_movements WHERE variant_id = $1 LIMIT 1;`,
            [variantId],
          );

          if (stockMovementsRes.rows.length > 0) {
            throw new DomainException(DOMAIN_ERROR_CODES.RESOURCE_IN_USE, {
              message:
                'Variant option signature is immutable because historical stock movements exist for this variant.',
              details: [
                {
                  field: 'optionValues',
                  code: 'VARIANT_SIGNATURE_IMMUTABLE',
                  message: 'Historical stock movements reference this variant',
                },
              ],
            });
          }

          // Check duplicate signature on product
          const dupSigRes = await this.queryHelper<{ id: string }>(
            ctx.client,
            `SELECT id FROM variants WHERE product_id = $1 AND option_signature = $2 AND id <> $3;`,
            [variant.product_id, newSignature, variantId],
          );

          if (dupSigRes.rows.length > 0) {
            throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
              message: `A variant with signature "${newSignature}" already exists for this product.`,
              details: [
                {
                  field: 'optionValues',
                  code: 'DUPLICATE_VARIANT_SIGNATURE',
                  message:
                    'A variant with this choice signature already exists',
                },
              ],
            });
          }

          // Replace variant_option_values
          await ctx.client.query(
            `DELETE FROM variant_option_values WHERE variant_id = $1;`,
            [variantId],
          );

          for (const pair of selectedOptionValues) {
            const optDef = definedOptions.get(pair.optionCode)!;
            const valueId = optDef.values.get(pair.valueCode)!;

            await ctx.client.query(
              `INSERT INTO variant_option_values (variant_id, option_id, value_id, created_at)
               VALUES ($1, $2, $3, NOW());`,
              [variantId, optDef.optionId, valueId],
            );
          }

          targetSignature = newSignature;
        }
      }

      // 7. Increment variant revision
      const newVariantRevision = Number(variant.revision) + 1;

      // 8. Update variants table
      const updateVarRes = await this.queryHelper<VariantRow>(
        ctx.client,
        `UPDATE variants
         SET
           sku = COALESCE($1, sku),
           option_signature = $2,
           price_minor = COALESCE($3, price_minor),
           compare_at_minor = CASE WHEN $4::boolean THEN $5 ELSE compare_at_minor END,
           weight_grams = CASE WHEN $6::boolean THEN $7 ELSE weight_grams END,
           low_stock_threshold = COALESCE($8, low_stock_threshold),
           status = COALESCE($9, status),
           revision = $10,
           updated_at = NOW()
         WHERE id = $11
         RETURNING *;`,
        [
          input.sku ?? null,
          targetSignature,
          input.priceMinor ?? null,
          input.compareAtMinor !== undefined,
          input.compareAtMinor ?? null,
          input.weightGrams !== undefined,
          input.weightGrams ?? null,
          input.lowStockThreshold ?? null,
          input.status ?? null,
          newVariantRevision,
          variantId,
        ],
      );
      const updatedVariant = updateVarRes.rows[0];

      // 9. Increment parent product revision
      const newParentRevision = Number(product.revision) + 1;
      await ctx.client.query(
        `UPDATE products
         SET revision = $1, updated_at = NOW()
         WHERE id = $2;`,
        [newParentRevision, variant.product_id],
      );

      // 10. Record audit and outbox events
      ctx.recordAudit({
        actorUserId: actor.userId || null,
        actorSnapshot: { staffId: actor.id, role: actor.role },
        action: 'catalog.variant_updated',
        resourceType: 'variant',
        resourceIdentity: variantId,
        correlationId: ctx.correlationId,
        afterRedacted: {
          variantId,
          productId: variant.product_id,
          sku: updatedVariant.sku,
          status: updatedVariant.status,
          revision: newVariantRevision,
          parentRevision: newParentRevision,
        },
      });

      ctx.recordOutbox({
        eventKey: `variant:updated:${variantId}:${newVariantRevision}`,
        topic: 'catalog.variant_changed',
        aggregateType: 'variant',
        aggregateIdentity: variantId,
        payload: {
          action: 'updated',
          variantId,
          productId: variant.product_id,
          sku: updatedVariant.sku,
          status: updatedVariant.status,
          revision: newVariantRevision,
        },
      });

      // 11. Assemble AdminVariant output
      const adminVariant = await this.assembleAdminVariant(
        updatedVariant,
        ctx.client,
      );
      const etag = this.etagService.computeRevisionETag(
        'variant',
        variantId,
        newVariantRevision,
      );

      return { variant: adminVariant, etag };
    });
  }

  /**
   * GET /admin/variants/{variantId}
   * Retrieves single admin variant detail.
   */
  async getVariantById(
    variantId: string,
  ): Promise<{ variant: AdminVariant; etag: string }> {
    const varRes = await this.queryHelper<VariantRow>(
      this.db,
      `SELECT * FROM variants WHERE id = $1;`,
      [variantId],
    );

    if (varRes.rows.length === 0) {
      throw new DomainException(DOMAIN_ERROR_CODES.NOT_FOUND, {
        message: `Variant with ID "${variantId}" not found.`,
      });
    }

    const variant = varRes.rows[0];
    const adminVariant = await this.assembleAdminVariant(variant, this.db);
    const etag = this.etagService.computeRevisionETag(
      'variant',
      variant.id,
      Number(variant.revision),
    );

    return { variant: adminVariant, etag };
  }

  /**
   * Helper: Assembles full AdminVariant representation with populated option values.
   */
  private async assembleAdminVariant(
    variant: VariantRow,
    queryRunner?: { query: Function },
  ): Promise<AdminVariant> {
    const dbClient = queryRunner || this.db;

    const optValuesRes = await this.queryHelper<VariantOptionMappingRow>(
      dbClient,
      `SELECT
        vov.option_id,
        po.code AS option_code,
        po.label_i18n AS option_label,
        vov.value_id,
        ov.code AS value_code,
        ov.label_i18n AS value_label
      FROM variant_option_values vov
      JOIN product_options po ON po.id = vov.option_id
      JOIN option_values ov ON ov.id = vov.value_id
      WHERE vov.variant_id = $1
      ORDER BY po.sort_order ASC, po.code ASC;`,
      [variant.id],
    );

    const optionValues = optValuesRes.rows.map((r) => ({
      optionId: r.option_id,
      optionCode: r.option_code,
      valueId: r.value_id,
      valueCode: r.value_code,
      optionLabel: r.option_label ?? {},
      valueLabel: r.value_label ?? {},
    }));

    return {
      id: variant.id,
      productId: variant.product_id,
      sku: variant.sku,
      priceMinor: String(variant.price_minor),
      compareAtMinor:
        variant.compare_at_minor !== null
          ? String(variant.compare_at_minor)
          : null,
      weightGrams: variant.weight_grams,
      lowStockThreshold: variant.low_stock_threshold,
      status: variant.status,
      optionSignature: variant.option_signature,
      optionValues,
      revision: Number(variant.revision),
      createdAt: new Date(variant.created_at).toISOString(),
      updatedAt: new Date(variant.updated_at).toISOString(),
    };
  }
}
