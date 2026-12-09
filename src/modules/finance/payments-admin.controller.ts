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
  HttpStatus,
} from '@nestjs/common';
import type { FastifyReply } from 'fastify';
import {
  StaffAuthGuard,
  type AuthenticatedStaffRequest,
} from '../identity/guards/staff-auth.guard.js';
import { RequirePermissions } from '../identity/decorators/require-permissions.decorator.js';
import { PaymentsService } from './payments.service.js';
import { PaymentsValidatorService } from './payments-validator.service.js';
import type {
  CodCollectionView,
  OrderPaymentProjection,
} from './payments.types.js';

@Controller('admin')
@UseGuards(StaffAuthGuard)
export class PaymentsAdminController {
  constructor(
    private readonly paymentsService: PaymentsService,
    private readonly validator: PaymentsValidatorService,
  ) {}

  /**
   * POST /api/v1/admin/orders/:orderId/cod-collections
   * Records actual cash collection on a delivered order.
   * Access: S:finance.manage, M, K
   * Conforms to API SPECIFICATION.md § 11.2 and BACKEND-DECISIONS.md § 1.
   */
  @Post('orders/:orderId/cod-collections')
  @RequirePermissions('finance.manage')
  async createCodCollection(
    @Param('orderId') rawOrderId: string,
    @Headers('if-match') rawIfMatch: string | undefined,
    @Headers('idempotency-key') rawIdempotencyKey: string | undefined,
    @Body() rawBody: unknown,
    @Req() req: AuthenticatedStaffRequest,
    @Res() reply: FastifyReply,
  ): Promise<void> {
    const orderId = this.validator.validateOrderId(rawOrderId);
    const ifMatch = this.validator.validateIfMatch(rawIfMatch);
    const idempotencyKey =
      this.validator.validateIdempotencyKey(rawIdempotencyKey);
    const input = this.validator.validateCodCollectionInput(rawBody);

    const result = await this.paymentsService.createCodCollection(
      orderId,
      ifMatch,
      idempotencyKey,
      input,
      req.staffAuthority!,
    );

    reply.header('ETag', result.orderETag);
    if (result.isReplay) {
      reply.header('Idempotency-Replayed', 'true');
    }

    reply.status(HttpStatus.CREATED).send({ data: result.paymentView });
  }

  /**
   * GET /api/v1/admin/orders/:orderId/payments
   * Lists payment attempts for an order with keyset cursor pagination and payment projection.
   * Access: S:finance.view
   * Conforms to API SPECIFICATION.md § 11.2.
   */
  @Get('orders/:orderId/payments')
  @RequirePermissions('finance.view')
  async getOrderPayments(
    @Param('orderId') rawOrderId: string,
    @Query() rawQuery: Record<string, unknown>,
  ): Promise<{
    data: CodCollectionView[];
    meta: {
      pagination: {
        limit: number;
        hasMore: boolean;
        nextCursor: string | null;
      };
      projection: OrderPaymentProjection;
    };
  }> {
    const orderId = this.validator.validateOrderId(rawOrderId);
    const query = this.validator.validatePaymentListQuery(rawQuery ?? {});

    const result = await this.paymentsService.getOrderPayments(orderId, query);

    return {
      data: result.page.data,
      meta: {
        pagination: result.page.meta.pagination,
        projection: result.projection,
      },
    };
  }
}
