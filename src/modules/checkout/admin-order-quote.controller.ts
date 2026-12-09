import {
  Controller,
  Get,
  Post,
  Param,
  Body,
  Headers,
  Req,
  Res,
  UseGuards,
  HttpCode,
  HttpStatus,
} from '@nestjs/common';
import type { FastifyReply } from 'fastify';
import {
  StaffAuthGuard,
  type AuthenticatedStaffRequest,
} from '../identity/guards/staff-auth.guard.js';
import { RequirePermissions } from '../identity/decorators/require-permissions.decorator.js';
import { AdminOrderQuoteService } from './admin-order-quote.service.js';
import { AdminOrderQuoteValidatorService } from './admin-order-quote-validator.service.js';
import type { QuoteView, PlacedOrderData } from './checkout.types.js';

@Controller('admin/orders/quotes')
@UseGuards(StaffAuthGuard)
export class AdminOrderQuoteController {
  constructor(
    private readonly quoteService: AdminOrderQuoteService,
    private readonly validator: AdminOrderQuoteValidatorService,
  ) {}

  /**
   * POST /api/v1/admin/orders/quotes
   * Creates a staff-owned manual/exchange quote.
   * Access: S:orders.create, K.
   * Conforms to API SPECIFICATION.md § 11.1.
   */
  @Post()
  @RequirePermissions('orders.create')
  @HttpCode(HttpStatus.CREATED)
  async createQuote(
    @Body() rawBody: unknown,
    @Headers('idempotency-key')
    rawIdempotencyKey: string | string[] | undefined,
    @Req() req: AuthenticatedStaffRequest,
  ): Promise<QuoteView> {
    const idempotencyKey =
      this.validator.validateIdempotencyKey(rawIdempotencyKey);
    const input = this.validator.validateAdminQuoteInput(rawBody);

    const { quote } = await this.quoteService.createAdminQuote(
      req.staffAuthority!,
      idempotencyKey,
      input,
    );

    return quote;
  }

  /**
   * GET /api/v1/admin/orders/quotes/:checkoutId
   * Retrieves pending quote for the initiating staff member.
   * Access: S:orders.create.
   */
  @Get(':checkoutId')
  @RequirePermissions('orders.create')
  @HttpCode(HttpStatus.OK)
  async getQuote(
    @Param('checkoutId') rawCheckoutId: string,
    @Req() req: AuthenticatedStaffRequest,
  ): Promise<QuoteView> {
    const checkoutId = this.validator.validateCheckoutId(rawCheckoutId);
    return this.quoteService.getAdminQuote(req.staffAuthority!, checkoutId);
  }

  /**
   * POST /api/v1/admin/orders/quotes/:checkoutId/place
   * Places an admin quote atomically.
   * Access: S:orders.create, K.
   */
  @Post(':checkoutId/place')
  @RequirePermissions('orders.create')
  @HttpCode(HttpStatus.CREATED)
  async placeOrder(
    @Param('checkoutId') rawCheckoutId: string,
    @Body() rawBody: unknown,
    @Headers('idempotency-key')
    rawIdempotencyKey: string | string[] | undefined,
    @Req() req: AuthenticatedStaffRequest,
    @Res({ passthrough: true }) reply: FastifyReply,
  ): Promise<{ data: PlacedOrderData }> {
    const checkoutId = this.validator.validateCheckoutId(rawCheckoutId);
    const idempotencyKey =
      this.validator.validateIdempotencyKey(rawIdempotencyKey);
    const input = this.validator.validateAdminPlaceOrderInput(rawBody);

    const { placedOrder, isReplay } = await this.quoteService.placeAdminOrder(
      req.staffAuthority!,
      checkoutId,
      idempotencyKey,
      input,
    );

    if (isReplay) {
      reply.header('Idempotency-Replayed', 'true');
    }

    return { data: placedOrder };
  }
}
