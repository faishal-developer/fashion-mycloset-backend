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
  HttpCode,
  HttpStatus,
} from '@nestjs/common';
import type { FastifyReply } from 'fastify';
import {
  StaffAuthGuard,
  type AuthenticatedStaffRequest,
} from '../guards/staff-auth.guard.js';
import { RequirePermissions } from '../decorators/require-permissions.decorator.js';
import type { Page } from '../../platform/pagination/cursor.types.js';
import { AdminCustomerService } from './admin-customer.service.js';
import {
  validateAdminCustomerQueryInput,
  validateAdminCustomerStatusInput,
  type AdminCustomerResponse,
} from './admin-customer.dto.js';

@Controller('admin/customers')
@UseGuards(StaffAuthGuard)
export class AdminCustomerController {
  constructor(private readonly adminCustomerService: AdminCustomerService) {}

  /**
   * GET /api/v1/admin/customers
   * Lists customers with search, status filters, and keyset cursor pagination.
   * Conforms to API SPECIFICATION.md § 12.1.
   */
  @Get()
  @RequirePermissions('customers.view')
  @HttpCode(HttpStatus.OK)
  async listCustomers(
    @Query() query: Record<string, unknown>,
    @Req() req: AuthenticatedStaffRequest,
  ): Promise<Page<AdminCustomerResponse>> {
    const validatedQuery = validateAdminCustomerQueryInput(query);
    const actorScope = req.staffAuthority?.staffId ?? 'admin';
    return await this.adminCustomerService.listCustomers(
      validatedQuery,
      actorScope,
    );
  }

  /**
   * GET /api/v1/admin/customers/:customerId
   * Retrieves single customer by profile ID with bounded order summary.
   * Conforms to API SPECIFICATION.md § 12.1.
   */
  @Get(':customerId')
  @RequirePermissions('customers.view')
  @HttpCode(HttpStatus.OK)
  async getCustomer(
    @Param('customerId') customerId: string,
    @Res({ passthrough: true }) res: FastifyReply,
  ): Promise<{ data: AdminCustomerResponse }> {
    const { customer, etag } =
      await this.adminCustomerService.getCustomer(customerId);
    res.header('ETag', etag);
    return { data: customer };
  }

  /**
   * POST /api/v1/admin/customers/:customerId/status
   * Updates customer account status under staff governance rules and concurrency guard.
   * Conforms to API SPECIFICATION.md § 12.1.
   */
  @Post(':customerId/status')
  @RequirePermissions('customers.manage')
  @HttpCode(HttpStatus.OK)
  async updateStatus(
    @Param('customerId') customerId: string,
    @Body() body: unknown,
    @Headers('if-match') ifMatchHeader: string | undefined,
    @Req() req: AuthenticatedStaffRequest,
    @Res({ passthrough: true }) res: FastifyReply,
  ): Promise<{ data: AdminCustomerResponse }> {
    const validatedInput = validateAdminCustomerStatusInput(body);
    const actorUserId = req.user?.id ?? req.staffAuthority!.userId;
    const { customer, etag } =
      await this.adminCustomerService.updateCustomerStatus(
        customerId,
        validatedInput,
        req.staffAuthority!,
        actorUserId,
        ifMatchHeader,
      );
    res.header('ETag', etag);
    return { data: customer };
  }
}
