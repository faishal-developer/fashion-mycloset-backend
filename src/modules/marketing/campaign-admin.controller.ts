import {
  Controller,
  Get,
  Post,
  Patch,
  Put,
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
import { DomainException } from '../platform/errors/domain-exception.js';
import { DOMAIN_ERROR_CODES } from '../platform/errors/error-catalog.js';
import type { Page } from '../platform/pagination/cursor.types.js';
import { CampaignService } from './campaign.service.js';
import { CampaignValidatorService } from './campaign-validator.service.js';
import { UUID_REGEX } from './campaign.constants.js';
import type { CampaignView } from './campaign.types.js';

@Controller('admin/campaigns')
@UseGuards(StaffAuthGuard)
export class CampaignAdminController {
  constructor(
    private readonly campaignService: CampaignService,
    private readonly validator: CampaignValidatorService,
  ) {}

  /**
   * GET /api/v1/admin/campaigns
   * List campaigns with cursor pagination, optional status, and q search text.
   * Budget is visible only with finance permission.
   * Conforms to API SPECIFICATION.md § 9.1.
   */
  @Get()
  @RequirePermissions('campaigns.view')
  @HttpCode(HttpStatus.OK)
  async listCampaigns(
    @Query() rawQuery: Record<string, unknown>,
    @Req() req: AuthenticatedStaffRequest,
    @Res({ passthrough: true }) res: FastifyReply,
  ): Promise<Page<CampaignView>> {
    res.header('Cache-Control', 'private, no-store');
    const query = this.validator.validateCampaignQuery(rawQuery);
    return await this.campaignService.listCampaigns(query, req.staffAuthority!);
  }

  /**
   * POST /api/v1/admin/campaigns
   * Create a new campaign with unique publicCode and default settings.
   * Conforms to API SPECIFICATION.md § 9.1.
   */
  @Post()
  @RequirePermissions('campaigns.create')
  @HttpCode(HttpStatus.CREATED)
  async createCampaign(
    @Body() rawBody: unknown,
    @Req() req: AuthenticatedStaffRequest,
    @Res({ passthrough: true }) res: FastifyReply,
  ): Promise<CampaignView> {
    res.header('Cache-Control', 'private, no-store');
    const input = this.validator.validateCampaignInput(rawBody);
    const { campaign, etag } = await this.campaignService.createCampaign(
      input,
      req.staffAuthority!,
    );
    res.header('ETag', etag);
    return campaign;
  }

  /**
   * GET /api/v1/admin/campaigns/:campaignId
   * Retrieve campaign by ID with strong ETag and targets.
   * Conforms to API SPECIFICATION.md § 9.1.
   */
  @Get(':campaignId')
  @RequirePermissions('campaigns.view')
  @HttpCode(HttpStatus.OK)
  async getCampaignById(
    @Param('campaignId') campaignId: string,
    @Req() req: AuthenticatedStaffRequest,
    @Res({ passthrough: true }) res: FastifyReply,
  ): Promise<CampaignView> {
    this.assertValidUuid(campaignId, 'campaignId');
    res.header('Cache-Control', 'private, no-store');
    const { campaign, etag } = await this.campaignService.getCampaignById(
      campaignId,
      req.staffAuthority!,
    );
    res.header('ETag', etag);
    return campaign;
  }

  /**
   * PATCH /api/v1/admin/campaigns/:campaignId
   * Mutate campaign attributes with strong ETag validation.
   * Conforms to API SPECIFICATION.md § 9.1.
   */
  @Patch(':campaignId')
  @RequirePermissions('campaigns.edit')
  @HttpCode(HttpStatus.OK)
  async updateCampaign(
    @Param('campaignId') campaignId: string,
    @Body() rawBody: unknown,
    @Headers('if-match') ifMatch: string | undefined,
    @Req() req: AuthenticatedStaffRequest,
    @Res({ passthrough: true }) res: FastifyReply,
  ): Promise<CampaignView> {
    this.assertValidUuid(campaignId, 'campaignId');
    res.header('Cache-Control', 'private, no-store');
    const input = this.validator.validateCampaignPatchInput(rawBody);
    const { campaign, etag } = await this.campaignService.updateCampaign(
      campaignId,
      input,
      ifMatch,
      req.staffAuthority!,
    );
    res.header('ETag', etag);
    return campaign;
  }

  /**
   * PUT /api/v1/admin/campaigns/:campaignId/targets
   * Replace all target bindings for a campaign with narrow XOR verification.
   * Conforms to API SPECIFICATION.md § 9.1.
   */
  @Put(':campaignId/targets')
  @RequirePermissions('campaigns.edit')
  @HttpCode(HttpStatus.OK)
  async updateCampaignTargets(
    @Param('campaignId') campaignId: string,
    @Body() rawBody: unknown,
    @Headers('if-match') ifMatch: string | undefined,
    @Req() req: AuthenticatedStaffRequest,
    @Res({ passthrough: true }) res: FastifyReply,
  ): Promise<CampaignView> {
    this.assertValidUuid(campaignId, 'campaignId');
    res.header('Cache-Control', 'private, no-store');
    const input = this.validator.validateCampaignTargetsInput(rawBody);
    const { campaign, etag } = await this.campaignService.updateCampaignTargets(
      campaignId,
      input,
      ifMatch,
      req.staffAuthority!,
    );
    res.header('ETag', etag);
    return campaign;
  }

  private assertValidUuid(id: string, fieldName: string): void {
    if (!id || typeof id !== 'string' || !UUID_REGEX.test(id)) {
      throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
        message: `${fieldName} must be a valid UUID.`,
        details: [
          {
            field: fieldName,
            code: 'INVALID_UUID',
            message: 'Invalid UUID format',
          },
        ],
      });
    }
  }
}
