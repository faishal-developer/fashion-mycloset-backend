import {
  Controller,
  Get,
  Post,
  Put,
  Delete,
  Param,
  Body,
  Req,
  Res,
  Headers,
  HttpCode,
  HttpStatus,
} from '@nestjs/common';
import type { FastifyRequest, FastifyReply } from 'fastify';
import { CartService } from './cart.service.js';
import { CartValidatorService } from './cart-validator.service.js';
import { CART_CONSTANTS } from './cart.constants.js';
import {
  serializeCookie,
  appendSetCookieHeader,
} from '../platform/http/cookie.util.js';
import { DomainException } from '../platform/errors/domain-exception.js';
import { DOMAIN_ERROR_CODES } from '../platform/errors/error-catalog.js';
import type { CartView } from './cart.types.js';

@Controller('cart')
export class CartController {
  constructor(
    private readonly cartService: CartService,
    private readonly validator: CartValidatorService,
  ) {}

  /**
   * POST /cart
   * Access: G (Guest or Customer)
   * Resolves existing active cart or provisions a fresh one.
   * Emits scoped HttpOnly guest cookie if a new guest cart is provisioned.
   */
  @Post()
  @HttpCode(HttpStatus.OK)
  async resolveOrCreateCart(
    @Body() rawBody: unknown,
    @Req() req: FastifyRequest,
    @Res({ passthrough: true }) reply: FastifyReply,
  ): Promise<CartView> {
    this.validator.validatePostCartBody(rawBody);

    const ctx = await this.cartService.resolveCallerContext(req);
    const cart = await this.cartService.resolveOrCreateActiveCart(ctx, true);

    if (!cart) {
      throw new DomainException(DOMAIN_ERROR_CODES.INTERNAL_ERROR, {
        message: 'Failed to resolve or create cart',
      });
    }

    if (ctx.isNewGuestToken && ctx.rawGuestToken) {
      const isSecure =
        req.headers['x-forwarded-proto'] === 'https' ||
        process.env.NODE_ENV === 'production';
      const cookieName = isSecure
        ? CART_CONSTANTS.COOKIE_NAMES.secureGuestCart
        : CART_CONSTANTS.COOKIE_NAMES.insecureGuestCart;

      appendSetCookieHeader(
        reply,
        serializeCookie(cookieName, ctx.rawGuestToken, {
          path: '/api/v1',
          maxAge: CART_CONSTANTS.CART_EXPIRY_SECONDS,
          httpOnly: true,
          secure: isSecure,
          sameSite: 'Lax',
        }),
      );
    }

    const view = await this.cartService.getCartView(cart.id, ctx.customerId);
    const etag = this.cartService.computeCartETagView(view);

    reply.header('ETag', etag);
    reply.header('Cache-Control', 'private, no-cache');
    return view;
  }

  /**
   * POST /cart/merge
   * Access: C (Customer only)
   * Merges caller's guest cart into their authenticated customer cart.
   * Emits updated CartView, clears guest cookie, sets ETag.
   */
  @Post('merge')
  @HttpCode(HttpStatus.OK)
  async mergeCart(
    @Body() rawBody: unknown,
    @Req() req: FastifyRequest,
    @Res({ passthrough: true }) reply: FastifyReply,
  ): Promise<CartView> {
    this.validator.validateMergeCartBody(rawBody);

    const ctx = await this.cartService.resolveCallerContext(req);
    if (ctx.type !== 'customer' || !ctx.customerId) {
      throw new DomainException(DOMAIN_ERROR_CODES.AUTH_REQUIRED, {
        message: 'Cart merge is only available for authenticated customers.',
      });
    }

    const view = await this.cartService.mergeGuestCartIntoCustomerCart(
      ctx.customerId,
      ctx.rawGuestToken,
    );

    // Clear guest cart cookies
    const isSecure =
      req.headers['x-forwarded-proto'] === 'https' ||
      process.env.NODE_ENV === 'production';
    const secureCookie = CART_CONSTANTS.COOKIE_NAMES.secureGuestCart;
    const insecureCookie = CART_CONSTANTS.COOKIE_NAMES.insecureGuestCart;

    appendSetCookieHeader(
      reply,
      serializeCookie(secureCookie, '', {
        path: '/api/v1',
        maxAge: 0,
        httpOnly: true,
        secure: true,
        sameSite: 'Lax',
      }),
    );
    if (!isSecure) {
      appendSetCookieHeader(
        reply,
        serializeCookie(insecureCookie, '', {
          path: '/api/v1',
          maxAge: 0,
          httpOnly: true,
          secure: false,
          sameSite: 'Lax',
        }),
      );
    }

    const etag = this.cartService.computeCartETagView(view);
    reply.header('ETag', etag);
    reply.header('Cache-Control', 'private, no-cache');
    return view;
  }

