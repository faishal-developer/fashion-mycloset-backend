import {
  Controller,
  Get,
  Post,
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
import { ExpensesService } from './expenses.service.js';
import { ExpensesValidatorService } from './expenses-validator.service.js';

@Controller('admin/campaign-spend')
@UseGuards(StaffAuthGuard)
export class CampaignSpendAdminController {
  constructor(
    private readonly expensesService: ExpensesService,
    private readonly validator: ExpensesValidatorService,
  ) {}

  /**
   * GET /api/v1/admin/campaign-spend
   * Reads keyset cursor-paginated list of campaign spend rows.
   * Access: S:finance.view
   * Conforms to API SPECIFICATION.md § 13.2.
   */
  @Get()
  @RequirePermissions('finance.view')
  async listCampaignSpend(
    @Query() rawQuery: Record<string, unknown>,
    @Res() reply: FastifyReply,
  ): Promise<void> {
    const query = this.validator.validateCampaignSpendListQuery(rawQuery);
    const result = await this.expensesService.listCampaignSpend(query);
    reply.status(HttpStatus.OK).send(result);
  }

  /**
   * POST /api/v1/admin/campaign-spend
   * Links a campaign spend row to an existing posted expense.
   * Access: S:finance.create, K
   * Conforms to API SPECIFICATION.md § 13.2.
   */
  @Post()
  @RequirePermissions('finance.create')
  async createCampaignSpend(
    @Body() rawBody: unknown,
    @Headers('idempotency-key') rawIdempotencyKey: string | undefined,
    @Req() req: AuthenticatedStaffRequest,
    @Res() reply: FastifyReply,
  ): Promise<void> {
    const input = this.validator.validateCampaignSpendInput(rawBody);
    const idempotencyKey = rawIdempotencyKey
      ? rawIdempotencyKey.trim()
      : undefined;

    const result = await this.expensesService.createCampaignSpend(
      input,
      req.staffAuthority!,
      idempotencyKey,
    );

    if (result.isReplay) {
      reply.header('Idempotency-Replayed', 'true');
    }

    reply.status(HttpStatus.CREATED).send({
      data: result.campaignSpendView,
      ...result.campaignSpendView,
    });
  }
}
