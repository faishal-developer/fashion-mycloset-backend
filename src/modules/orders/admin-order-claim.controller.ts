import {
  Controller,
  Post,
  Param,
  Body,
  Req,
  UseGuards,
  HttpCode,
  HttpStatus,
} from '@nestjs/common';
import {
  StaffAuthGuard,
  type AuthenticatedStaffRequest,
} from '../identity/guards/staff-auth.guard.js';
import { RequirePermissions } from '../identity/decorators/require-permissions.decorator.js';
import { OrderClaimService } from './order-claim.service.js';
import { OrderClaimValidatorService } from './order-claim-validator.service.js';
import type { CustomerOrderDetail } from './orders.types.js';

@Controller('admin/customers')
@UseGuards(StaffAuthGuard)
export class AdminOrderClaimController {
  constructor(
    private readonly orderClaimService: OrderClaimService,
    private readonly validator: OrderClaimValidatorService,
  ) {}

  /**
   * POST /api/v1/admin/customers/:customerId/order-claims
   * Staff-assisted claim for customer support workflows with audited review.
   * Access: S:customers.manage.
   * Conforms to API SPECIFICATION.md § 12.1.
   */
  @Post(':customerId/order-claims')
  @RequirePermissions('customers.manage')
  @HttpCode(HttpStatus.OK)
  async claimOrderWithSupport(
    @Param('customerId') customerId: string,
    @Body() rawBody: unknown,
    @Req() req: AuthenticatedStaffRequest,
  ): Promise<{ data: CustomerOrderDetail }> {
    const input = this.validator.validateSupportOrderClaimInput(rawBody);
    const orderDetail =
      await this.orderClaimService.claimOrderWithSupportReview(
        req.staffAuthority!,
        customerId,
        input,
      );
    return { data: orderDetail };
  }
}
