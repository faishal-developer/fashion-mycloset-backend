import {
  Controller,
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
import { InventoryService } from './inventory.service.js';
import { InventoryValidatorService } from './inventory-validator.service.js';
import type { StockMovementView } from './inventory.types.js';

@Controller('admin/stock-movements')
@UseGuards(StaffAuthGuard)
export class StockMovementAdminController {
  constructor(
    private readonly inventoryService: InventoryService,
    private readonly validator: InventoryValidatorService,
  ) {}

  /**
   * POST /api/v1/admin/stock-movements/:movementId/reversal
   * Reverses a previous 'receive' or 'adjust' movement, restoring balances and valuation.
   * Conforms to API SPECIFICATION.md § 11.4 and task-backlog.md#inv-003.
   */
  @Post(':movementId/reversal')
  @RequirePermissions('inventory.manage')
  @HttpCode(HttpStatus.CREATED)
  async reverseMovement(
    @Param('movementId') rawMovementId: string,
    @Body() rawBody: unknown,
    @Headers('idempotency-key') idempotencyKey: string | undefined,
    @Req() req: AuthenticatedStaffRequest,
    @Res({ passthrough: true }) res: FastifyReply,
  ): Promise<{ data: StockMovementView }> {
    res.header('Cache-Control', 'private, no-store');

    const movementId = this.validator.validateMovementId(rawMovementId);
    const input = this.validator.validateReversalInput(rawBody);

    const { movement, etag } = await this.inventoryService.reverseStockMovement(
      movementId,
      input,
      idempotencyKey,
      req.staffAuthority!,
      req.user?.id,
    );

    res.header('ETag', etag);
    return { data: movement };
  }
}
