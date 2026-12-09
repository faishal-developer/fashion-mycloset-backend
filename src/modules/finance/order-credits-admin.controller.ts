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
import { FinanceService } from './finance.service.js';
import { FinanceValidatorService } from './finance-validator.service.js';
import type { Page } from '../platform/pagination/cursor.types.js';
import type { OrderCreditView } from './finance.types.js';

@Controller('admin')
@UseGuards(StaffAuthGuard)
export class OrderCreditsAdminController {
  constructor(
    private readonly financeService: FinanceService,
    private readonly validator: FinanceValidatorService,
  ) {}

  /**
   * POST /api/v1/admin/orders/:orderId/credits
   * Posts an immutable economic sales/receivable credit under order ETag and idempotency key.
   * Access: S:orders.refund + S:finance.manage, M, K
   * Conforms to API SPECIFICATION.md § 11.3 and BACKEND-DECISIONS.md § 1.
   */
  @Post('orders/:orderId/credits')
  @RequirePermissions('orders.refund', 'finance.manage')
  async createOrderCredit(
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
    const input = this.validator.validateCreditInput(rawBody);

    const result = await this.financeService.createOrderCredit(
      orderId,
      ifMatch,
      idempotencyKey,
      input,
      req.staffAuthority!,
    );

    reply.header('ETag', result.etag);
    if (result.isReplay) {
      reply.header('Idempotency-Replayed', 'true');
    }

    reply.status(HttpStatus.CREATED).send({ data: result.creditView });
  }

  /**
   * POST /api/v1/admin/credits/:creditId/reversal
   * Posts an exact immutable economic credit reversal under order ETag and idempotency key.
   * Access: S:orders.refund + S:finance.manage, M, K
   * Conforms to API SPECIFICATION.md § 11.3 and BACKEND-DECISIONS.md § 1.
   */
  @Post('credits/:creditId/reversal')
  @RequirePermissions('orders.refund', 'finance.manage')
  async reverseOrderCredit(
    @Param('creditId') rawCreditId: string,
    @Headers('if-match') rawIfMatch: string | undefined,
    @Headers('idempotency-key') rawIdempotencyKey: string | undefined,
    @Body() rawBody: unknown,
    @Req() req: AuthenticatedStaffRequest,
    @Res() reply: FastifyReply,
  ): Promise<void> {
    const creditId = this.validator.validateCreditId(rawCreditId);
    const ifMatch = this.validator.validateIfMatch(rawIfMatch);
    const idempotencyKey =
      this.validator.validateIdempotencyKey(rawIdempotencyKey);
    const input = this.validator.validateCreditReversalInput(rawBody);

    const result = await this.financeService.reverseOrderCredit(
      creditId,
      ifMatch,
      idempotencyKey,
      input,
      req.staffAuthority!,
    );

    reply.header('ETag', result.etag);
    if (result.isReplay) {
      reply.header('Idempotency-Replayed', 'true');
    }

    reply.status(HttpStatus.CREATED).send({ data: result.creditView });
  }

  /**
   * GET /api/v1/admin/orders/:orderId/credits
   * Reads chronological keyset cursor-paginated list of economic credits for an order.
   * Access: S:finance.view
   * Conforms to API SPECIFICATION.md § 11.3.
   */
  @Get('orders/:orderId/credits')
  @RequirePermissions('finance.view')
  async getOrderCredits(
    @Param('orderId') rawOrderId: string,
    @Query() rawQuery: unknown,
    @Req() req: AuthenticatedStaffRequest,
  ): Promise<Page<OrderCreditView>> {
    const orderId = this.validator.validateOrderId(rawOrderId);
    const query = this.validator.validateCreditListQuery(rawQuery);

    return this.financeService.getOrderCredits(
      orderId,
      query,
      req.staffAuthority!,
    );
  }
}
