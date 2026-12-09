import {
  Controller,
  Get,
  Put,
  Delete,
  Param,
  Body,
  Query,
  Req,
  HttpCode,
  HttpStatus,
} from '@nestjs/common';
import type { FastifyRequest } from 'fastify';
import { DomainException } from '../platform/errors/domain-exception.js';
import { DOMAIN_ERROR_CODES } from '../platform/errors/error-catalog.js';
import { RestockSubscriptionsService } from './restock-subscriptions.service.js';
import { EngagementService } from './engagement.service.js';
import { EngagementValidatorService } from './engagement-validator.service.js';
import type {
  CustomerCallerEngagementContext,
  RestockSubscriptionPage,
  RestockSubscriptionView,
} from './engagement.types.js';

@Controller('me/restock-subscriptions')
export class RestockSubscriptionsController {
  constructor(
    private readonly restockService: RestockSubscriptionsService,
    private readonly engagementService: EngagementService,
    private readonly validator: EngagementValidatorService,
  ) {}

  private requireCustomer(caller: unknown): CustomerCallerEngagementContext {
    const c = caller as CustomerCallerEngagementContext;
    if (!c || c.type !== 'customer' || !c.customerProfileId) {
      throw new DomainException(DOMAIN_ERROR_CODES.AUTH_REQUIRED, {
        message: 'Authentication required: customer access only',
      });
    }
    return c;
  }

  /**
   * GET /api/v1/me/restock-subscriptions
   * Access: Customer (C)
   * Lists customer's own back-in-stock subscriptions with cursor pagination.
   * Contact ciphertext and raw contact values are strictly omitted.
   */
  @Get()
  @HttpCode(HttpStatus.OK)
  async listOwnSubscriptions(
    @Query() rawQuery: unknown,
    @Req() req: FastifyRequest,
  ): Promise<RestockSubscriptionPage> {
    const validatedQuery =
      this.validator.validateRestockSubscriptionListQuery(rawQuery);
    const caller = await this.engagementService.resolveCallerContext(req);
    const customerCaller = this.requireCustomer(caller);

    return this.restockService.listCustomerSubscriptions(
      customerCaller,
      validatedQuery,
    );
  }

  /**
   * PUT /api/v1/me/restock-subscriptions/:variantId
   * Access: Customer (C)
   * Subscribes customer to restock alerts for the variant with affirmative consent.
   * Matches verified contact for chosen channel.
   */
  @Put(':variantId')
  @HttpCode(HttpStatus.OK)
  async subscribe(
    @Param('variantId') rawVariantId: string,
    @Body() rawBody: unknown,
    @Req() req: FastifyRequest,
  ): Promise<RestockSubscriptionView> {
    const variantId = this.validator.validateVariantId(rawVariantId);
    const validatedInput =
      this.validator.validateRestockSubscribeInput(rawBody);
    const caller = await this.engagementService.resolveCallerContext(req);
    const customerCaller = this.requireCustomer(caller);

    return this.restockService.subscribe(
      customerCaller,
      variantId,
      validatedInput,
    );
  }

  /**
   * DELETE /api/v1/me/restock-subscriptions/:variantId
   * Access: Customer (C)
   * Unsubscribes / withdraws consent for restock alerts on the variant.
   */
  @Delete(':variantId')
  @HttpCode(HttpStatus.NO_CONTENT)
  async unsubscribe(
    @Param('variantId') rawVariantId: string,
    @Req() req: FastifyRequest,
  ): Promise<void> {
    const variantId = this.validator.validateVariantId(rawVariantId);
    const caller = await this.engagementService.resolveCallerContext(req);
    const customerCaller = this.requireCustomer(caller);

    await this.restockService.unsubscribe(customerCaller, variantId);
  }
}
