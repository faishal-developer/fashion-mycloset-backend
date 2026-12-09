import {
  Controller,
  Get,
  Post,
  Put,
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
import { SettlementsService } from './settlements.service.js';
import { SettlementsValidatorService } from './settlements-validator.service.js';

@Controller('admin/settlements')
@UseGuards(StaffAuthGuard)
export class SettlementsAdminController {
  constructor(
    private readonly settlementsService: SettlementsService,
    private readonly validator: SettlementsValidatorService,
  ) {}

  /**
   * GET /api/v1/admin/settlements
   * Reads keyset cursor-paginated list of courier remittance settlements.
   * Access: S:finance.view
   * Conforms to API SPECIFICATION.md § 13.2.
   */
  @Get()
  @RequirePermissions('finance.view')
  async listSettlements(
    @Query() rawQuery: Record<string, unknown>,
    @Res() reply: FastifyReply,
  ): Promise<void> {
    const query = this.validator.validateListQuery(rawQuery);
    const result = await this.settlementsService.listSettlements(query);
    reply.status(HttpStatus.OK).send(result);
  }

  /**
   * POST /api/v1/admin/settlements
   * Creates a new settlement remittance header with immutable source amounts.
   * Access: S:finance.create, K
   * Conforms to API SPECIFICATION.md § 13.2 and BACKEND-DECISIONS.md § 1.
   */
  @Post()
  @RequirePermissions('finance.create')
  async createSettlement(
    @Body() rawBody: unknown,
    @Headers('idempotency-key') rawIdempotencyKey: string | undefined,
    @Req() req: AuthenticatedStaffRequest,
    @Res() reply: FastifyReply,
  ): Promise<void> {
    const input = this.validator.validateSettlementInput(rawBody);
    const idempotencyKey = rawIdempotencyKey
      ? rawIdempotencyKey.trim()
      : undefined;

    const result = await this.settlementsService.createSettlement(
      input,
      idempotencyKey,
      req.staffAuthority,
    );

    reply.header('ETag', result.settlementETag);
    if (result.isReplay) {
      reply.header('Idempotency-Replayed', 'true');
    }

    reply.status(HttpStatus.CREATED).send(result.settlementView);
  }

  /**
   * GET /api/v1/admin/settlements/:settlementId
   * Retrieves single settlement detail with line allocations and unmatched totals.
   * Access: S:finance.view
   * Conforms to API SPECIFICATION.md § 13.2.
   */
  @Get(':settlementId')
  @RequirePermissions('finance.view')
  async getSettlement(
    @Param('settlementId') rawSettlementId: string,
    @Res() reply: FastifyReply,
  ): Promise<void> {
    const settlementId = this.validator.validateSettlementId(rawSettlementId);
    const result =
      await this.settlementsService.getSettlementById(settlementId);

    reply.header('ETag', result.settlementETag);
    reply.status(HttpStatus.OK).send(result.settlementView);
  }

  /**
   * PUT /api/v1/admin/settlements/:settlementId/allocations
   * Replaces line allocations for a settlement under If-Match ETag.
   * Access: S:finance.manage, M
   * Conforms to API SPECIFICATION.md § 13.2 and BACKEND-DECISIONS.md § 1.
   */
  @Put(':settlementId/allocations')
  @RequirePermissions('finance.manage')
  async replaceAllocations(
    @Param('settlementId') rawSettlementId: string,
    @Headers('if-match') rawIfMatch: string | undefined,
    @Body() rawBody: unknown,
    @Req() req: AuthenticatedStaffRequest,
    @Res() reply: FastifyReply,
  ): Promise<void> {
    const settlementId = this.validator.validateSettlementId(rawSettlementId);
    const ifMatch = this.validator.validateIfMatch(rawIfMatch);
    const input = this.validator.validateReplaceAllocationsInput(rawBody);

    const result = await this.settlementsService.replaceAllocations(
      settlementId,
      ifMatch,
      input,
      req.staffAuthority!,
    );

    reply.header('ETag', result.settlementETag);
    reply.status(HttpStatus.OK).send(result.settlementView);
  }
}
