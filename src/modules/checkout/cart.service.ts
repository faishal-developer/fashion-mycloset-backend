import { Injectable, Logger, Optional } from '@nestjs/common';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import type { FastifyRequest } from 'fastify';
import { DatabaseService } from '../platform/database/database.service.js';
import { UnitOfWorkService } from '../platform/command/unit-of-work.service.js';
import { ETagService } from '../platform/concurrency/etag.service.js';
import { DomainException } from '../platform/errors/domain-exception.js';
import { DOMAIN_ERROR_CODES } from '../platform/errors/error-catalog.js';
import { TokenService } from '../identity/token/token.service.js';
import { AuthSessionService } from '../identity/session/auth-session.service.js';
import type { AccessJwtClaims } from '../identity/token/token.types.js';
import {
  parseCookies,
  getAuthTokenFromCookies,
} from '../platform/http/cookie.util.js';
import { PricingService } from '../pricing/pricing.service.js';
import type { PricingLineItem } from '../pricing/pricing.types.js';
import { CART_CONSTANTS } from './cart.constants.js';
import type {
  CartRecord,
  CartItemRecord,
  CartView,
  CartItemView,
  CallerCartContext,
  VariantSeed,
  ProductSeed,
  BalanceSeed,
} from './cart.types.js';

export function parseOptionSignature(
  sig?: string | null,
): Record<string, string> {
  if (!sig || !sig.trim()) return {};
  const options: Record<string, string> = {};
  const parts = sig.split('|');
  for (const part of parts) {
    const idx = part.indexOf(':');
    if (idx !== -1) {
      const key = part.slice(0, idx).trim();
      const val = part.slice(idx + 1).trim();
      if (key) options[key] = val;
    }
  }
  return options;
}

@Injectable()
export class CartService {
  private readonly logger = new Logger(CartService.name);

  // In-memory test store fallback
  private readonly memoryCarts = new Map<string, CartRecord>();
  private readonly memoryCartItems = new Map<string, CartItemRecord>(); // Key: `${cartId}:${variantId}`
  private readonly memoryVariants = new Map<string, VariantSeed>();
  private readonly memoryProducts = new Map<string, ProductSeed>();
  private readonly memoryBalances = new Map<string, BalanceSeed>();

  constructor(
    private readonly db: DatabaseService,
    private readonly uow: UnitOfWorkService,
    private readonly etagService: ETagService,
    @Optional() private readonly tokenService?: TokenService,
    @Optional() private readonly authSessionService?: AuthSessionService,
    @Optional() private readonly pricingService?: PricingService,
  ) {}

  /**
   * Clears in-memory stores for isolated testing.
   */
  public resetMemoryStore(): void {
    this.memoryCarts.clear();
    this.memoryCartItems.clear();
    this.memoryVariants.clear();
    this.memoryProducts.clear();
    this.memoryBalances.clear();
  }

  /**
   * Test seeder helpers.
   */
  public seedVariant(variant: VariantSeed): void {
    this.memoryVariants.set(variant.id, {
      ...variant,
      status: variant.status ?? 'active',
      optionSignature: variant.optionSignature ?? '',
    });
  }

  public getMemoryVariant(variantId: string): VariantSeed | undefined {
    return this.memoryVariants.get(variantId);
  }

  public seedProduct(product: ProductSeed): void {
    this.memoryProducts.set(product.id, {
      ...product,
      status: product.status ?? 'published',
    });
  }

  public getMemoryProduct(productId: string): ProductSeed | undefined {
    return this.memoryProducts.get(productId);
  }

  public seedInventoryBalance(balance: BalanceSeed): void {
    this.memoryBalances.set(balance.variantId, { ...balance });
  }

  public getMemoryBalance(variantId: string): BalanceSeed | undefined {
    return this.memoryBalances.get(variantId);
  }

  public adjustMemoryBalanceReservedQuantity(
    variantId: string,
    delta: number,
  ): void {
    const bal = this.memoryBalances.get(variantId);
    if (bal) {
      bal.reservedQuantity += delta;
    }
  }

  /**
   * Generates a 32-byte cryptographically secure random token and its SHA-256 hash.
   */
  public generateGuestToken(): { rawToken: string; tokenHash: string } {
    const rawToken = randomBytes(CART_CONSTANTS.GUEST_TOKEN_BYTES).toString(
      'base64url',
    );
    const tokenHash = createHash('sha256').update(rawToken).digest('hex');
    return { rawToken, tokenHash };
  }

  /**
   * Resolves caller cart context from FastifyRequest:
   * 1. Checks customer access cookie or Bearer JWT.
   * 2. If valid customer session -> context is customer.
   * 3. Else checks guest cart cookie or X-Cart-Token header.
   */
  public async resolveCallerContext(
    request: FastifyRequest,
  ): Promise<CallerCartContext> {
    const cookieHeader = request.headers.cookie;
    const cookies = parseCookies(cookieHeader);

    // 1. Try customer authentication
    let customerToken = getAuthTokenFromCookies(cookies, 'customer', 'access');
    if (!customerToken) {
      const authHeader = request.headers.authorization;
      if (typeof authHeader === 'string' && authHeader.startsWith('Bearer ')) {
        customerToken = authHeader.substring(7).trim();
      }
    }

    if (customerToken && this.tokenService && this.authSessionService) {
      try {
        const claims = this.tokenService.verifyToken<AccessJwtClaims>(
          customerToken,
          'customer',
          'access',
        );
        const authContext =
          await this.authSessionService.validateAccessSession(claims);
        if (authContext?.user?.id) {
          let customerProfileId = authContext.user.id;
          if (typeof this.db.isConfigured === 'function' && this.db.isConfigured()) {
            try {
              const cpRes = await this.db.query<{ id: string }>(
                `SELECT id FROM customer_profiles WHERE user_id = $1 LIMIT 1;`,
                [authContext.user.id],
              );
              if (cpRes.rows[0]?.id) {
                customerProfileId = cpRes.rows[0].id;
              }
            } catch (err) {
              this.logger.warn(`Failed to resolve customer profile id for user ${authContext.user.id}: ${(err as Error).message}`);
            }
          }

          const rawGuestToken =
            cookies[CART_CONSTANTS.COOKIE_NAMES.secureGuestCart] ??
            cookies[CART_CONSTANTS.COOKIE_NAMES.insecureGuestCart] ??
            (typeof request.headers['x-cart-token'] === 'string'
              ? request.headers['x-cart-token'].trim()
              : undefined);
          let guestTokenHash: string | undefined;
          if (rawGuestToken && rawGuestToken.length >= 16) {
            guestTokenHash = createHash('sha256')
              .update(rawGuestToken)
              .digest('hex');
          }
          return {
            type: 'customer',
            customerId: customerProfileId,
            rawGuestToken,
            guestTokenHash,
          };
        }
      } catch (err) {
        this.logger.debug(
          `Customer token validation fell back to guest: ${(err as Error).message}`,
        );
      }
    }

    // 2. Try guest capability
    const rawGuestToken =
      cookies[CART_CONSTANTS.COOKIE_NAMES.secureGuestCart] ??
      cookies[CART_CONSTANTS.COOKIE_NAMES.insecureGuestCart] ??
      (typeof request.headers['x-cart-token'] === 'string'
        ? request.headers['x-cart-token'].trim()
        : undefined);

    if (rawGuestToken && rawGuestToken.length >= 16) {
      const guestTokenHash = createHash('sha256')
        .update(rawGuestToken)
        .digest('hex');
      return {
        type: 'guest',
        rawGuestToken,
        guestTokenHash,
      };
    }

    return { type: 'guest' };
  }

