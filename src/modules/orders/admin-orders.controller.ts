import {
  Controller,
  Get,
  Post,
  Param,
  Query,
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
import { OrderProjectionService } from './order-projection.service.js';
import { OrderProjectionValidatorService } from './order-projection-validator.service.js';
import { OrderTransitionService } from './order-transition.service.js';
import { OrderTransitionValidatorService } from './order-transition-validator.service.js';
import type {
  AdminOrderSummary,
  AdminOrderDetail,
  InvoiceView,
  OrderStatusEventView,
} from './orders.types.js';
import type { Page } from '../platform/pagination/cursor.types.js';

@Controller('admin/orders')
@UseGuards(StaffAuthGuard)
export class AdminOrdersController {
  constructor(
    private readonly projectionService: OrderProjectionService,
    private readonly projectionValidator: OrderProjectionValidatorService,
    private readonly transitionService: OrderTransitionService,
    private readonly transitionValidator: OrderTransitionValidatorService,
  ) {}

  /**
   * GET /api/v1/admin/orders
   * Paginated administrative order list with search, status, and date filters.
   * Access: S:orders.view.
   * Conforms to API SPECIFICATION.md § 11.1.
   */
  @Get()
  @RequirePermissions('orders.view')
  @HttpCode(HttpStatus.OK)
  async getOrders(
    @Query() rawQuery: unknown,
  ): Promise<Page<AdminOrderSummary>> {
    const query = this.projectionValidator.validateAdminOrderQuery(rawQuery);
    return this.projectionService.getAdminOrders(query);
  }

  /**
   * GET /api/v1/admin/orders/:orderId
   * Administrative order detail with ETag header and cost filtering.
   * Access: S:orders.view. Sensitive cost fields require finance.view.
   * Conforms to API SPECIFICATION.md § 11.1.
   */
  @Get(':orderId')
  @RequirePermissions('orders.view')
  @HttpCode(HttpStatus.OK)
  async getOrderDetail(
    @Param('orderId') rawOrderId: string,
    @Req() req: AuthenticatedStaffRequest,
    @Res({ passthrough: true }) reply: FastifyReply,
  ): Promise<{ data: AdminOrderDetail }> {
    const orderId = this.projectionValidator.validateOrderId(rawOrderId);
    const { order, etag } = await this.projectionService.getAdminOrderDetail(
      orderId,
      req.staffAuthority!,
    );

    reply.header('ETag', etag);

    return { data: order };
  }

  /**
   * GET /api/v1/admin/orders/:orderId/invoice
   * Administrative invoice projection for browser printing.
   * Access: S:orders.view.
   * Conforms to API SPECIFICATION.md § 11.1.
   */
  @Get(':orderId/invoice')
  @RequirePermissions('orders.view')
  @HttpCode(HttpStatus.OK)
  async getOrderInvoice(
    @Param('orderId') rawOrderId: string,
    @Req() req: AuthenticatedStaffRequest,
    @Res({ passthrough: true }) reply: FastifyReply,
  ): Promise<{ data: InvoiceView }> {
    const orderId = this.projectionValidator.validateOrderId(rawOrderId);
    const invoice = await this.projectionService.getInvoice(orderId, {
      type: 'staff',
      staffAuthority: req.staffAuthority!,
    });

    return { data: invoice };
  }

  /**
   * POST /api/v1/admin/orders/:orderId/transitions
   * Authoritative order lifecycle transitions: confirmation, packing, cancellation.
   * Access: S:orders.manage, M (If-Match), K (Idempotency-Key).
   * Conforms to API SPECIFICATION.md § 11.1 & BACKEND-DECISIONS.md §§ 4, 9.
   */
  @Post(':orderId/transitions')
  @RequirePermissions('orders.manage')
  @HttpCode(HttpStatus.OK)
  async transitionOrder(
    @Param('orderId') rawOrderId: string,
    @Headers('if-match') ifMatchHeader: string | undefined,
    @Headers('idempotency-key')
    idempotencyKeyHeader: string | string[] | undefined,
    @Body() rawBody: unknown,
    @Req() req: AuthenticatedStaffRequest,
    @Res({ passthrough: true }) reply: FastifyReply,
  ): Promise<{ data: AdminOrderDetail }> {
    const orderId = this.transitionValidator.validateOrderId(rawOrderId);
    const ifMatch = this.transitionValidator.validateIfMatch(ifMatchHeader);
    const idempotencyKey =
      this.transitionValidator.validateIdempotencyKey(idempotencyKeyHeader);
    const input = this.transitionValidator.validateOrderTransitionInput(
      rawBody,
      idempotencyKey,
    );

    const result = await this.transitionService.transitionOrder(
      orderId,
      ifMatch,
      idempotencyKey,
      input,
      req.staffAuthority,
    );

    if (result.isReplay) {
      reply.header('Idempotency-Replayed', 'true');
    }

    reply.header('ETag', result.etag);

    return { data: result.order };
  }

  /**
   * GET /api/v1/admin/orders/:orderId/history
   * Immutable administrative order status event history with keyset cursor pagination.
   * Access: S:orders.view.
   * Conforms to API SPECIFICATION.md § 11.1.
   */
  @Get(':orderId/history')
  @RequirePermissions('orders.view')
  @HttpCode(HttpStatus.OK)
  async getOrderHistory(
    @Param('orderId') rawOrderId: string,
    @Query() rawQuery: unknown,
  ): Promise<Page<OrderStatusEventView>> {
    const orderId = this.transitionValidator.validateOrderId(rawOrderId);
    const query = this.transitionValidator.validateHistoryQuery(rawQuery);

    return this.transitionService.getOrderHistory(orderId, query);
  }
}
