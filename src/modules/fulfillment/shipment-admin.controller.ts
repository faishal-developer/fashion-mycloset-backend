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
import { ShipmentBookingService } from './shipment-booking.service.js';
import { ShipmentValidatorService } from './shipment-validator.service.js';
import type { ShipmentView } from './shipment.types.js';
import type { Page } from '../platform/pagination/cursor.types.js';

@Controller('admin')
@UseGuards(StaffAuthGuard)
export class ShipmentAdminController {
  constructor(
    private readonly bookingService: ShipmentBookingService,
    private readonly validator: ShipmentValidatorService,
  ) {}

  /**
   * POST /api/v1/admin/orders/:orderId/shipments
   * Books manual shipment consignment under parent order ETag and idempotency key.
   * Access: S:delivery.create, M, K
   * Conforms to API SPECIFICATION.md § 11.1.
   */
  @Post('orders/:orderId/shipments')
  @RequirePermissions('delivery.create')
  async bookShipment(
    @Param('orderId') rawOrderId: string,
    @Headers('if-match') rawIfMatch: string | undefined,
    @Headers('idempotency-key') rawIdempotencyKey: string | undefined,
    @Body() rawBody: unknown,
    @Req() req: AuthenticatedStaffRequest,
    @Res() reply: FastifyReply,
  ): Promise<void> {
    const orderId = this.validator.validateOrderId(rawOrderId);
    const ifMatch = this.validator.validateIfMatch(rawIfMatch);
    const input = this.validator.validateShipmentInput(
      rawBody,
      rawIdempotencyKey,
    );

    const idempotencyKey = rawIdempotencyKey!.trim();
    const staffAuthority = req.staffAuthority!;

    const result = await this.bookingService.bookShipment(
      orderId,
      ifMatch,
      idempotencyKey,
      input,
      staffAuthority,
    );

    reply.header('ETag', result.etag);
    if (result.isReplay) {
      reply.header('Idempotency-Replayed', 'true');
      reply.status(HttpStatus.OK).send({ data: result.shipment });
      return;
    }

    reply.status(HttpStatus.CREATED).send({ data: result.shipment });
  }

  /**
   * GET /api/v1/admin/shipments
   * Paginated list of shipments with keyset cursor and filters.
   * Access: S:delivery.view
   * Conforms to API SPECIFICATION.md § 11.1.
   */
  @Get('shipments')
  @RequirePermissions('delivery.view')
  @HttpCode(HttpStatus.OK)
  async getShipments(
    @Query() rawQuery: unknown,
    @Req() req: AuthenticatedStaffRequest,
  ): Promise<Page<ShipmentView>> {
    const query = this.validator.validateShipmentListQuery(rawQuery);
    return this.bookingService.getShipments(query, req.staffAuthority!);
  }

  /**
   * GET /api/v1/admin/shipments/:shipmentId
   * Retrieves single shipment view with financial component allocations and ETag.
   * Access: S:delivery.view
   * Conforms to API SPECIFICATION.md § 11.1.
   */
  @Get('shipments/:shipmentId')
  @RequirePermissions('delivery.view')
  async getShipmentById(
    @Param('shipmentId') rawShipmentId: string,
    @Req() req: AuthenticatedStaffRequest,
    @Res() reply: FastifyReply,
  ): Promise<void> {
    const shipmentId = this.validator.validateShipmentId(rawShipmentId);
    const result = await this.bookingService.getShipmentById(
      shipmentId,
      req.staffAuthority!,
    );

    reply.header('ETag', result.etag);
    reply.status(HttpStatus.OK).send({ data: result.shipment });
  }

  /**
   * PATCH /api/v1/admin/shipments/:shipmentId
   * Modifies manual shipment metadata (courier, merchantAccount, trackingNumber, pre-dispatch deliveryCostMinor).
   * Access: S:delivery.edit (and S:finance.manage if deliveryCostMinor is updated), M
   * Conforms to API SPECIFICATION.md § 11.1.
   */
  @Patch('shipments/:shipmentId')
  @RequirePermissions('delivery.edit')
  async patchShipment(
    @Param('shipmentId') rawShipmentId: string,
    @Headers('if-match') rawIfMatch: string | undefined,
    @Body() rawBody: unknown,
    @Req() req: AuthenticatedStaffRequest,
    @Res() reply: FastifyReply,
  ): Promise<void> {
    const shipmentId = this.validator.validateShipmentId(rawShipmentId);
    const ifMatch = this.validator.validateIfMatch(rawIfMatch);
    const patch = this.validator.validateShipmentPatch(rawBody);

    const result = await this.bookingService.patchShipment(
      shipmentId,
      ifMatch,
      patch,
      req.staffAuthority!,
    );

    reply.header('ETag', result.etag);
    reply.status(HttpStatus.OK).send({ data: result.shipment });
  }
}