  /**
   * Resolves existing active cart or creates a new one.
   * If isCreate is false, returns null when no active cart exists.
   */
  public async resolveOrCreateActiveCart(
    ctx: CallerCartContext,
    isCreate: boolean,
  ): Promise<CartRecord | null> {
    const isDb = this.db.isConfigured();

    if (isDb) {
      return this.resolveOrCreateActiveCartDb(ctx, isCreate);
    }
    return this.resolveOrCreateActiveCartMemory(ctx, isCreate);
  }

  private async resolveOrCreateActiveCartDb(
    ctx: CallerCartContext,
    isCreate: boolean,
  ): Promise<CartRecord | null> {
    const now = new Date();

    if (ctx.type === 'customer' && ctx.customerId) {
      const existing = await this.db.query<CartRecord>(
        `SELECT id, customer_id, guest_token_hash, status, last_activity_at, expires_at, revision, updated_at, created_at
         FROM carts
         WHERE customer_id = $1 AND status = 'active'
         LIMIT 1;`,
        [ctx.customerId],
      );

      if (existing.rows.length > 0) {
        const cart = existing.rows[0];
        if (new Date(cart.expires_at) < now) {
          // Expired cart -> mark abandoned
          await this.db.query(
            `UPDATE carts SET status = 'abandoned', updated_at = NOW() WHERE id = $1;`,
            [cart.id],
          );
          if (!isCreate) return null;
        } else {
          // Touch rolling expiry
          const updated = await this.db.query<CartRecord>(
            `UPDATE carts
             SET last_activity_at = NOW(), expires_at = NOW() + INTERVAL '30 days', updated_at = NOW()
             WHERE id = $1
             RETURNING id, customer_id, guest_token_hash, status, last_activity_at, expires_at, revision, updated_at, created_at;`,
            [cart.id],
          );
          return updated.rows[0];
        }
      }

      if (!isCreate) return null;

      // Create new customer cart
      try {
        const created = await this.db.query<CartRecord>(
          `INSERT INTO carts (id, customer_id, guest_token_hash, status, last_activity_at, expires_at, revision, updated_at, created_at)
           VALUES (gen_random_uuid(), $1, NULL, 'active', NOW(), NOW() + INTERVAL '30 days', 1, NOW(), NOW())
           RETURNING id, customer_id, guest_token_hash, status, last_activity_at, expires_at, revision, updated_at, created_at;`,
          [ctx.customerId],
        );
        return created.rows[0];
      } catch (err: any) {
        if (err.code === '23505') {
          // Concurrent race winner handled
          const retry = await this.db.query<CartRecord>(
            `SELECT id, customer_id, guest_token_hash, status, last_activity_at, expires_at, revision, updated_at, created_at
             FROM carts
             WHERE customer_id = $1 AND status = 'active'
             LIMIT 1;`,
            [ctx.customerId],
          );
          return retry.rows[0] ?? null;
        }
        throw err;
      }
    }

    // Guest context
    if (ctx.guestTokenHash) {
      const existing = await this.db.query<CartRecord>(
        `SELECT id, customer_id, guest_token_hash, status, last_activity_at, expires_at, revision, updated_at, created_at
         FROM carts
         WHERE guest_token_hash = $1 AND status = 'active'
         LIMIT 1;`,
        [ctx.guestTokenHash],
      );

      if (existing.rows.length > 0) {
        const cart = existing.rows[0];
        if (new Date(cart.expires_at) < now) {
          // Expired
          await this.db.query(
            `UPDATE carts SET status = 'abandoned', updated_at = NOW() WHERE id = $1;`,
            [cart.id],
          );
          if (!isCreate) return null;
        } else {
          // Touch rolling expiry
          const updated = await this.db.query<CartRecord>(
            `UPDATE carts
             SET last_activity_at = NOW(), expires_at = NOW() + INTERVAL '30 days', updated_at = NOW()
             WHERE id = $1
             RETURNING id, customer_id, guest_token_hash, status, last_activity_at, expires_at, revision, updated_at, created_at;`,
            [cart.id],
          );
          return updated.rows[0];
        }
      }
    }

    if (!isCreate) return null;

    // Generate fresh guest token
    const { rawToken, tokenHash } = this.generateGuestToken();
    ctx.rawGuestToken = rawToken;
    ctx.guestTokenHash = tokenHash;
    ctx.isNewGuestToken = true;

    try {
      const created = await this.db.query<CartRecord>(
        `INSERT INTO carts (id, customer_id, guest_token_hash, status, last_activity_at, expires_at, revision, updated_at, created_at)
         VALUES (gen_random_uuid(), NULL, $1, 'active', NOW(), NOW() + INTERVAL '30 days', 1, NOW(), NOW())
         RETURNING id, customer_id, guest_token_hash, status, last_activity_at, expires_at, revision, updated_at, created_at;`,
        [tokenHash],
      );
      return created.rows[0];
    } catch (err: any) {
      if (err.code === '23505') {
        const retry = await this.db.query<CartRecord>(
          `SELECT id, customer_id, guest_token_hash, status, last_activity_at, expires_at, revision, updated_at, created_at
           FROM carts
           WHERE guest_token_hash = $1 AND status = 'active'
           LIMIT 1;`,
          [tokenHash],
        );
        return retry.rows[0] ?? null;
      }
      throw err;
    }
  }

