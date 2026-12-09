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
import { DomainException } from '../platform/errors/domain-exception.js';
import { DOMAIN_ERROR_CODES } from '../platform/errors/error-catalog.js';
import { DELIVERY_CONSTANTS } from './delivery.constants.js';
import { DeliveryService } from './delivery.service.js';
import { DeliveryValidatorService } from './delivery-validator.service.js';
import type { DeliveryZoneView, DeliveryRateView } from './delivery.types.js';

const UUID_REGEX =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

@Controller('admin')
@UseGuards(StaffAuthGuard)
export class DeliveryAdminController {
  constructor(
    private readonly deliveryService: DeliveryService,
    private readonly validator: DeliveryValidatorService,
  ) {}

  private assertValidUUID(id: string, fieldName: string): void {
    if (!id || typeof id !== 'string' || !UUID_REGEX.test(id)) {
      throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
        message: `${fieldName} must be a valid UUID`,
        details: [
          {
            field: fieldName,
            code: 'INVALID_UUID',
            message: 'Invalid UUID format',
          },
        ],
      });
    }
  }

  /**
   * GET /admin/delivery-zones
   * Retrieves paginated delivery zones with rate summaries.
   * Conforms to API SPECIFICATION.md § 8.4 (Permission: delivery.view).
   */
  @Get('delivery-zones')
  @RequirePermissions('delivery.view')
  @HttpCode(HttpStatus.OK)
  async listDeliveryZones(
    @Query() rawQuery: unknown,
    @Res({ passthrough: true }) res: FastifyReply,
  ): Promise<Page<DeliveryZoneView>> {
    res.header('Cache-Control', DELIVERY_CONSTANTS.CACHE_CONTROL_NO_STORE);

    const query = this.validator.validateDeliveryZoneQuery(rawQuery);
    return await this.deliveryService.listDeliveryZones(query);
  }

  /**
   * POST /admin/delivery-zones
   * Creates a new delivery zone with allowlisted area rules.
   * Conforms to API SPECIFICATION.md § 8.4 (Permission: delivery.create).
   */
  @Post('delivery-zones')
  @RequirePermissions('delivery.create')
  @HttpCode(HttpStatus.CREATED)
  async createDeliveryZone(
    @Body() rawBody: unknown,
    @Req() req: AuthenticatedStaffRequest,
    @Res({ passthrough: true }) res: FastifyReply,
  ): Promise<DeliveryZoneView> {
    res.header('Cache-Control', DELIVERY_CONSTANTS.CACHE_CONTROL_NO_STORE);

    const input = this.validator.validateDeliveryZoneInput(rawBody);
    const { zone, etag } = await this.deliveryService.createDeliveryZone(
      input,
      req.staffAuthority!,
    );
    res.header('ETag', etag);
    return zone;
  }

  /**
   * GET /admin/delivery-zones/:zoneId
   * Retrieves a single delivery zone by UUID with ETag.
   * Conforms to API SPECIFICATION.md § 8.4 (Permission: delivery.view).
   */
  @Get('delivery-zones/:zoneId')
  @RequirePermissions('delivery.view')
  @HttpCode(HttpStatus.OK)
  async getDeliveryZoneById(
    @Param('zoneId') zoneId: string,
    @Res({ passthrough: true }) res: FastifyReply,
  ): Promise<DeliveryZoneView> {
    res.header('Cache-Control', DELIVERY_CONSTANTS.CACHE_CONTROL_NO_STORE);
    this.assertValidUUID(zoneId, 'zoneId');

    const { zone, etag } =
      await this.deliveryService.getDeliveryZoneById(zoneId);
    res.header('ETag', etag);
    return zone;
  }

  /**
   * PATCH /admin/delivery-zones/:zoneId
   * Updates an existing delivery zone guarded by If-Match header.
   * Conforms to API SPECIFICATION.md § 8.4 (Permission: delivery.edit).
   */
  @Patch('delivery-zones/:zoneId')
  @RequirePermissions('delivery.edit')
  @HttpCode(HttpStatus.OK)
  async updateDeliveryZone(
    @Param('zoneId') zoneId: string,
    @Body() rawBody: unknown,
    @Headers('if-match') ifMatch: string | undefined,
    @Req() req: AuthenticatedStaffRequest,
    @Res({ passthrough: true }) res: FastifyReply,
  ): Promise<DeliveryZoneView> {
    res.header('Cache-Control', DELIVERY_CONSTANTS.CACHE_CONTROL_NO_STORE);
    this.assertValidUUID(zoneId, 'zoneId');

    const input = this.validator.validateDeliveryZonePatchInput(rawBody);
    const { zone, etag } = await this.deliveryService.updateDeliveryZone(
      zoneId,
      input,
      ifMatch,
      req.staffAuthority!,
    );
    res.header('ETag', etag);
    return zone;
  }

  /**
   * POST /admin/delivery-zones/:zoneId/rates
   * Creates a delivery rate for a delivery zone, validating method uniqueness.
   * Conforms to API SPECIFICATION.md § 8.4 (Permission: delivery.edit).
   */
  @Post('delivery-zones/:zoneId/rates')
  @RequirePermissions('delivery.edit')
  @HttpCode(HttpStatus.CREATED)
  async createDeliveryRate(
    @Param('zoneId') zoneId: string,
    @Body() rawBody: unknown,
    @Headers('if-match') zoneIfMatch: string | undefined,
    @Req() req: AuthenticatedStaffRequest,
    @Res({ passthrough: true }) res: FastifyReply,
  ): Promise<DeliveryRateView> {
    res.header('Cache-Control', DELIVERY_CONSTANTS.CACHE_CONTROL_NO_STORE);
    this.assertValidUUID(zoneId, 'zoneId');

    const input = this.validator.validateDeliveryRateInput(rawBody);
    const { rate, etag } = await this.deliveryService.createDeliveryRate(
      zoneId,
      input,
      zoneIfMatch,
      req.staffAuthority!,
    );
    res.header('ETag', etag);
    return rate;
  }

  /**
   * PATCH /admin/delivery-rates/:rateId
   * Updates an existing delivery rate guarded by If-Match header.
   * Conforms to API SPECIFICATION.md § 8.4 (Permission: delivery.edit).
   */
  @Patch('delivery-rates/:rateId')
  @RequirePermissions('delivery.edit')
  @HttpCode(HttpStatus.OK)
  async updateDeliveryRate(
    @Param('rateId') rateId: string,
    @Body() rawBody: unknown,
    @Headers('if-match') ifMatch: string | undefined,
    @Req() req: AuthenticatedStaffRequest,
    @Res({ passthrough: true }) res: FastifyReply,
  ): Promise<DeliveryRateView> {
    res.header('Cache-Control', DELIVERY_CONSTANTS.CACHE_CONTROL_NO_STORE);
    this.assertValidUUID(rateId, 'rateId');

    const input = this.validator.validateDeliveryRatePatchInput(rawBody);
    const { rate, etag } = await this.deliveryService.updateDeliveryRate(
      rateId,
      input,
      ifMatch,
      req.staffAuthority!,
    );
    res.header('ETag', etag);
    return rate;
  }
}
