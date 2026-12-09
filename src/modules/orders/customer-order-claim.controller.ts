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
import type { FastifyReply, FastifyRequest } from 'fastify';
import {
  CustomerAuthGuard,
  type AuthenticatedCustomerRequest,
} from '../identity/guards/customer-auth.guard.js';
import { OrderClaimService } from './order-claim.service.js';
import { OrderClaimValidatorService } from './order-claim-validator.service.js';
import { OrderProjectionService } from './order-projection.service.js';
import type { CustomerOrderDetail, InvoiceView } from './orders.types.js';

@Controller()
export class CustomerOrderClaimController {
  constructor(
    private readonly orderClaimService: OrderClaimService,
    private readonly validator: OrderClaimValidatorService,
    private readonly projectionService: OrderProjectionService,
  ) {}

  /**
   * POST /api/v1/me/order-claims
   * Customer claims a guest order with receipt capability proof.
   * Conforms to API SPECIFICATION.md § 5.
   */
  @Post('me/order-claims')
  @UseGuards(CustomerAuthGuard)
  @HttpCode(HttpStatus.OK)
  async claimOrder(
    @Body() rawBody: unknown,
    @Req() req: AuthenticatedCustomerRequest,
  ): Promise<{ data: CustomerOrderDetail }> {
    const input = this.validator.validateOrderClaimInput(rawBody);
    const orderDetail = await this.orderClaimService.claimGuestOrderAsCustomer(
      req.user.id,
      input,
    );
    return { data: orderDetail };
  }

  /**
   * GET /api/v1/guest/orders/:publicNumber
   * Private guest order detail read using X-Guest-Order-Token header.
   * Conforms to API SPECIFICATION.md § 6.1.
   */
  @Get('guest/orders/:publicNumber')
  @HttpCode(HttpStatus.OK)
  async getGuestOrder(
    @Param('publicNumber') publicNumber: string,
    @Headers('x-guest-order-token') rawToken: string | string[] | undefined,
    @Res({ passthrough: true }) reply: FastifyReply,
  ): Promise<{ data: CustomerOrderDetail }> {
    const token = this.validator.validateGuestOrderTokenHeader(rawToken);
    const orderDetail = await this.orderClaimService.getGuestOrderDetailByToken(
      publicNumber,
      token,
    );

    reply.header('Cache-Control', 'no-store');
    reply.header('Referrer-Policy', 'no-referrer');

    return { data: orderDetail };
  }

  /**
   * GET /api/v1/guest/orders/:publicNumber/invoice
   * Private guest invoice projection using X-Guest-Order-Token header.
   * Conforms to API SPECIFICATION.md § 6.1.
   */
  @Get('guest/orders/:publicNumber/invoice')
  @HttpCode(HttpStatus.OK)
  async getGuestInvoice(
    @Param('publicNumber') publicNumber: string,
    @Headers('x-guest-order-token') rawToken: string | string[] | undefined,
    @Res({ passthrough: true }) reply: FastifyReply,
  ): Promise<{ data: InvoiceView }> {
    const token = this.validator.validateGuestOrderTokenHeader(rawToken);
    const invoice = await this.projectionService.getInvoice(publicNumber, {
      type: 'guest',
      guestToken: token,
    });

    reply.header('Cache-Control', 'no-store');
    reply.header('Referrer-Policy', 'no-referrer');

    return { data: invoice };
  }
}
