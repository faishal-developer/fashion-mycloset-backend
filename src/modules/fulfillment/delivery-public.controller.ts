import {
  Controller,
  Get,
  Post,
  Query,
  Body,
  Res,
  HttpCode,
  HttpStatus,
} from '@nestjs/common';
import type { FastifyReply } from 'fastify';
import type { Page } from '../platform/pagination/cursor.types.js';
import { DELIVERY_CONSTANTS } from './delivery.constants.js';
import { DeliveryService } from './delivery.service.js';
import { DeliveryValidatorService } from './delivery-validator.service.js';
import type { District, Area, DeliveryOption } from './delivery.types.js';

@Controller('delivery')
export class DeliveryPublicController {
  constructor(
    private readonly deliveryService: DeliveryService,
    private readonly validator: DeliveryValidatorService,
  ) {}

  /**
   * GET /delivery/districts
   * Approved delivery dictionary of Bangladesh administrative districts.
   * Conforms to API SPECIFICATION.md § 4.1 (Cache profile C86400).
   */
  @Get('districts')
  @HttpCode(HttpStatus.OK)
  getDistricts(
    @Query('locale') locale: string | undefined,
    @Res({ passthrough: true }) res: FastifyReply,
  ): District[] {
    res.header('Cache-Control', DELIVERY_CONSTANTS.CACHE_CONTROL_C86400);

    const validLocale: 'en' | 'bn' = locale === 'bn' ? 'bn' : 'en';
    return this.deliveryService.getDistricts(validLocale);
  }

  /**
   * GET /delivery/areas
   * Paginated areas for an approved district with deliveryAvailable indicator.
   * Conforms to API SPECIFICATION.md § 4.1 (Cache profile C86400).
   */
  @Get('areas')
  @HttpCode(HttpStatus.OK)
  async getAreas(
    @Query() rawQuery: unknown,
    @Res({ passthrough: true }) res: FastifyReply,
  ): Promise<Page<Area>> {
    res.header('Cache-Control', DELIVERY_CONSTANTS.CACHE_CONTROL_C86400);

    const query = this.validator.validateDeliveryAreaQuery(rawQuery);
    return await this.deliveryService.getAreas(query);
  }

  /**
   * POST /delivery/options
   * Discovers eligible delivery methods and computes estimated amounts.
   * Conforms to API SPECIFICATION.md § 4.1 (Cache profile N; no-store; zero reservations).
   */
  @Post('options')
  @HttpCode(HttpStatus.OK)
  async getDeliveryOptions(
    @Body() rawBody: unknown,
    @Res({ passthrough: true }) res: FastifyReply,
  ): Promise<DeliveryOption[]> {
    res.header('Cache-Control', DELIVERY_CONSTANTS.CACHE_CONTROL_NO_STORE);

    const input = this.validator.validateDeliveryOptionsInput(rawBody);
    return await this.deliveryService.discoverDeliveryOptions(input);
  }
}