  /**
   * GET /cart
   * Access: G (Guest or Customer)
   * Retrieves caller's active cart. Throws 404 CART_NOT_FOUND if no active cart exists.
   * Supports conditional GET (304 Not Modified).
   */
  @Get()
  async getCart(
    @Req() req: FastifyRequest,
    @Res({ passthrough: true }) reply: FastifyReply,
  ): Promise<CartView | void> {
    const ctx = await this.cartService.resolveCallerContext(req);
    const cart = await this.cartService.resolveOrCreateActiveCart(ctx, false);

    if (!cart) {
      throw new DomainException(DOMAIN_ERROR_CODES.NOT_FOUND, {
        message: 'Active cart not found',
      });
    }

    const currentETag = this.cartService.computeCartETag(cart);

    // Conditional read check
    const ifNoneMatch = req.headers['if-none-match'];
    if (ifNoneMatch) {
      const normalizedReqETag = ifNoneMatch.replace(/^W\//, '').trim();
      const normalizedCurrentETag = currentETag.replace(/^W\//, '').trim();
      if (
        normalizedReqETag === '*' ||
        normalizedReqETag === normalizedCurrentETag
      ) {
        reply.status(304).header('ETag', currentETag).send();
        return;
      }
    }

    const view = await this.cartService.getCartView(cart.id, ctx.customerId);
    reply.header('ETag', currentETag);
    reply.header('Cache-Control', 'private, no-cache');
    return view;
  }

  /**
   * PUT /cart/items/:variantId
   * Access: G, M (Mutation with If-Match)
   * Sets absolute desired quantity (1..100) for variant in active cart.
   */
  @Put('items/:variantId')
  async putCartItem(
    @Param('variantId') variantId: string,
    @Body() rawBody: unknown,
    @Headers('if-match') ifMatch: string | undefined,
    @Req() req: FastifyRequest,
    @Res({ passthrough: true }) reply: FastifyReply,
  ): Promise<CartView> {
    this.validator.validateVariantId(variantId);
    const { quantity } = this.validator.validatePutItemBody(rawBody);

    const ctx = await this.cartService.resolveCallerContext(req);
    const view = await this.cartService.updateCartItemQuantity(
      ctx,
      variantId,
      quantity,
      ifMatch,
    );

    const newETag = this.cartService.computeCartETagView(view);
    reply.header('ETag', newETag);
    reply.header('Cache-Control', 'private, no-cache');
    return view;
  }

  /**
   * DELETE /cart/items/:variantId
   * Access: G, M (Mutation with If-Match)
   * Removes variant line from active cart. Idempotent if variant not in cart.
   */
  @Delete('items/:variantId')
  async deleteCartItem(
    @Param('variantId') variantId: string,
    @Headers('if-match') ifMatch: string | undefined,
    @Req() req: FastifyRequest,
    @Res({ passthrough: true }) reply: FastifyReply,
  ): Promise<CartView> {
    this.validator.validateVariantId(variantId);

    const ctx = await this.cartService.resolveCallerContext(req);
    const view = await this.cartService.removeCartItem(ctx, variantId, ifMatch);

    const newETag = this.cartService.computeCartETagView(view);
    reply.header('ETag', newETag);
    reply.header('Cache-Control', 'private, no-cache');
    return view;
  }
}