  /**
   * Resolves cart for quote creation. Validates whether the caller's cart is active,
   * converted, merged, or nonexistent.
   */
  public async resolveCartForQuote(
    ctx: CallerCartContext,
  ): Promise<CartRecord> {
    const activeCart = await this.resolveOrCreateActiveCart(ctx, false);
    if (activeCart) {
      return activeCart;
    }

    const isDb = this.db.isConfigured();
    if (isDb) {
      if (ctx.type === 'customer' && ctx.customerId) {
        const res = await this.db.query<CartRecord>(
          `SELECT id, customer_id, guest_token_hash, status, last_activity_at, expires_at, revision, updated_at, created_at
           FROM carts
           WHERE customer_id = $1
           ORDER BY updated_at DESC
           LIMIT 1;`,
          [ctx.customerId],
        );
        if (res.rows.length > 0) {
          const c = res.rows[0];
          if (c.status === 'converted') {
            throw new DomainException(
              DOMAIN_ERROR_CODES.CART_ALREADY_CONVERTED,
              {
                message: 'Cart has already been converted to an order.',
              },
            );
          }
          if (c.status === 'merged') {
            throw new DomainException(DOMAIN_ERROR_CODES.QUOTE_CHANGED, {
              message: 'Cart has been merged into another cart.',
            });
          }
        }
      } else if (ctx.guestTokenHash) {
        const res = await this.db.query<CartRecord>(
          `SELECT id, customer_id, guest_token_hash, status, last_activity_at, expires_at, revision, updated_at, created_at
           FROM carts
           WHERE guest_token_hash = $1
           ORDER BY updated_at DESC
           LIMIT 1;`,
          [ctx.guestTokenHash],
        );
        if (res.rows.length > 0) {
          const c = res.rows[0];
          if (c.status === 'converted') {
            throw new DomainException(
              DOMAIN_ERROR_CODES.CART_ALREADY_CONVERTED,
              {
                message: 'Cart has already been converted to an order.',
              },
            );
          }
          if (c.status === 'merged') {
            throw new DomainException(DOMAIN_ERROR_CODES.QUOTE_CHANGED, {
              message: 'Cart has been merged into another cart.',
            });
          }
        }
      }
    } else {
      for (const c of this.memoryCarts.values()) {
        const isOwner =
          (ctx.type === 'customer' &&
            ctx.customerId &&
            c.customer_id === ctx.customerId) ||
          (ctx.type === 'guest' &&
            ctx.guestTokenHash &&
            c.guest_token_hash === ctx.guestTokenHash);
        if (isOwner) {
          if (c.status === 'converted') {
            throw new DomainException(
              DOMAIN_ERROR_CODES.CART_ALREADY_CONVERTED,
              {
                message: 'Cart has already been converted to an order.',
              },
            );
          }
          if (c.status === 'merged') {
            throw new DomainException(DOMAIN_ERROR_CODES.QUOTE_CHANGED, {
              message: 'Cart has been merged into another cart.',
            });
          }
        }
      }
    }

    throw new DomainException(DOMAIN_ERROR_CODES.NOT_FOUND, {
      message:
        'Active cart not found. Please add items to cart before requesting a quote.',
    });
  }

  private resolveOrCreateActiveCartMemory(
    ctx: CallerCartContext,
    isCreate: boolean,
  ): CartRecord | null {
    const now = new Date();

    if (ctx.type === 'customer' && ctx.customerId) {
      for (const cart of this.memoryCarts.values()) {
        if (cart.customer_id === ctx.customerId && cart.status === 'active') {
          if (new Date(cart.expires_at) < now) {
            cart.status = 'abandoned';
            cart.updated_at = now.toISOString();
            if (!isCreate) return null;
          } else {
            cart.last_activity_at = now.toISOString();
            cart.expires_at = new Date(
              now.getTime() + CART_CONSTANTS.CART_EXPIRY_SECONDS * 1000,
            ).toISOString();
            cart.updated_at = now.toISOString();
            return { ...cart };
          }
        }
      }

      if (!isCreate) return null;

      const newCart: CartRecord = {
        id: randomUUID(),
        customer_id: ctx.customerId,
        guest_token_hash: null,
        status: 'active',
        last_activity_at: now.toISOString(),
        expires_at: new Date(
          now.getTime() + CART_CONSTANTS.CART_EXPIRY_SECONDS * 1000,
        ).toISOString(),
        revision: 1,
        updated_at: now.toISOString(),
        created_at: now.toISOString(),
      };
      this.memoryCarts.set(newCart.id, newCart);
      return { ...newCart };
    }

    // Guest context
    if (ctx.guestTokenHash) {
      for (const cart of this.memoryCarts.values()) {
        if (
          cart.guest_token_hash === ctx.guestTokenHash &&
          cart.status === 'active'
        ) {
          if (new Date(cart.expires_at) < now) {
            cart.status = 'abandoned';
            cart.updated_at = now.toISOString();
            if (!isCreate) return null;
          } else {
            cart.last_activity_at = now.toISOString();
            cart.expires_at = new Date(
              now.getTime() + CART_CONSTANTS.CART_EXPIRY_SECONDS * 1000,
            ).toISOString();
            cart.updated_at = now.toISOString();
            return { ...cart };
          }
        }
      }
    }

    if (!isCreate) return null;

    const { rawToken, tokenHash } = this.generateGuestToken();
    ctx.rawGuestToken = rawToken;
    ctx.guestTokenHash = tokenHash;
    ctx.isNewGuestToken = true;

    const newCart: CartRecord = {
      id: randomUUID(),
      customer_id: null,
      guest_token_hash: tokenHash,
      status: 'active',
      last_activity_at: now.toISOString(),
      expires_at: new Date(
        now.getTime() + CART_CONSTANTS.CART_EXPIRY_SECONDS * 1000,
      ).toISOString(),
      revision: 1,
      updated_at: now.toISOString(),
      created_at: now.toISOString(),
    };
    this.memoryCarts.set(newCart.id, newCart);
    return { ...newCart };
  }

  /**
   * Projects a complete CartView with server-owned line calculations, automatic discounts,
   * non-blocking stock warnings, and ETag metadata.
   */
  public async getCartView(
    cartId: string,
    customerId?: string,
    extraWarnings?: {
      cartWarnings?: string[];
      itemWarnings?: Record<string, string[]>;
    },
  ): Promise<CartView> {
    const isDb = this.db.isConfigured();

    if (isDb) {
      return this.getCartViewDb(cartId, customerId, extraWarnings);
    }
    return this.getCartViewMemory(cartId, customerId, extraWarnings);
  }

