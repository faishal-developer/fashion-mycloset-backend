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
import { RefundsService } from './refunds.service.js';
import { RefundsValidatorService } from './refunds-validator.service.js';
import type { Page } from '../platform/pagination/cursor.types.js';
import type { RefundView } from './refunds.types.js';

@Controller('admin')
@UseGuards(StaffAuthGuard)
export class RefundsAdminController {
  constructor(
    private readonly refundsService: RefundsService,
    private readonly validator: RefundsValidatorService,
  ) {}

  /**
   * GET /api/v1/admin/refunds
   * Reads keyset cursor-paginated list of refunds with optional filters (status, orderId).
   * Access: S:finance.view
   * Conforms to API SPECIFICATION.md § 11.3.
   */
  @Get('refunds')
  @RequirePermissions('finance.view')
  async listRefunds(
    @Query() rawQuery: unknown,
    @Req() req: AuthenticatedStaffRequest,
    @Res() reply: FastifyReply,
  ): Promise<void> {
    const query = this.validator.validateListQuery(rawQuery);
    const result = await this.refundsService.listRefunds(
      query,
      req.staffAuthority!,
    );
    reply.status(HttpStatus.OK).send(result);
  }

  /**
   * POST /api/v1/admin/orders/:orderId/refunds
   * Creates a refund request and reserves capacity under parent order ETag and idempotency key.
   * Access: S:orders.refund, M, K
   * Conforms to API SPECIFICATION.md § 11.3 and BACKEND-DECISIONS.md § 1.
   */
  @Post('orders/:orderId/refunds')
  @RequirePermissions('orders.refund')
  async createRefund(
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
    const input = this.validator.validateRefundInput(rawBody);

    const result = await this.refundsService.createRefund(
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

    reply.status(HttpStatus.CREATED).send({ data: result.refundView });
  }

  /**
   * GET /api/v1/admin/refunds/:refundId
   * Reads single refund detail with state ETag.
   * Access: S:finance.view
   * Conforms to API SPECIFICATION.md § 11.3.
   */
  @Get('refunds/:refundId')
  @RequirePermissions('finance.view')
  async getRefundById(
    @Param('refundId') rawRefundId: string,
    @Req() req: AuthenticatedStaffRequest,
    @Res() reply: FastifyReply,
  ): Promise<void> {
    const refundId = this.validator.validateRefundId(rawRefundId);
    const result = await this.refundsService.getRefundById(
      refundId,
      req.staffAuthority!,
    );

    reply.header('ETag', result.refundETag);
    reply.status(HttpStatus.OK).send({ data: result.refundView });
  }

  /**
   * POST /api/v1/admin/refunds/:refundId/approve
   * Approves a requested refund under refund ETag.
   * Access: S:orders.refund, M
   * Conforms to API SPECIFICATION.md § 11.3.
   */
  @Post('refunds/:refundId/approve')
  @RequirePermissions('orders.refund')
  async approveRefund(
    @Param('refundId') rawRefundId: string,
    @Headers('if-match') rawIfMatch: string | undefined,
    @Body() rawBody: unknown,
    @Req() req: AuthenticatedStaffRequest,
    @Res() reply: FastifyReply,
  ): Promise<void> {
    const refundId = this.validator.validateRefundId(rawRefundId);
    const ifMatch = this.validator.validateIfMatch(rawIfMatch);
    const input = this.validator.validateApproveRefundInput(rawBody);

    const result = await this.refundsService.approveRefund(
      refundId,
      ifMatch,
      input,
      req.staffAuthority!,
    );

    reply.header('ETag', result.refundETag);
    reply.status(HttpStatus.OK).send({ data: result.refundView });
  }

  /**
   * POST /api/v1/admin/refunds/:refundId/cancel
   * Cancels a requested or approved refund under refund ETag, releasing reservation capacity.
   * Access: S:orders.refund, M
   * Conforms to API SPECIFICATION.md § 11.3.
   */
  @Post('refunds/:refundId/cancel')
  @RequirePermissions('orders.refund')
  async cancelRefund(
    @Param('refundId') rawRefundId: string,
    @Headers('if-match') rawIfMatch: string | undefined,
    @Body() rawBody: unknown,
    @Req() req: AuthenticatedStaffRequest,
    @Res() reply: FastifyReply,
  ): Promise<void> {
    const refundId = this.validator.validateRefundId(rawRefundId);
    const ifMatch = this.validator.validateIfMatch(rawIfMatch);
    const input = this.validator.validateCancelRefundInput(rawBody);

    const result = await this.refundsService.cancelRefund(
      refundId,
      ifMatch,
      input,
      req.staffAuthority!,
    );

    reply.header('ETag', result.refundETag);
    reply.status(HttpStatus.OK).send({ data: result.refundView });
  }

  /**
   * POST /api/v1/admin/refunds/:refundId/reject
   * Rejects a requested refund under refund ETag, releasing reservation capacity.
   * Access: S:orders.refund, M
   * Conforms to API SPECIFICATION.md § 11.3.
   */
  @Post('refunds/:refundId/reject')
  @RequirePermissions('orders.refund')
  async rejectRefund(
    @Param('refundId') rawRefundId: string,
    @Headers('if-match') rawIfMatch: string | undefined,
    @Body() rawBody: unknown,
    @Req() req: AuthenticatedStaffRequest,
    @Res() reply: FastifyReply,
  ): Promise<void> {
    const refundId = this.validator.validateRefundId(rawRefundId);
    const ifMatch = this.validator.validateIfMatch(rawIfMatch);
    const input = this.validator.validateRejectRefundInput(rawBody);

    const result = await this.refundsService.rejectRefund(
      refundId,
      ifMatch,
      input,
      req.staffAuthority!,
    );

    reply.header('ETag', result.refundETag);
    reply.status(HttpStatus.OK).send({ data: result.refundView });
  }

  /**
   * POST /api/v1/admin/refunds/:refundId/record-failure
   * Records failure on an approved, submitted, or uncertain refund under refund ETag, releasing capacity.
   * Access: S:orders.refund, M
   * Conforms to API SPECIFICATION.md § 11.3.
   */
  @Post('refunds/:refundId/record-failure')
  @RequirePermissions('orders.refund')
  async recordRefundFailure(
    @Param('refundId') rawRefundId: string,
    @Headers('if-match') rawIfMatch: string | undefined,
    @Body() rawBody: unknown,
    @Req() req: AuthenticatedStaffRequest,
    @Res() reply: FastifyReply,
  ): Promise<void> {
    const refundId = this.validator.validateRefundId(rawRefundId);
    const ifMatch = this.validator.validateIfMatch(rawIfMatch);
    const input = this.validator.validateRecordRefundFailureInput(rawBody);

    const result = await this.refundsService.recordRefundFailure(
      refundId,
      ifMatch,
      input,
      req.staffAuthority!,
    );

    reply.header('ETag', result.refundETag);
    reply.status(HttpStatus.OK).send({ data: result.refundView });
  }

  /**
   * POST /api/v1/admin/refunds/:refundId/record-completion
   * Records actual manual payout completion for an approved or uncertain refund under refund ETag.
   * Access: S:orders.refund, M
   * Conforms to API SPECIFICATION.md § 11.3.
   */
  @Post('refunds/:refundId/record-completion')
  @RequirePermissions('orders.refund')
  async recordRefundCompletion(
    @Param('refundId') rawRefundId: string,
    @Headers('if-match') rawIfMatch: string | undefined,
    @Body() rawBody: unknown,
    @Req() req: AuthenticatedStaffRequest,
    @Res() reply: FastifyReply,
  ): Promise<void> {
    const refundId = this.validator.validateRefundId(rawRefundId);
    const ifMatch = this.validator.validateIfMatch(rawIfMatch);
    const input = this.validator.validateRefundCompletionInput(rawBody);

    const result = await this.refundsService.recordRefundCompletion(
      refundId,
      ifMatch,
      input,
      req.staffAuthority!,
    );

    reply.header('ETag', result.refundETag);
    reply.status(HttpStatus.OK).send({ data: result.refundView });
  }
}
