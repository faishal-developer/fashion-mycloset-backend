import {
  Controller,
  Get,
  Param,
  Query,
  Req,
  Res,
  UseGuards,
  HttpCode,
  HttpStatus,
} from '@nestjs/common';
import type { FastifyReply } from 'fastify';
import {
  CustomerAuthGuard,
  type AuthenticatedCustomerRequest,
} from '../identity/guards/customer-auth.guard.js';
import { OrderProjectionService } from './order-projection.service.js';
import { OrderProjectionValidatorService } from './order-projection-validator.service.js';
import type {
  CustomerOrderSummary,
  CustomerOrderDetail,
  InvoiceView,
} from './orders.types.js';
import type { Page } from '../platform/pagination/cursor.types.js';

@Controller('me/orders')
@UseGuards(CustomerAuthGuard)
export class CustomerOrdersController {
  constructor(
    private readonly projectionService: OrderProjectionService,
    private readonly validator: OrderProjectionValidatorService,
  ) {}

  /**
   * GET /api/v1/me/orders
   * Paginated list of orders owned by authenticated customer.
   * Conforms to API SPECIFICATION.md § 5.
   */
  @Get()
  @HttpCode(HttpStatus.OK)
  async getMyOrders(
    @Query() rawQuery: unknown,
    @Req() req: AuthenticatedCustomerRequest,
  ): Promise<Page<CustomerOrderSummary>> {
    const query = this.validator.validateCustomerOrderQuery(rawQuery);
    return this.projectionService.getCustomerOrders(req.user.id, query);
  }

  /**
   * GET /api/v1/me/orders/:orderId
   * Private customer order detail.
   * Conforms to API SPECIFICATION.md § 5 & § 6.4.
   */
  @Get(':orderId')
  @HttpCode(HttpStatus.OK)
  async getMyOrderDetail(
    @Param('orderId') rawOrderId: string,
    @Req() req: AuthenticatedCustomerRequest,
    @Res({ passthrough: true }) reply: FastifyReply,
  ): Promise<{ data: CustomerOrderDetail }> {
    const orderId = this.validator.validateOrderId(rawOrderId);
    const detail = await this.projectionService.getCustomerOrderDetail(
      req.user.id,
      orderId,
    );

    reply.header('Cache-Control', 'private, no-cache');

    return { data: detail };
  }

  /**
   * GET /api/v1/me/orders/:orderId/invoice
   * Customer invoice JSON projection for browser printing.
   * Conforms to API SPECIFICATION.md § 5 & § 6.4.
   */
  @Get(':orderId/invoice')
  @HttpCode(HttpStatus.OK)
  async getMyOrderInvoice(
    @Param('orderId') rawOrderId: string,
    @Req() req: AuthenticatedCustomerRequest,
    @Res({ passthrough: true }) reply: FastifyReply,
  ): Promise<{ data: InvoiceView }> {
    const orderId = this.validator.validateOrderId(rawOrderId);
    const invoice = await this.projectionService.getInvoice(orderId, {
      type: 'customer',
      customerId: req.user.id,
    });

    reply.header('Cache-Control', 'private, no-cache');

    return { data: invoice };
  }
}