  private async getCartViewDb(
    cartId: string,
    customerId?: string,
    extraWarnings?: {
      cartWarnings?: string[];
      itemWarnings?: Record<string, string[]>;
    },
  ): Promise<CartView> {
    const cartRes = await this.db.query<CartRecord>(
      `SELECT id, customer_id, guest_token_hash, status, last_activity_at, expires_at, revision, updated_at, created_at
       FROM carts
       WHERE id = $1;`,
      [cartId],
    );

    if (cartRes.rows.length === 0) {
      throw new DomainException(DOMAIN_ERROR_CODES.NOT_FOUND, {
        message: 'Cart not found',
      });
    }
    const cart = cartRes.rows[0];

    // Single-query bulk item join
    const itemsRes = await this.db.query<{
      item_id: string;
      cart_id: string;
      variant_id: string;
      quantity: number;
      item_updated_at: string;
      product_id: string;
      primary_category_id: string;
      sku: string;
      option_signature: string;
      price_minor: string | number;
      compare_at_minor: string | number | null;
      variant_status: string;
      product_status: string;
      title: string;
      primary_image_url: string | null;
      sellable_on_hand: number | string;
      reserved_quantity: number | string;
    }>(
      `SELECT 
         ci.id AS item_id,
         ci.cart_id,
         ci.variant_id,
         ci.quantity,
         ci.updated_at AS item_updated_at,
         v.product_id,
         p.primary_category_id,
         v.sku,
         v.option_signature,
         v.price_minor,
         v.compare_at_minor,
         v.status AS variant_status,
         p.status AS product_status,
         COALESCE(pt.title, pt.slug, 'Product') AS title,
         pm.primary_image_url AS primary_image_url,
         COALESCE(ib.sellable_on_hand, 0) AS sellable_on_hand,
         COALESCE(ib.reserved_quantity, 0) AS reserved_quantity
       FROM cart_items ci
       JOIN variants v ON v.id = ci.variant_id
       JOIN products p ON p.id = v.product_id
       LEFT JOIN product_translations pt ON pt.product_id = p.id AND pt.locale = 'en'
       LEFT JOIN (
         SELECT pm.product_id, ma.image_url AS primary_image_url
         FROM product_media pm
         JOIN media_assets ma ON ma.id = pm.asset_id AND ma.status = 'published'
         WHERE pm.is_primary = TRUE AND pm.variant_id IS NULL
       ) pm ON pm.product_id = p.id
       LEFT JOIN inventory_balances ib ON ib.variant_id = v.id
       WHERE ci.cart_id = $1
       ORDER BY ci.created_at ASC;`,
      [cartId],
    );

    let subtotalBigInt = 0n;
    const items: CartItemView[] = [];
    const cartWarningsSet = new Set<string>();
    if (extraWarnings?.cartWarnings) {
      for (const w of extraWarnings.cartWarnings) {
        cartWarningsSet.add(w);
      }
    }
    const pricingLines: PricingLineItem[] = [];

    for (const row of itemsRes.rows) {
      const options = parseOptionSignature(row.option_signature);
      const unitPriceMinor = String(row.price_minor);
      const lineSubtotalBigInt = BigInt(unitPriceMinor) * BigInt(row.quantity);
      const lineSubtotalMinor = lineSubtotalBigInt.toString();
      subtotalBigInt += lineSubtotalBigInt;

      // Stock & availability evaluation
      const sellable = Number(row.sellable_on_hand ?? 0);
      const reserved = Number(row.reserved_quantity ?? 0);
      const availableStock = Math.max(0, sellable - reserved);
      const variantActive = row.variant_status === 'active';
      const productPublished = row.product_status === 'published';

      const lineWarnings: string[] = [];
      let available = true;

      if (!variantActive || !productPublished) {
        lineWarnings.push('VARIANT_UNAVAILABLE');
        cartWarningsSet.add('SOME_ITEMS_UNAVAILABLE');
        available = false;
      } else if (availableStock <= 0) {
        lineWarnings.push('OUT_OF_STOCK');
        cartWarningsSet.add('SOME_ITEMS_OUT_OF_STOCK');
        available = false;
      } else if (availableStock < row.quantity) {
        lineWarnings.push('INSUFFICIENT_STOCK');
        cartWarningsSet.add('SOME_ITEMS_INSUFFICIENT_STOCK');
        available = true;
      }

      if (extraWarnings?.itemWarnings?.[row.variant_id]) {
        for (const w of extraWarnings.itemWarnings[row.variant_id]) {
          lineWarnings.push(w);
        }
      }

      items.push({
        variantId: row.variant_id,
        productId: row.product_id,
        categoryId: row.primary_category_id ?? 'root',
        title: row.title ?? 'Product',
        sku: row.sku,
        image: row.primary_image_url ?? null,
        options,
        quantity: row.quantity,
        unitPriceMinor,
        lineSubtotalMinor,
        available,
        warnings: Array.from(new Set(lineWarnings)),
      });

      if (available) {
        pricingLines.push({
          id: row.item_id,
          lineNumber: items.length,
          variantId: row.variant_id,
          productId: row.product_id,
          categoryId: row.primary_category_id ?? 'root',
          unitPriceMinor,
          quantity: row.quantity,
        });
      }
    }

    // Automatic discount projection
    let estimatedDiscountMinor = '0';
    if (this.pricingService && pricingLines.length > 0) {
      try {
        const autoResult =
          await this.pricingService.calculateAutomaticDiscounts(pricingLines, {
            customerId: customerId ?? cart.customer_id ?? null,
          });
        let discBigInt = 0n;
        for (const promo of autoResult.appliedPromotions) {
          discBigInt += BigInt(promo.discountMinor);
        }
        if (discBigInt > subtotalBigInt) {
          discBigInt = subtotalBigInt;
        }
        estimatedDiscountMinor = discBigInt.toString();
      } catch (err) {
        this.logger.warn(
          `Could not compute automatic discount estimate: ${(err as Error).message}`,
        );
      }
    }

    return {
      id: cart.id,
      revision: Number(cart.revision),
      status: cart.status,
      items,
      subtotalMinor: subtotalBigInt.toString(),
      estimatedDiscountMinor,
      currency: CART_CONSTANTS.DEFAULT_CURRENCY,
      warnings: Array.from(cartWarningsSet),
      updatedAt: new Date(cart.updated_at).toISOString(),
    };
  }

  private async getCartViewMemory(
    cartId: string,
    customerId?: string,
    extraWarnings?: {
      cartWarnings?: string[];
      itemWarnings?: Record<string, string[]>;
    },
  ): Promise<CartView> {
    const cart = this.memoryCarts.get(cartId);
    if (!cart) {
      throw new DomainException(DOMAIN_ERROR_CODES.NOT_FOUND, {
        message: 'Cart not found',
      });
    }

    let subtotalBigInt = 0n;
    const items: CartItemView[] = [];
    const cartWarningsSet = new Set<string>();
    if (extraWarnings?.cartWarnings) {
      for (const w of extraWarnings.cartWarnings) {
        cartWarningsSet.add(w);
      }
    }
    const pricingLines: PricingLineItem[] = [];

    // Filter memory cart items for this cart
    for (const [key, item] of this.memoryCartItems.entries()) {
      if (item.cart_id !== cartId) continue;

      const variant = this.memoryVariants.get(item.variant_id);
      const product = variant
        ? this.memoryProducts.get(variant.productId)
        : undefined;
      const balance = this.memoryBalances.get(item.variant_id);

      const options = parseOptionSignature(variant?.optionSignature);
      const unitPriceMinor = String(variant?.priceMinor ?? '0');
      const lineSubtotalBigInt = BigInt(unitPriceMinor) * BigInt(item.quantity);
      const lineSubtotalMinor = lineSubtotalBigInt.toString();
      subtotalBigInt += lineSubtotalBigInt;

      const sellable = balance?.sellableOnHand ?? 0;
      const reserved = balance?.reservedQuantity ?? 0;
      const availableStock = Math.max(0, sellable - reserved);
      const variantActive = variant?.status === 'active';
      const productPublished = (product?.status ?? 'published') === 'published';

      const lineWarnings: string[] = [];
      let available = true;

      if (!variantActive || !productPublished) {
        lineWarnings.push('VARIANT_UNAVAILABLE');
        cartWarningsSet.add('SOME_ITEMS_UNAVAILABLE');
        available = false;
      } else if (availableStock <= 0) {
        lineWarnings.push('OUT_OF_STOCK');
        cartWarningsSet.add('SOME_ITEMS_OUT_OF_STOCK');
        available = false;
      } else if (availableStock < item.quantity) {
        lineWarnings.push('INSUFFICIENT_STOCK');
        cartWarningsSet.add('SOME_ITEMS_INSUFFICIENT_STOCK');
        available = true;
      }

      if (extraWarnings?.itemWarnings?.[item.variant_id]) {
        for (const w of extraWarnings.itemWarnings[item.variant_id]) {
          lineWarnings.push(w);
        }
      }

      items.push({
        variantId: item.variant_id,
        productId: variant?.productId ?? 'unknown-product',
        categoryId: product?.categoryId ?? variant?.categoryId ?? 'root',
        title: product?.title ?? variant?.title ?? 'Product',
        sku: variant?.sku ?? 'UNKNOWN-SKU',
        image: variant?.imageUrl ?? null,
        options,
        quantity: item.quantity,
        unitPriceMinor,
        lineSubtotalMinor,
        available,
        warnings: Array.from(new Set(lineWarnings)),
      });

      if (available) {
        pricingLines.push({
          id: item.id,
          lineNumber: items.length,
          variantId: item.variant_id,
          productId: variant?.productId ?? 'unknown-product',
          categoryId: product?.categoryId ?? variant?.categoryId ?? 'root',
          unitPriceMinor,
          quantity: item.quantity,
        });
      }
    }

    let estimatedDiscountMinor = '0';
    if (this.pricingService && pricingLines.length > 0) {
      try {
        const autoResult =
          await this.pricingService.calculateAutomaticDiscounts(pricingLines, {
            customerId: customerId ?? cart.customer_id ?? null,
          });
        let discBigInt = 0n;
        for (const promo of autoResult.appliedPromotions) {
          discBigInt += BigInt(promo.discountMinor);
        }
        if (discBigInt > subtotalBigInt) {
          discBigInt = subtotalBigInt;
        }
        estimatedDiscountMinor = discBigInt.toString();
      } catch (err) {
        this.logger.warn(
          `Could not compute automatic discount estimate: ${(err as Error).message}`,
        );
      }
    }

    return {
      id: cart.id,
      revision: Number(cart.revision),
      status: cart.status,
      items,
      subtotalMinor: subtotalBigInt.toString(),
      estimatedDiscountMinor,
      currency: CART_CONSTANTS.DEFAULT_CURRENCY,
      warnings: Array.from(cartWarningsSet),
      updatedAt: new Date(cart.updated_at).toISOString(),
    };
  }

