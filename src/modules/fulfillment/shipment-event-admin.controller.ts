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
import { ShipmentEventService } from './shipment-event.service.js';
import { ShipmentEventValidatorService } from './shipment-event-validator.service.js';
import { DomainException } from '../platform/errors/domain-exception.js';
import { DOMAIN_ERROR_CODES } from '../platform/errors/error-catalog.js';

@Controller('admin/shipments')
@UseGuards(StaffAuthGuard)
export class ShipmentEventAdminController {
  constructor(
    private readonly eventService: ShipmentEventService,
    private readonly validator: ShipmentEventValidatorService,
  ) {}

  /**
   * POST /api/v1/admin/shipments/:shipmentId/events
   * Appends an immutable milestone event (dispatch, delivery, failure, return).
   * Freezes unitCost and consumes stock on 'shipped'.
   * Access: S:delivery.manage, M, K
   * Conforms to API SPECIFICATION.md § 11.2.
   */
  @Post(':shipmentId/events')
  @RequirePermissions('delivery.manage')
  async recordShipmentEvent(
    @Param('shipmentId') rawShipmentId: string,
    @Headers('if-match') rawIfMatch: string | undefined,
    @Headers('idempotency-key') rawIdempotencyKey: string | undefined,
    @Body() rawBody: unknown,
    @Req() req: AuthenticatedStaffRequest,
    @Res() reply: FastifyReply,
  ): Promise<void> {
    const shipmentId = this.validator.validateShipmentId(rawShipmentId);
    const ifMatch = this.validator.validateIfMatch(rawIfMatch);

    if (
      !rawIdempotencyKey ||
      typeof rawIdempotencyKey !== 'string' ||
      rawIdempotencyKey.trim() === ''
    ) {
      throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
        message: 'Idempotency-Key header is required.',
        details: [
          {
            field: 'idempotency-key',
            code: 'IDEMPOTENCY_KEY_REQUIRED',
            message: 'Idempotency key header is required for event recording.',
          },
        ],
      });
    }
    const idempotencyKey = rawIdempotencyKey.trim();

    const input = this.validator.validateShipmentEventInput(rawBody);

    const result = await this.eventService.recordShipmentEvent(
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
        data: result.event,
        meta: { isReplay: true },
      });
      return;
    }

    reply.status(HttpStatus.CREATED).send({
      data: result.event,
    });
  }

  /**
   * GET /api/v1/admin/shipments/:shipmentId/events
   * Keyset paginated timeline of shipment events.
   * Access: S:delivery.view
   */
  @Get(':shipmentId/events')
  @RequirePermissions('delivery.view')
  async listShipmentEvents(
    @Param('shipmentId') rawShipmentId: string,
    @Query() rawQuery: Record<string, unknown>,
    @Req() req: AuthenticatedStaffRequest,
    @Res() reply: FastifyReply,
  ): Promise<void> {
    const shipmentId = this.validator.validateShipmentId(rawShipmentId);
    const query = this.validator.validateEventListQuery(rawQuery ?? {});

    const page = await this.eventService.listShipmentEvents(
      shipmentId,
      query,
      req.staffAuthority!,
    );

    reply.status(HttpStatus.OK).send(page);
  }
}
