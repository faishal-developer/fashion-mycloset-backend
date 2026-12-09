import {
  Controller,
  Get,
  Patch,
  Param,
  Body,
  Query,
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
import { EngagementService } from './engagement.service.js';
import { EngagementValidatorService } from './engagement-validator.service.js';
import type {
  AdminProductRequestDetailView,
  AdminProductRequestSummaryView,
  StaffCallerEngagementContext,
} from './engagement.types.js';
import type { Page } from '../platform/pagination/cursor.types.js';

@Controller('admin/product-requests')
@UseGuards(StaffAuthGuard)
export class ProductRequestsAdminController {
  constructor(
    private readonly engagementService: EngagementService,
    private readonly validator: EngagementValidatorService,
  ) {}

  private extractStaffCaller(
    req: AuthenticatedStaffRequest,
  ): StaffCallerEngagementContext {
    return {
      type: 'staff',
      staffId: req.staffAuthority?.staffId ?? req.staffId ?? '',
      userId: req.staffAuthority?.userId ?? req.user?.id ?? '',
      displayName: req.user?.displayName ?? undefined,
    };
  }

  /**
   * GET /api/v1/admin/product-requests
   * Access: S:engagement.view
   * Staff triage stream with cursor pagination and status/category/variant filtering.
   * Strictly omits contact information.
   */
  @Get()
  @RequirePermissions('engagement.view')
  async listProductRequests(
    @Query() rawQuery: unknown,
    @Req() req: AuthenticatedStaffRequest,
  ): Promise<Page<AdminProductRequestSummaryView>> {
    const validatedQuery =
      this.validator.validateAdminProductRequestListQuery(rawQuery);
    const caller = this.extractStaffCaller(req);

    return this.engagementService.listAdminProductRequests(
      validatedQuery,
      caller,
    );
  }

  /**
   * GET /api/v1/admin/product-requests/:requestId
   * Access: S:engagement.view
   * Detail view with decrypted contact information and strong ETag concurrency protection.
   */
  @Get(':requestId')
  @RequirePermissions('engagement.view')
  async getProductRequest(
    @Param('requestId') rawId: string,
    @Headers('if-none-match') ifNoneMatch: string | undefined,
    @Res({ passthrough: true }) reply: FastifyReply,
  ): Promise<AdminProductRequestDetailView | void> {
    const requestId = this.validator.validateProductRequestId(rawId);
    const result =
      await this.engagementService.getAdminProductRequest(requestId);

    if (ifNoneMatch) {
      const cleanIfNoneMatch = ifNoneMatch
        .trim()
        .replace(/^W\//i, '')
        .replace(/^"|"$/g, '');
      const cleanCurrent = result.etag
        .trim()
        .replace(/^W\//i, '')
        .replace(/^"|"$/g, '');
      if (cleanIfNoneMatch === cleanCurrent) {
        reply.status(HttpStatus.NOT_MODIFIED).send();
        return;
      }
    }

    reply.header('etag', result.etag);
    return result.view;
  }

  /**
   * PATCH /api/v1/admin/product-requests/:requestId
   * Access: S:engagement.edit
   * Optimistic concurrency triage (status, assignedStaffId, categoryId, variantId).
   */
  @Patch(':requestId')
  @RequirePermissions('engagement.edit')
  async patchProductRequest(
    @Param('requestId') rawId: string,
    @Body() rawBody: unknown,
    @Headers('if-match') ifMatch: string | undefined,
    @Req() req: AuthenticatedStaffRequest,
    @Res({ passthrough: true }) reply: FastifyReply,
  ): Promise<AdminProductRequestDetailView> {
    const requestId = this.validator.validateProductRequestId(rawId);
    const validatedInput =
      this.validator.validateProductRequestPatchInput(rawBody);
    const caller = this.extractStaffCaller(req);

    const result = await this.engagementService.patchProductRequest(
      requestId,
      validatedInput,
      ifMatch,
      caller,
    );

    reply.header('etag', result.etag);
    return result.view;
  }
}