  /**
   * Updates or sets absolute desired quantity for a variant in caller's active cart.
   * Concurrency-safe with mandatory strong ETag validation via If-Match header.
   */
  public async updateCartItemQuantity(
    ctx: CallerCartContext,
    variantId: string,
    desiredQuantity: number,
    ifMatchHeader?: string,
  ): Promise<CartView> {
    const isDb = this.db.isConfigured();

    const cart = await this.resolveOrCreateActiveCart(ctx, false);
    if (!cart) {
      throw new DomainException(DOMAIN_ERROR_CODES.NOT_FOUND, {
        message:
          'Active cart not found. Please create or resolve a cart first.',
      });
    }

    // 1. Verify ETag concurrency
    const currentETag = this.computeCartETag(cart);
    this.etagService.validateIfMatch(ifMatchHeader, currentETag);

    if (isDb) {
      return this.updateCartItemQuantityDb(
        cart,
        variantId,
        desiredQuantity,
        ctx.customerId,
      );
    }
    return this.updateCartItemQuantityMemory(
      cart,
      variantId,
      desiredQuantity,
      ctx.customerId,
    );
  }

  private async updateCartItemQuantityDb(
    cart: CartRecord,
    variantId: string,
    desiredQuantity: number,
    customerId?: string,
  ): Promise<CartView> {
    // 2. Validate variant existence and status
    const varRes = await this.db.query<{
      id: string;
      product_id: string;
      status: string;
      option_signature: string;
    }>(
      `SELECT id, product_id, status, option_signature FROM variants WHERE id = $1;`,
      [variantId],
    );
    if (varRes.rows.length === 0) {
      throw new DomainException(DOMAIN_ERROR_CODES.NOT_FOUND, {
        message: `Variant with ID "${variantId}" not found.`,
        details: [
          {
            field: 'variantId',
            code: 'VARIANT_NOT_FOUND',
            message: 'Variant not found',
          },
        ],
      });
    }
    const variantRow = varRes.rows[0];
    if (variantRow.status === 'archived') {
      throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
        message: `Variant "${variantId}" is archived and cannot be added to cart.`,
        details: [
          {
            field: 'variantId',
            code: 'VARIANT_ARCHIVED',
            message: 'Variant is archived',
          },
        ],
      });
    }

    // 2b. Mandatory Size Selection enforcement:
    // If the parent product defines a 'size' option, the variant must have a valid size assignment.
    const sizeOptRes = await this.db.query<{ id: string }>(
      `SELECT id FROM product_options WHERE product_id = $1 AND LOWER(code) = 'size' LIMIT 1;`,
      [variantRow.product_id],
    );
    if (sizeOptRes.rows.length > 0) {
      const vovRes = await this.db.query<{ id: string }>(
        `SELECT id FROM variant_option_values WHERE variant_id = $1 AND option_id = $2 LIMIT 1;`,
        [variantId, sizeOptRes.rows[0].id],
      );
      if (vovRes.rows.length === 0) {
        throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
          message: 'This product requires a size selection.',
          details: [
            {
              field: 'variantId',
              code: 'SIZE_SELECTION_REQUIRED',
              message: 'A valid size variant must be selected.',
            },
          ],
        });
      }
    }

    // 3. Enforce 50 distinct lines cap
    const existingLine = await this.db.query<{ id: string }>(
      `SELECT id FROM cart_items WHERE cart_id = $1 AND variant_id = $2;`,
      [cart.id, variantId],
    );

    if (existingLine.rows.length === 0) {
      const lineCountRes = await this.db.query<{ count: string }>(
        `SELECT COUNT(*) AS count FROM cart_items WHERE cart_id = $1;`,
        [cart.id],
      );
      const currentLines = parseInt(lineCountRes.rows[0]?.count ?? '0', 10);
      if (currentLines >= CART_CONSTANTS.MAX_CART_LINES) {
        throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
          message: `Cart cannot exceed ${CART_CONSTANTS.MAX_CART_LINES} distinct items.`,
          details: [
            {
              field: 'cart',
              code: 'CART_LINE_LIMIT_EXCEEDED',
              message: `Maximum of ${CART_CONSTANTS.MAX_CART_LINES} items allowed per cart.`,
            },
          ],
        });
      }
    }

    // 4. Upsert desired quantity
    await this.db.query(
      `INSERT INTO cart_items (id, cart_id, variant_id, quantity, updated_at, created_at)
       VALUES (gen_random_uuid(), $1, $2, $3, NOW(), NOW())
       ON CONFLICT (cart_id, variant_id)
       DO UPDATE SET quantity = EXCLUDED.quantity, updated_at = NOW();`,
      [cart.id, variantId, desiredQuantity],
    );

    // 5. Increment cart revision & touch rolling expiry
    await this.db.query(
      `UPDATE carts
       SET revision = revision + 1,
           last_activity_at = NOW(),
           expires_at = NOW() + INTERVAL '30 days',
           updated_at = NOW()
       WHERE id = $1;`,
      [cart.id],
    );

    return this.getCartViewDb(cart.id, customerId);
  }

  private async updateCartItemQuantityMemory(
    cart: CartRecord,
    variantId: string,
    desiredQuantity: number,
    customerId?: string,
  ): Promise<CartView> {
    const variant = this.memoryVariants.get(variantId);
    if (!variant) {
      throw new DomainException(DOMAIN_ERROR_CODES.NOT_FOUND, {
        message: `Variant with ID "${variantId}" not found.`,
        details: [
          {
            field: 'variantId',
            code: 'VARIANT_NOT_FOUND',
            message: 'Variant not found',
          },
        ],
      });
    }
    if (variant.status === 'archived') {
      throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
        message: `Variant "${variantId}" is archived and cannot be added to cart.`,
        details: [
          {
            field: 'variantId',
            code: 'VARIANT_ARCHIVED',
            message: 'Variant is archived',
          },
        ],
      });
    }

    const itemKey = `${cart.id}:${variantId}`;
    const existing = this.memoryCartItems.get(itemKey);

    if (!existing) {
      let count = 0;
      for (const it of this.memoryCartItems.values()) {
        if (it.cart_id === cart.id) count++;
      }
      if (count >= CART_CONSTANTS.MAX_CART_LINES) {
        throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
          message: `Cart cannot exceed ${CART_CONSTANTS.MAX_CART_LINES} distinct items.`,
          details: [
            {
              field: 'cart',
              code: 'CART_LINE_LIMIT_EXCEEDED',
              message: `Maximum of ${CART_CONSTANTS.MAX_CART_LINES} items allowed per cart.`,
            },
          ],
        });
      }
    }

    const now = new Date();
    this.memoryCartItems.set(itemKey, {
      id: existing?.id ?? randomUUID(),
      cart_id: cart.id,
      variant_id: variantId,
      quantity: desiredQuantity,
      updated_at: now.toISOString(),
      created_at: existing?.created_at ?? now.toISOString(),
    });

    const stored = this.memoryCarts.get(cart.id) ?? cart;
    stored.revision += 1;
    stored.last_activity_at = now.toISOString();
    stored.expires_at = new Date(
      now.getTime() + CART_CONSTANTS.CART_EXPIRY_SECONDS * 1000,
    ).toISOString();
    stored.updated_at = now.toISOString();

    return this.getCartViewMemory(cart.id, customerId);
  }

  /**
   * Removes variant line from caller's active cart.
   * Concurrency-safe with mandatory strong ETag validation via If-Match header.
   */
  public async removeCartItem(
    ctx: CallerCartContext,
    variantId: string,
    ifMatchHeader?: string,
  ): Promise<CartView> {
    const isDb = this.db.isConfigured();

    const cart = await this.resolveOrCreateActiveCart(ctx, false);
    if (!cart) {
      throw new DomainException(DOMAIN_ERROR_CODES.NOT_FOUND, {
        message: 'Active cart not found.',
      });
    }

    // 1. Verify ETag concurrency
    const currentETag = this.computeCartETag(cart);
    this.etagService.validateIfMatch(ifMatchHeader, currentETag);

    if (isDb) {
      const deleted = await this.db.query(
        `DELETE FROM cart_items WHERE cart_id = $1 AND variant_id = $2 RETURNING id;`,
        [cart.id, variantId],
      );
      if (deleted.rows.length > 0) {
        await this.db.query(
          `UPDATE carts
           SET revision = revision + 1,
               last_activity_at = NOW(),
               expires_at = NOW() + INTERVAL '30 days',
               updated_at = NOW()
           WHERE id = $1;`,
          [cart.id],
        );
      }
      return this.getCartViewDb(cart.id, ctx.customerId);
    }

    const itemKey = `${cart.id}:${variantId}`;
    if (this.memoryCartItems.has(itemKey)) {
      this.memoryCartItems.delete(itemKey);
      const now = new Date();
      const stored = this.memoryCarts.get(cart.id) ?? cart;
      stored.revision += 1;
      stored.last_activity_at = now.toISOString();
      stored.expires_at = new Date(
        now.getTime() + CART_CONSTANTS.CART_EXPIRY_SECONDS * 1000,
      ).toISOString();
      stored.updated_at = now.toISOString();
    }

    return this.getCartViewMemory(cart.id, ctx.customerId);
  }

  /**
   * Merges a guest cart into an authenticated customer's active cart.
   * - Enforces deterministic quantity summing within caps (max 100 units/line, max 50 lines).
   * - Filters inactive/archived variants with VARIANT_UNAVAILABLE warning.
   * - Locks target & source carts in consistent UUID order (ADR-004).
   * - Transitions source cart to 'merged' idempotently.
   * - Prevents cross-account customer cart merges (403) and merging converted carts (409).
   */
  public async mergeGuestCartIntoCustomerCart(
    customerId: string,
    rawGuestToken?: string,
  ): Promise<CartView> {
    const isDb = this.db.isConfigured();
    if (isDb) {
      return this.mergeGuestCartIntoCustomerCartDb(customerId, rawGuestToken);
    }
    return this.mergeGuestCartIntoCustomerCartMemory(customerId, rawGuestToken);
  }

  private async mergeGuestCartIntoCustomerCartDb(
    customerId: string,
    rawGuestToken?: string,
  ): Promise<CartView> {
    const targetCart = await this.resolveOrCreateActiveCart(
      { type: 'customer', customerId },
      true,
    );
    if (!targetCart) {
      throw new DomainException(DOMAIN_ERROR_CODES.INTERNAL_ERROR, {
        message: 'Failed to resolve or create customer cart.',
      });
    }

    if (!rawGuestToken) {
      return this.getCartViewDb(targetCart.id, customerId);
    }

    const guestTokenHash = createHash('sha256')
      .update(rawGuestToken)
      .digest('hex');

    const sourceRes = await this.db.query<CartRecord>(
      `SELECT id, customer_id, guest_token_hash, status, last_activity_at, expires_at, revision, updated_at, created_at
       FROM carts
       WHERE guest_token_hash = $1
       ORDER BY created_at DESC
       LIMIT 1;`,
      [guestTokenHash],
    );

    if (sourceRes.rows.length === 0) {
      return this.getCartViewDb(targetCart.id, customerId);
    }

    const sourceCart = sourceRes.rows[0];

    // Security: Source cannot belong to another customer
    if (
      sourceCart.customer_id !== null &&
      sourceCart.customer_id !== customerId
    ) {
      throw new DomainException(DOMAIN_ERROR_CODES.PERMISSION_DENIED, {
        message:
          'Cannot merge a registered customer cart into another customer account.',
      });
    }

    // Lifecycle checks
    if (sourceCart.status === 'converted') {
      throw new DomainException(DOMAIN_ERROR_CODES.CART_ALREADY_CONVERTED, {
        message: 'This cart has already been converted to an order.',
      });
    }

    if (sourceCart.status === 'merged') {
      return this.getCartViewDb(targetCart.id, customerId);
    }

    if (
      sourceCart.status === 'abandoned' ||
      new Date(sourceCart.expires_at) < new Date()
    ) {
      await this.db.query(
        `UPDATE carts SET status = 'abandoned', updated_at = NOW() WHERE id = $1;`,
        [sourceCart.id],
      );
      return this.getCartViewDb(targetCart.id, customerId);
    }

    if (sourceCart.id === targetCart.id) {
      return this.getCartViewDb(targetCart.id, customerId);
    }

    const extraCartWarnings = new Set<string>();
    const extraItemWarnings: Record<string, string[]> = {};

    await this.uow.execute(async (ctx) => {
      // Consistent lock ordering (ADR-004)
      const [firstId, secondId] = [targetCart.id, sourceCart.id].sort();

      await ctx.client.query(
        `SELECT id, status, revision FROM carts WHERE id = $1 FOR UPDATE;`,
        [firstId],
      );
      await ctx.client.query(
        `SELECT id, status, revision FROM carts WHERE id = $2 FOR UPDATE;`,
        [secondId],
      );

      const lockedSource = await ctx.client.query<CartRecord>(
        `SELECT status FROM carts WHERE id = $1;`,
        [sourceCart.id],
      );
      if (lockedSource.rows[0]?.status === 'merged') {
        return;
      }
      if (lockedSource.rows[0]?.status === 'converted') {
        throw new DomainException(DOMAIN_ERROR_CODES.CART_ALREADY_CONVERTED, {
          message: 'This cart has already been converted to an order.',
        });
      }

      // Existing target items
      const targetItemsRes = await ctx.client.query<{
        variant_id: string;
        quantity: number;
      }>(`SELECT variant_id, quantity FROM cart_items WHERE cart_id = $1;`, [
        targetCart.id,
      ]);
      const targetMap = new Map<string, number>();
      for (const row of targetItemsRes.rows) {
        targetMap.set(row.variant_id, row.quantity);
      }

      // Source items joined with variants and products
      const sourceItemsRes = await ctx.client.query<{
        variant_id: string;
        quantity: number;
        sku: string;
        variant_status: string;
        product_status: string;
      }>(
        `SELECT 
           ci.variant_id,
           ci.quantity,
           v.sku,
           v.status AS variant_status,
           p.status AS product_status
         FROM cart_items ci
         JOIN variants v ON v.id = ci.variant_id
         JOIN products p ON p.id = v.product_id
         WHERE ci.cart_id = $1;`,
        [sourceCart.id],
      );

      const itemsToUpsert = new Map<string, number>();

      for (const sRow of sourceItemsRes.rows) {
        const isVariantActive = sRow.variant_status === 'active';
        const isProductPublished = sRow.product_status === 'published';

        if (!isVariantActive || !isProductPublished) {
          extraCartWarnings.add(CART_CONSTANTS.WARNINGS.VARIANT_UNAVAILABLE);
          continue;
        }

        if (targetMap.has(sRow.variant_id)) {
          const currentQty = targetMap.get(sRow.variant_id)!;
          const sumQty = currentQty + sRow.quantity;
          let finalQty = sumQty;
          if (sumQty > CART_CONSTANTS.MAX_ITEM_QUANTITY) {
            finalQty = CART_CONSTANTS.MAX_ITEM_QUANTITY;
            extraCartWarnings.add(CART_CONSTANTS.WARNINGS.QUANTITY_CAPPED_MAX);
            extraItemWarnings[sRow.variant_id] = [
              CART_CONSTANTS.WARNINGS.QUANTITY_CAPPED_MAX,
            ];
          }
          targetMap.set(sRow.variant_id, finalQty);
          itemsToUpsert.set(sRow.variant_id, finalQty);
        } else {
          if (targetMap.size >= CART_CONSTANTS.MAX_CART_LINES) {
            extraCartWarnings.add(
              CART_CONSTANTS.WARNINGS.CART_LINE_LIMIT_EXCEEDED,
            );
            continue;
          }
          let finalQty = sRow.quantity;
          if (sRow.quantity > CART_CONSTANTS.MAX_ITEM_QUANTITY) {
            finalQty = CART_CONSTANTS.MAX_ITEM_QUANTITY;
            extraCartWarnings.add(CART_CONSTANTS.WARNINGS.QUANTITY_CAPPED_MAX);
            extraItemWarnings[sRow.variant_id] = [
              CART_CONSTANTS.WARNINGS.QUANTITY_CAPPED_MAX,
            ];
          }
          targetMap.set(sRow.variant_id, finalQty);
          itemsToUpsert.set(sRow.variant_id, finalQty);
        }
      }

      for (const [vId, qty] of itemsToUpsert.entries()) {
        await ctx.client.query(
          `INSERT INTO cart_items (id, cart_id, variant_id, quantity, updated_at, created_at)
           VALUES (gen_random_uuid(), $1, $2, $3, NOW(), NOW())
           ON CONFLICT (cart_id, variant_id)
           DO UPDATE SET quantity = EXCLUDED.quantity, updated_at = NOW();`,
          [targetCart.id, vId, qty],
        );
      }

      await ctx.client.query(
        `UPDATE carts SET status = 'merged', updated_at = NOW() WHERE id = $1;`,
        [sourceCart.id],
      );

      await ctx.client.query(
        `UPDATE carts
         SET revision = revision + 1,
             last_activity_at = NOW(),
             expires_at = NOW() + INTERVAL '30 days',
             updated_at = NOW()
         WHERE id = $1;`,
        [targetCart.id],
      );
    });

    return this.getCartViewDb(targetCart.id, customerId, {
      cartWarnings: Array.from(extraCartWarnings),
      itemWarnings: extraItemWarnings,
    });
  }

  private async mergeGuestCartIntoCustomerCartMemory(
    customerId: string,
    rawGuestToken?: string,
  ): Promise<CartView> {
    const targetCart = await this.resolveOrCreateActiveCart(
      { type: 'customer', customerId },
      true,
    );
    if (!targetCart) {
      throw new DomainException(DOMAIN_ERROR_CODES.INTERNAL_ERROR, {
        message: 'Failed to resolve or create customer cart.',
      });
    }

    if (!rawGuestToken) {
      return this.getCartViewMemory(targetCart.id, customerId);
    }

    const guestTokenHash = createHash('sha256')
      .update(rawGuestToken)
      .digest('hex');

    let sourceCart: CartRecord | undefined;
    for (const c of this.memoryCarts.values()) {
      if (c.guest_token_hash === guestTokenHash) {
        sourceCart = c;
        break;
      }
    }

    if (!sourceCart) {
      return this.getCartViewMemory(targetCart.id, customerId);
    }

    if (
      sourceCart.customer_id !== null &&
      sourceCart.customer_id !== customerId
    ) {
      throw new DomainException(DOMAIN_ERROR_CODES.PERMISSION_DENIED, {
        message:
          'Cannot merge a registered customer cart into another customer account.',
      });
    }

    if (sourceCart.status === 'converted') {
      throw new DomainException(DOMAIN_ERROR_CODES.CART_ALREADY_CONVERTED, {
        message: 'This cart has already been converted to an order.',
      });
    }

    if (sourceCart.status === 'merged') {
      return this.getCartViewMemory(targetCart.id, customerId);
    }

    if (
      sourceCart.status === 'abandoned' ||
      new Date(sourceCart.expires_at) < new Date()
    ) {
      sourceCart.status = 'abandoned';
      return this.getCartViewMemory(targetCart.id, customerId);
    }

    if (sourceCart.id === targetCart.id) {
      return this.getCartViewMemory(targetCart.id, customerId);
    }

    const targetItemsMap = new Map<string, CartItemRecord>();
    for (const item of this.memoryCartItems.values()) {
      if (item.cart_id === targetCart.id) {
        targetItemsMap.set(item.variant_id, item);
      }
    }

    const sourceItems: CartItemRecord[] = [];
    for (const item of this.memoryCartItems.values()) {
      if (item.cart_id === sourceCart.id) {
        sourceItems.push(item);
      }
    }

    const extraCartWarnings = new Set<string>();
    const extraItemWarnings: Record<string, string[]> = {};
    const now = new Date().toISOString();

    for (const sItem of sourceItems) {
      const variant = this.memoryVariants.get(sItem.variant_id);
      const product = variant
        ? this.memoryProducts.get(variant.productId)
        : undefined;
      const isVariantActive = variant && variant.status === 'active';
      const isProductPublished =
        !product || (product.status ?? 'published') === 'published';

      if (!isVariantActive || !isProductPublished) {
        extraCartWarnings.add(CART_CONSTANTS.WARNINGS.VARIANT_UNAVAILABLE);
        continue;
      }

      if (targetItemsMap.has(sItem.variant_id)) {
        const existingItem = targetItemsMap.get(sItem.variant_id)!;
        const summedQty = existingItem.quantity + sItem.quantity;
        let finalQty = summedQty;
        if (summedQty > CART_CONSTANTS.MAX_ITEM_QUANTITY) {
          finalQty = CART_CONSTANTS.MAX_ITEM_QUANTITY;
          extraCartWarnings.add(CART_CONSTANTS.WARNINGS.QUANTITY_CAPPED_MAX);
          extraItemWarnings[sItem.variant_id] = [
            CART_CONSTANTS.WARNINGS.QUANTITY_CAPPED_MAX,
          ];
        }
        existingItem.quantity = finalQty;
        existingItem.updated_at = now;
      } else {
        if (targetItemsMap.size >= CART_CONSTANTS.MAX_CART_LINES) {
          extraCartWarnings.add(
            CART_CONSTANTS.WARNINGS.CART_LINE_LIMIT_EXCEEDED,
          );
          continue;
        }

        let finalQty = sItem.quantity;
        if (sItem.quantity > CART_CONSTANTS.MAX_ITEM_QUANTITY) {
          finalQty = CART_CONSTANTS.MAX_ITEM_QUANTITY;
          extraCartWarnings.add(CART_CONSTANTS.WARNINGS.QUANTITY_CAPPED_MAX);
          extraItemWarnings[sItem.variant_id] = [
            CART_CONSTANTS.WARNINGS.QUANTITY_CAPPED_MAX,
          ];
        }

        const newItem: CartItemRecord = {
          id: randomUUID(),
          cart_id: targetCart.id,
          variant_id: sItem.variant_id,
          quantity: finalQty,
          updated_at: now,
          created_at: now,
        };
        this.memoryCartItems.set(
          `${targetCart.id}:${sItem.variant_id}`,
          newItem,
        );
        targetItemsMap.set(sItem.variant_id, newItem);
      }
    }

    sourceCart.status = 'merged';
    sourceCart.updated_at = now;

    const storedTarget = this.memoryCarts.get(targetCart.id)!;
    storedTarget.revision += 1;
    storedTarget.last_activity_at = now;
    storedTarget.expires_at = new Date(
      Date.now() + CART_CONSTANTS.CART_EXPIRY_SECONDS * 1000,
    ).toISOString();
    storedTarget.updated_at = now;

    return this.getCartViewMemory(targetCart.id, customerId, {
      cartWarnings: Array.from(extraCartWarnings),
      itemWarnings: extraItemWarnings,
    });
  }

  /**
   * Asserts that a cart is active, not merged/converted/abandoned, and matches expected revision.
   * Internal guard used by quote creation and placement engines to reject stale or consumed carts.
   */
  public async assertCartEligibleForCheckout(
    cartId: string,
    expectedRevision: number,
  ): Promise<CartRecord> {
    const isDb = this.db.isConfigured();
    if (isDb) {
      const res = await this.db.query<CartRecord>(
        `SELECT id, customer_id, guest_token_hash, status, last_activity_at, expires_at, revision, updated_at, created_at
         FROM carts
         WHERE id = $1;`,
        [cartId],
      );
      if (res.rows.length === 0) {
        throw new DomainException(DOMAIN_ERROR_CODES.NOT_FOUND, {
          message: 'Cart not found.',
        });
      }
      const cart = res.rows[0];
      this.verifyCartEligibility(cart, expectedRevision);
      return cart;
    }

    const cart = this.memoryCarts.get(cartId);
    if (!cart) {
      throw new DomainException(DOMAIN_ERROR_CODES.NOT_FOUND, {
        message: 'Cart not found.',
      });
    }
    this.verifyCartEligibility(cart, expectedRevision);
    return { ...cart };
  }

  private verifyCartEligibility(
    cart: CartRecord,
    expectedRevision: number,
  ): void {
    if (cart.status === 'converted') {
      throw new DomainException(DOMAIN_ERROR_CODES.CART_ALREADY_CONVERTED, {
        message: 'This cart has already been converted to an order.',
      });
    }
    if (cart.status === 'merged') {
      throw new DomainException(DOMAIN_ERROR_CODES.QUOTE_CHANGED, {
        message:
          'This cart was merged into another cart and can no longer be checked out.',
      });
    }
    if (cart.status === 'abandoned' || new Date(cart.expires_at) < new Date()) {
      throw new DomainException(DOMAIN_ERROR_CODES.QUOTE_EXPIRED, {
        message: 'This cart has expired.',
      });
    }
    if (cart.status !== 'active') {
      throw new DomainException(DOMAIN_ERROR_CODES.INVALID_TRANSITION, {
        message: `Cart is not active (current status: ${cart.status}).`,
      });
    }
    if (Number(cart.revision) !== Number(expectedRevision)) {
      throw new DomainException(DOMAIN_ERROR_CODES.QUOTE_CHANGED, {
        message: `Cart revision mismatch. Expected revision ${expectedRevision}, but found ${cart.revision}.`,
      });
    }
  }

  /**
   * Atomically converts an active cart upon order placement, incrementing revision.
   */
  public async markCartConverted(
    cartId: string,
    expectedRevision: number,
  ): Promise<CartRecord> {
    const isDb = this.db.isConfigured();
    if (isDb) {
      await this.assertCartEligibleForCheckout(cartId, expectedRevision);
      const res = await this.db.query<CartRecord>(
        `UPDATE carts
         SET status = 'converted',
             revision = revision + 1,
             updated_at = NOW()
         WHERE id = $1 AND status = 'active' AND revision = $2
         RETURNING id, customer_id, guest_token_hash, status, last_activity_at, expires_at, revision, updated_at, created_at;`,
        [cartId, expectedRevision],
      );
      if (res.rows.length === 0) {
        throw new DomainException(DOMAIN_ERROR_CODES.CART_ALREADY_CONVERTED, {
          message:
            'Cart could not be converted: either already converted or revision changed.',
        });
      }
      return res.rows[0];
    }

    await this.assertCartEligibleForCheckout(cartId, expectedRevision);
    const cart = this.memoryCarts.get(cartId);
    if (!cart) {
      throw new DomainException(DOMAIN_ERROR_CODES.NOT_FOUND, {
        message: 'Cart not found.',
      });
    }
    cart.status = 'converted';
    cart.revision += 1;
    cart.updated_at = new Date().toISOString();
    return { ...cart };
  }

  /**
   * Computes a strong revision ETag for a CartRecord.
   */
  public computeCartETag(cart: CartRecord): string {
    return this.etagService.computeRevisionETag('cart', cart.id, cart.revision);
  }

  /**
   * Computes a strong revision ETag for a CartView.
   */
  public computeCartETagView(view: CartView): string {
    return this.etagService.computeRevisionETag('cart', view.id, view.revision);
  }
}
