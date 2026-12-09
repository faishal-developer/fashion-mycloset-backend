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
import { ReturnsService } from './returns.service.js';
import { ReturnsValidatorService } from './returns-validator.service.js';
import type { Page } from '../platform/pagination/cursor.types.js';
import type { ReturnView } from './returns.types.js';

@Controller('admin')
@UseGuards(StaffAuthGuard)
export class ReturnsAdminController {
  constructor(
    private readonly returnsService: ReturnsService,
    private readonly validator: ReturnsValidatorService,
  ) {}

  /**
   * POST /api/v1/admin/orders/:orderId/returns
   * Creates a return request in 'requested' state under parent order ETag and idempotency key.
   * Access: S:orders.manage, M, K
   * Conforms to API SPECIFICATION.md § 11.3.
   */
  @Post('orders/:orderId/returns')
  @RequirePermissions('orders.manage')
  async createReturn(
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
    const input = this.validator.validateReturnInput(rawBody);

    const result = await this.returnsService.createReturn(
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

    reply.status(HttpStatus.CREATED).send({ data: result.returnView });
  }

  /**
   * GET /api/v1/admin/returns
   * Lists returns with keyset cursor pagination.
   * Access: S:orders.view
   * Conforms to API SPECIFICATION.md § 11.3.
   */
  @Get('returns')
  @RequirePermissions('orders.view')
  async listReturns(
    @Query() rawQuery: unknown,
    @Req() req: AuthenticatedStaffRequest,
  ): Promise<Page<ReturnView>> {
    const query = this.validator.validateReturnListQuery(rawQuery);
    return this.returnsService.listReturns(query, req.staffAuthority!);
  }

  /**
   * GET /api/v1/admin/returns/:returnId
   * Reads a return case by UUID with strong ETag.
   * Access: S:orders.view
   * Conforms to API SPECIFICATION.md § 11.3.
   */
  @Get('returns/:returnId')
  @RequirePermissions('orders.view')
  async getReturn(
    @Param('returnId') rawReturnId: string,
    @Req() req: AuthenticatedStaffRequest,
    @Res() reply: FastifyReply,
  ): Promise<void> {
    const returnId = this.validator.validateReturnId(rawReturnId);
    const result = await this.returnsService.getReturnById(
      returnId,
      req.staffAuthority!,
    );

    reply.header('ETag', result.etag);
    reply.status(HttpStatus.OK).send({ data: result.returnView });
  }

  /**
   * POST /api/v1/admin/returns/:returnId/transitions
   * Transitions a return case along legal state progression.
   * Access: S:orders.manage, M
   * Conforms to API SPECIFICATION.md § 11.3.
   */
  @Post('returns/:returnId/transitions')
  @RequirePermissions('orders.manage')
  async transitionReturn(
    @Param('returnId') rawReturnId: string,
    @Headers('if-match') rawIfMatch: string | undefined,
    @Body() rawBody: unknown,
    @Req() req: AuthenticatedStaffRequest,
    @Res() reply: FastifyReply,
  ): Promise<void> {
    const returnId = this.validator.validateReturnId(rawReturnId);
    const ifMatch = this.validator.validateIfMatch(rawIfMatch);
    const input = this.validator.validateReturnTransitionInput(rawBody);

    const result = await this.returnsService.transitionReturn(
      returnId,
      ifMatch,
      input,
      req.staffAuthority!,
    );

    reply.header('ETag', result.etag);
    reply.status(HttpStatus.OK).send({ data: result.returnView });
  }

  /**
   * POST /api/v1/admin/returns/:returnId/receipts
   * Records cumulative physical receipts into quarantine.
   * Access: S:inventory.manage, M, K
   * Conforms to API SPECIFICATION.md § 11.3.
   */
  @Post('returns/:returnId/receipts')
  @RequirePermissions('inventory.manage')
  async recordReturnReceipt(
    @Param('returnId') rawReturnId: string,
    @Headers('if-match') rawIfMatch: string | undefined,
    @Headers('idempotency-key') rawIdempotencyKey: string | undefined,
    @Body() rawBody: unknown,
    @Req() req: AuthenticatedStaffRequest,
    @Res() reply: FastifyReply,
  ): Promise<void> {
    const returnId = this.validator.validateReturnId(rawReturnId);
    const ifMatch = this.validator.validateIfMatch(rawIfMatch);
    const idempotencyKey =
      this.validator.validateIdempotencyKey(rawIdempotencyKey);
    const input = this.validator.validateReturnReceiptInput(rawBody);

    const result = await this.returnsService.recordReturnReceipt(
      returnId,
      ifMatch,
      idempotencyKey,
      input,
      req.staffAuthority!,
    );

    reply.header('ETag', result.etag);
    if (result.isReplay) {
      reply.header('Idempotency-Replayed', 'true');
    }

    reply.status(HttpStatus.OK).send({ data: result.returnView });
  }

  /**
   * POST /api/v1/admin/returns/:returnId/finalize-receipt
   * Records cumulative missing-parcel waivers in received state.
   * Access: S:orders.manage, M, K
   * Conforms to API SPECIFICATION.md § 11.3.
   */
  @Post('returns/:returnId/finalize-receipt')
  @RequirePermissions('orders.manage')
  async finalizeReturnReceipt(
    @Param('returnId') rawReturnId: string,
    @Headers('if-match') rawIfMatch: string | undefined,
    @Headers('idempotency-key') rawIdempotencyKey: string | undefined,
    @Body() rawBody: unknown,
    @Req() req: AuthenticatedStaffRequest,
    @Res() reply: FastifyReply,
  ): Promise<void> {
    const returnId = this.validator.validateReturnId(rawReturnId);
    const ifMatch = this.validator.validateIfMatch(rawIfMatch);
    const idempotencyKey =
      this.validator.validateIdempotencyKey(rawIdempotencyKey);
    const input = this.validator.validateReturnFinalizeInput(rawBody);

    const result = await this.returnsService.finalizeReturnReceipt(
      returnId,
      ifMatch,
      idempotencyKey,
      input,
      req.staffAuthority!,
    );

    reply.header('ETag', result.etag);
    if (result.isReplay) {
      reply.header('Idempotency-Replayed', 'true');
    }

    reply.status(HttpStatus.OK).send({ data: result.returnView });
  }

  /**
   * POST /api/v1/admin/returns/:returnId/inspection
   * Records cumulative physical return inspection, adjusting quarantine, sellable, and damaged balances.
   * Access: S:inventory.manage, M, K
   * Conforms to API SPECIFICATION.md § 11.3.
   */
  @Post('returns/:returnId/inspection')
  @RequirePermissions('inventory.manage')
  async inspectReturn(
    @Param('returnId') rawReturnId: string,
    @Headers('if-match') rawIfMatch: string | undefined,
    @Headers('idempotency-key') rawIdempotencyKey: string | undefined,
    @Body() rawBody: unknown,
    @Req() req: AuthenticatedStaffRequest,
    @Res() reply: FastifyReply,
  ): Promise<void> {
    const returnId = this.validator.validateReturnId(rawReturnId);
    const ifMatch = this.validator.validateIfMatch(rawIfMatch);
    const idempotencyKey =
      this.validator.validateIdempotencyKey(rawIdempotencyKey);
    const input = this.validator.validateInspectionInput(rawBody);

    const result = await this.returnsService.inspectReturn(
      returnId,
      ifMatch,
      idempotencyKey,
      input,
      req.staffAuthority!,
    );

    reply.header('ETag', result.etag);
    if (result.isReplay) {
      reply.header('Idempotency-Replayed', 'true');
    }

    reply.status(HttpStatus.OK).send({ data: result.returnView });
  }
}
