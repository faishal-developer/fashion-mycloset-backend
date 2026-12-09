import {
  Controller,
  Get,
  Post,
  Patch,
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
import type { Page } from '../platform/pagination/cursor.types.js';
import { InventoryService } from './inventory.service.js';
import { InventoryValidatorService } from './inventory-validator.service.js';
import type { StockMovementView, InventoryView } from './inventory.types.js';

@Controller('admin/inventory')
@UseGuards(StaffAuthGuard)
export class InventoryAdminController {
  constructor(
    private readonly inventoryService: InventoryService,
    private readonly validator: InventoryValidatorService,
  ) {}

  /**
   * GET /api/v1/admin/inventory
   * Retrieves paginated list of inventory balances with filters.
   * Conforms to API SPECIFICATION.md § 11.4.
   */
  @Get()
  @RequirePermissions('inventory.view')
  @HttpCode(HttpStatus.OK)
  async listInventory(
    @Query() rawQuery: unknown,
    @Req() req: AuthenticatedStaffRequest,
    @Res({ passthrough: true }) res: FastifyReply,
  ): Promise<Page<InventoryView>> {
    res.header('Cache-Control', 'private, no-store');

    const query = this.validator.validateInventoryListQuery(rawQuery);
    return await this.inventoryService.listInventory(
      query,
      req.staffAuthority!,
    );
  }

  /**
   * GET /api/v1/admin/inventory/low-stock
   * Retrieves paginated list of low-stock or out-of-stock items.
   * Conforms to API SPECIFICATION.md § 11.4.
   */
  @Get('low-stock')
  @RequirePermissions('inventory.view')
  @HttpCode(HttpStatus.OK)
  async getLowStock(
    @Query() rawQuery: unknown,
    @Req() req: AuthenticatedStaffRequest,
    @Res({ passthrough: true }) res: FastifyReply,
  ): Promise<Page<InventoryView>> {
    res.header('Cache-Control', 'private, no-store');

    const query = this.validator.validateLowStockQuery(rawQuery);
    return await this.inventoryService.getLowStockInventory(
      query,
      req.staffAuthority!,
    );
  }

  /**
   * POST /api/v1/admin/inventory/:variantId/receipts
   * Physical stock receive movement into sellable on hand.
   * Conforms to API SPECIFICATION.md § 11.4.
   */
  @Post(':variantId/receipts')
  @RequirePermissions('inventory.manage')
  @HttpCode(HttpStatus.CREATED)
  async receiveStock(
    @Param('variantId') rawVariantId: string,
    @Body() rawBody: unknown,
    @Headers('if-match') ifMatch: string | undefined,
    @Headers('idempotency-key') idempotencyKey: string | undefined,
    @Req() req: AuthenticatedStaffRequest,
    @Res({ passthrough: true }) res: FastifyReply,
  ): Promise<{ data: StockMovementView }> {
    res.header('Cache-Control', 'private, no-store');

    const variantId = this.validator.validateVariantId(rawVariantId);
    const input = this.validator.validateReceiveInput(rawBody);

    const { movement, etag } = await this.inventoryService.receiveStock(
      variantId,
      input,
      idempotencyKey,
      ifMatch,
      req.staffAuthority!,
      req.user?.id,
    );

    res.header('ETag', etag);
    return { data: movement };
  }

  /**
   * POST /api/v1/admin/inventory/:variantId/adjustments
   * Stock adjustment across sellable, quarantine, and damaged buckets.
   * Conforms to API SPECIFICATION.md § 11.4.
   */
  @Post(':variantId/adjustments')
  @RequirePermissions('inventory.manage')
  @HttpCode(HttpStatus.CREATED)
  async adjustStock(
    @Param('variantId') rawVariantId: string,
    @Body() rawBody: unknown,
    @Headers('if-match') ifMatch: string | undefined,
    @Headers('idempotency-key') idempotencyKey: string | undefined,
    @Req() req: AuthenticatedStaffRequest,
    @Res({ passthrough: true }) res: FastifyReply,
  ): Promise<{ data: StockMovementView }> {
    res.header('Cache-Control', 'private, no-store');

    const variantId = this.validator.validateVariantId(rawVariantId);
    const input = this.validator.validateAdjustmentInput(rawBody);

    const { movement, etag } = await this.inventoryService.adjustStock(
      variantId,
      input,
      idempotencyKey,
      ifMatch,
      req.staffAuthority!,
      req.user?.id,
    );

    res.header('ETag', etag);
    return { data: movement };
  }

  /**
   * GET /api/v1/admin/inventory/:variantId
   * Retrieves single variant inventory balance view with ETag.
   * Conforms to API SPECIFICATION.md § 11.4.
   */
  @Get(':variantId')
  @RequirePermissions('inventory.view')
  @HttpCode(HttpStatus.OK)
  async getInventory(
    @Param('variantId') rawVariantId: string,
    @Req() req: AuthenticatedStaffRequest,
    @Res({ passthrough: true }) res: FastifyReply,
  ): Promise<{ data: InventoryView }> {
    res.header('Cache-Control', 'private, no-store');

    const variantId = this.validator.validateVariantId(rawVariantId);
    const { inventory, etag } =
      await this.inventoryService.getInventoryByVariantId(
        variantId,
        req.staffAuthority!,
      );

    res.header('ETag', etag);
    return { data: inventory };
  }

  /**
   * GET /api/v1/admin/inventory/:variantId/movements
   * Retrieves paginated stock movement history for variant.
   * Conforms to API SPECIFICATION.md § 11.4.
   */
  @Get(':variantId/movements')
  @RequirePermissions('inventory.view')
  @HttpCode(HttpStatus.OK)
  async listMovements(
    @Param('variantId') rawVariantId: string,
    @Query() rawQuery: unknown,
    @Req() req: AuthenticatedStaffRequest,
    @Res({ passthrough: true }) res: FastifyReply,
  ): Promise<Page<StockMovementView>> {
    res.header('Cache-Control', 'private, no-store');

    const variantId = this.validator.validateVariantId(rawVariantId);
    const query = this.validator.validateMovementsQuery(rawQuery);

    return await this.inventoryService.listMovements(
      variantId,
      query,
      req.staffAuthority!,
    );
  }

  /**
   * PATCH /api/v1/admin/inventory/:variantId/threshold
   * Updates variant low-stock threshold with ETag concurrency check.
   * Conforms to API SPECIFICATION.md § 11.4.
   */
  @Patch(':variantId/threshold')
  @RequirePermissions('inventory.manage')
  @HttpCode(HttpStatus.OK)
  async updateThreshold(
    @Param('variantId') rawVariantId: string,
    @Body() rawBody: unknown,
    @Headers('if-match') ifMatch: string | undefined,
    @Req() req: AuthenticatedStaffRequest,
    @Res({ passthrough: true }) res: FastifyReply,
  ): Promise<{ data: InventoryView }> {
    res.header('Cache-Control', 'private, no-store');

    const variantId = this.validator.validateVariantId(rawVariantId);
    const input = this.validator.validateThresholdUpdateInput(rawBody);

    const { inventory, etag } =
      await this.inventoryService.updateLowStockThreshold(
        variantId,
        input,
        ifMatch,
        req.staffAuthority!,
      );

    res.header('ETag', etag);
    return { data: inventory };
  }
}
