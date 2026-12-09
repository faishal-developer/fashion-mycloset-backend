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
import { ShipmentCostAdjustmentService } from './shipment-cost-adjustment.service.js';
import { ShipmentCostAdjustmentValidatorService } from './shipment-cost-adjustment-validator.service.js';

@Controller('admin/shipments')
@UseGuards(StaffAuthGuard)
export class ShipmentCostAdjustmentAdminController {
  constructor(
    private readonly adjustmentService: ShipmentCostAdjustmentService,
    private readonly validator: ShipmentCostAdjustmentValidatorService,
  ) {}

  /**
   * POST /api/v1/admin/shipments/:shipmentId/cost-adjustments
   * Appends an immutable signed cost adjustment to an already posted shipment.
   * Access: S:finance.manage, M, K
   * Conforms to API SPECIFICATION.md § 11.2.
   */
  @Post(':shipmentId/cost-adjustments')
  @RequirePermissions('finance.manage')
  async recordCostAdjustment(
    @Param('shipmentId') rawShipmentId: string,
    @Headers('if-match') rawIfMatch: string | undefined,
    @Headers('idempotency-key') rawIdempotencyKey: string | undefined,
    @Body() rawBody: unknown,
    @Req() req: AuthenticatedStaffRequest,
    @Res() reply: FastifyReply,
  ): Promise<void> {
    const shipmentId = this.validator.validateShipmentId(rawShipmentId);
    const ifMatch = this.validator.validateIfMatch(rawIfMatch);
    const idempotencyKey =
      this.validator.validateIdempotencyKey(rawIdempotencyKey);
    const input = this.validator.validateCostAdjustmentInput(rawBody);

    const result = await this.adjustmentService.recordCostAdjustment(
      shipmentId,
      ifMatch,
      idempotencyKey,
      input,
      req.staffAuthority!,
    );

    reply.header('ETag', result.etag);
    if (result.isReplay) {
      reply.header('Idempotency-Replayed', 'true');
      reply.status(HttpStatus.OK).send({
        data: result.adjustment,
        meta: { isReplay: true },
      });
      return;
    }

    reply.status(HttpStatus.CREATED).send({
      data: result.adjustment,
    });
  }

  /**
   * GET /api/v1/admin/shipments/:shipmentId/cost-adjustments
   * Keyset paginated history of shipment cost adjustments.
   * Access: S:finance.view
   * Conforms to API SPECIFICATION.md § 11.2.
   */
  @Get(':shipmentId/cost-adjustments')
  @RequirePermissions('finance.view')
  async listCostAdjustments(
    @Param('shipmentId') rawShipmentId: string,
    @Query() rawQuery: Record<string, unknown>,
    @Req() req: AuthenticatedStaffRequest,
    @Res() reply: FastifyReply,
  ): Promise<void> {
    const shipmentId = this.validator.validateShipmentId(rawShipmentId);
    const query = this.validator.validateAdjustmentListQuery(rawQuery ?? {});

    const page = await this.adjustmentService.listCostAdjustments(
      shipmentId,
      query,
      req.staffAuthority!,
    );

    reply.status(HttpStatus.OK).send(page);
  }
}
