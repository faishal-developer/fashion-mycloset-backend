import {
  Controller,
  Get,
  Param,
  HttpCode,
  HttpStatus,
  Res,
} from '@nestjs/common';
import type { FastifyReply } from 'fastify';
import { OrderProjectionService } from './order-projection.service.js';
import { OrderProjectionValidatorService } from './order-projection-validator.service.js';
import type { PublicOrderStatus } from './orders.types.js';

@Controller('orders/track')
export class PublicOrderTrackingController {
  constructor(
    private readonly projectionService: OrderProjectionService,
    private readonly validator: OrderProjectionValidatorService,
  ) {}

  /**
   * GET /api/v1/orders/track/:publicNumber
   * Coarse lifecycle tracking endpoint for public lookups.
   * Conforms to API SPECIFICATION.md § 6.1 & § 6.4.
   */
  @Get(':publicNumber')
  @HttpCode(HttpStatus.OK)
  async trackOrder(
    @Param('publicNumber') rawNumber: string,
    @Res({ passthrough: true }) reply: FastifyReply,
  ): Promise<{ data: PublicOrderStatus }> {
    const publicNumber = this.validator.validatePublicNumber(rawNumber);
    const tracking =
      await this.projectionService.getPublicTracking(publicNumber);

    reply.header('Cache-Control', 'public, max-age=60');

    return { data: tracking };
  }
}
