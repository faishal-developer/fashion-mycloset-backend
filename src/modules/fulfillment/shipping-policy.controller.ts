import {
  Controller,
  Get,
  Put,
  Body,
  Query,
  Req,
  UseGuards,
  HttpCode,
  HttpStatus,
} from '@nestjs/common';
import type { FastifyRequest } from 'fastify';
import { StaffAuthGuard } from '../identity/guards/staff-auth.guard.js';
import { RequirePermissions } from '../identity/decorators/require-permissions.decorator.js';
import { ShippingPolicyService } from './shipping-policy.service.js';
import type {
  UpdateFreeDeliveryPolicyDto,
  ShippingAnalyticsFilterDto,
} from './shipping-policy.dto.js';

@Controller('admin/shipping')
@UseGuards(StaffAuthGuard)
export class ShippingPolicyAdminController {
  constructor(private readonly policyService: ShippingPolicyService) {}

  @Get('free-delivery')
  @RequirePermissions('settings.view')
  @HttpCode(HttpStatus.OK)
  async getPolicy() {
    const data = await this.policyService.getAdminPolicyView();
    return { data };
  }

  @Put('free-delivery')
  @RequirePermissions('settings.edit')
  @HttpCode(HttpStatus.OK)
  async updatePolicy(
    @Body() dto: UpdateFreeDeliveryPolicyDto,
    @Req() req: FastifyRequest,
  ) {
    const staffId = (req as any).staff?.id || (req as any).user?.id;
    const data = await this.policyService.updatePolicy(dto, staffId);
    return { data };
  }

  @Get('analytics')
  @RequirePermissions('reports.view')
  @HttpCode(HttpStatus.OK)
  async getAnalytics(@Query() query: ShippingAnalyticsFilterDto) {
    const data = await this.policyService.getShippingAnalytics(query);
    return { data };
  }
}

@Controller('content/shipping-policy')
export class ShippingPolicyPublicController {
  constructor(private readonly policyService: ShippingPolicyService) {}

  @Get()
  @HttpCode(HttpStatus.OK)
  async getPublicPolicy() {
    const data = await this.policyService.getPublicPolicy();
    return { data };
  }
}

