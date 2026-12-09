import {
  Controller,
  Get,
  Post,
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
import { CheckoutQuoteService } from './checkout-quote.service.js';
import { CheckoutQuoteValidatorService } from './checkout-quote-validator.service.js';
import { CheckoutPlacementService } from './checkout-placement.service.js';
import { CheckoutPlacementValidatorService } from './checkout-placement-validator.service.js';
import { CART_CONSTANTS } from './cart.constants.js';
import {
  serializeCookie,
  appendSetCookieHeader,
  parseCookies,
} from '../platform/http/cookie.util.js';
import { TRACKING_COOKIE_NAMES } from '../analytics/analytics.constants.js';
import type { QuoteView, PlacedOrderEnvelope } from './checkout.types.js';

@Controller('checkout/quotes')
export class CheckoutQuoteController {
  constructor(
    private readonly quoteService: CheckoutQuoteService,
    private readonly validator: CheckoutQuoteValidatorService,
    private readonly placementService: CheckoutPlacementService,
    private readonly placementValidator: CheckoutPlacementValidatorService,
    private readonly cartService: CartService,
  ) {}

  /**
   * POST /checkout/quotes
   * Access: G, C (Guest or Customer)
   * Mandatory: Idempotency-Key (UUID) and X-CSRF-Token
   * Returns: 201 Created (or 200 OK on identical replay)
   */
  @Post()
  async createQuote(
    @Body() rawBody: unknown,
    @Headers('idempotency-key')
    rawIdempotencyKey: string | string[] | undefined,
    @Req() req: FastifyRequest,
    @Res({ passthrough: true }) reply: FastifyReply,
  ): Promise<QuoteView> {
    const idempotencyKey =
      this.validator.validateIdempotencyKey(rawIdempotencyKey);
    const ctx = await this.cartService.resolveCallerContext(req);
    const isGuest = ctx.type === 'guest';
    const input = this.validator.validateQuoteInput(rawBody, isGuest);

    const { quote, isReplay } = await this.quoteService.createQuote(
      ctx,
      idempotencyKey,
      input,
    );

    // If new guest token was created during context resolution, preserve guest session cookie
    if (ctx.isNewGuestToken && ctx.rawGuestToken) {
      const isSecure =
        req.headers['x-forwarded-proto'] === 'https' ||
        req.headers['x-forwarded-ssl'] === 'on' ||
        (req.socket as { encrypted?: boolean })?.encrypted === true;

      const cookieName = isSecure
        ? CART_CONSTANTS.COOKIE_NAMES.secureGuestCart
        : CART_CONSTANTS.COOKIE_NAMES.insecureGuestCart;

      const serialized = serializeCookie(cookieName, ctx.rawGuestToken, {
        path: '/api/v1',
        httpOnly: true,
        sameSite: 'Lax',
        secure: isSecure,
        maxAge: CART_CONSTANTS.CART_EXPIRY_SECONDS,
      });

      appendSetCookieHeader(reply, serialized);
    }

    reply.status(isReplay ? HttpStatus.OK : HttpStatus.CREATED);
    return quote;
  }

  /**
   * GET /checkout/quotes/:checkoutId
   * Access: Owning guest or customer only
   * Returns: 200 OK QuoteView
   */
  @Get(':checkoutId')
  @HttpCode(HttpStatus.OK)
  async getQuote(
    @Param('checkoutId') rawCheckoutId: string,
    @Req() req: FastifyRequest,
  ): Promise<QuoteView> {
    const checkoutId = this.validator.validateCheckoutId(rawCheckoutId);
    const ctx = await this.cartService.resolveCallerContext(req);
    return this.quoteService.getQuoteById(checkoutId, ctx);
  }

  /**
   * POST /checkout/quotes/:checkoutId/place
   * Access: G, K (Guest or Customer with Idempotency-Key and X-CSRF-Token)
   * Returns: 201 Created PlacedOrderEnvelope (or 201 on replay with Idempotency-Replayed: true)
   */
  @Post(':checkoutId/place')
  @HttpCode(HttpStatus.CREATED)
  async placeOrder(
    @Param('checkoutId') rawCheckoutId: string,
    @Body() rawBody: unknown,
    @Headers('idempotency-key')
    rawIdempotencyKey: string | string[] | undefined,
    @Req() req: FastifyRequest,
    @Res({ passthrough: true }) reply: FastifyReply,
  ): Promise<PlacedOrderEnvelope> {
    const checkoutId = this.validator.validateCheckoutId(rawCheckoutId);
    const idempotencyKey =
      this.validator.validateIdempotencyKey(rawIdempotencyKey);
    const ctx = await this.cartService.resolveCallerContext(req);
    const input = this.placementValidator.validatePlaceOrderInput(rawBody);

    const cookies = parseCookies(req.headers.cookie);
    const trackingCookie =
      cookies[TRACKING_COOKIE_NAMES.secure] ??
      cookies[TRACKING_COOKIE_NAMES.insecure];

    const { placedOrder, isReplay } = await this.placementService.placeOrder(
      checkoutId,
      input,
      ctx,
      idempotencyKey,
      trackingCookie,
    );

    if (isReplay) {
      reply.header('Idempotency-Replayed', 'true');
    }

    reply.status(HttpStatus.CREATED);
    return { data: placedOrder };
  }
}
