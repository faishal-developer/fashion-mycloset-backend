import {
  Controller,
  Get,
  Post,
  Patch,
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
import { Ops005Service } from './ops-005.service.js';
import type {
  RetentionCoverage,
  RetentionManifestView,
  RetentionPatch,
  RetentionPolicyView,
  RetentionPreview,
} from './ops-005.types.js';

@Controller('admin/retention')
@UseGuards(StaffAuthGuard)
export class RetentionAdminController {
  constructor(private readonly retentionService: Ops005Service) { }

  /**
   * GET /api/v1/admin/retention/coverage
   * Returns earliest raw date, latest watermark, active holds and eligibility across data classes.
   * Access: S:retention.view
   */
  @Get('coverage')
  @RequirePermissions('retention.view')
  getRetentionCoverage(
    @Query('dataClass') dataClass?: string,
    @Query('from') from?: string,
    @Query('to') to?: string,
  ): { data: RetentionCoverage } {
    const coverage = this.retentionService.getRetentionCoverage(
      dataClass,
      from,
      to,
    );
    return { data: coverage };
  }

  /**
   * GET /api/v1/admin/retention/policies
   * Lists allowlisted retention data classes and their active policies.
   * Access: S:retention.view
   */
  @Get('policies')
  @RequirePermissions('retention.view')
  listPolicies(
    @Query('cursor') cursor?: string,
  ): { data: RetentionPolicyView[]; total: number; nextCursor: string | null } {
    const res = this.retentionService.listPolicies(cursor);
    return {
      data: res.items,
      total: res.total,
      nextCursor: res.nextCursor,
    };
  }

  /**
   * GET /api/v1/admin/retention/policies/:policyId
   * Retrieves single retention policy with current revision and ETag.
   * Access: S:retention.view
   */
  @Get('policies/:policyId')
  @RequirePermissions('retention.view')
  getPolicyById(
    @Param('policyId') policyId: string,
    @Res({ passthrough: true }) reply: FastifyReply,
  ): { data: RetentionPolicyView } {
    const { policy, etag } = this.retentionService.getPolicyById(policyId);
    reply.header('ETag', etag);
    return { data: policy };
  }

  /**
   * POST /api/v1/admin/retention/policies/:policyId/preview
   * Previews affected rows/bytes and prerequisite checks without persisting changes.
   * Access: S:retention.view
   * Status: 200 OK
   */
  @Post('policies/:policyId/preview')
  @RequirePermissions('retention.view')
  @HttpCode(HttpStatus.OK)
  previewPolicy(
    @Param('policyId') policyId: string,
    @Body() patch: RetentionPatch,
  ): { data: RetentionPreview } {
    const preview = this.retentionService.previewPolicy(policyId, patch);
    return { data: preview };
  }

  /**
   * PATCH /api/v1/admin/retention/policies/:policyId
   * Updates retention configuration, enforcing safety floors and protected requirements.
   * Access: S:retention.manage
   */
  @Patch('policies/:policyId')
  @RequirePermissions('retention.manage')
  patchPolicy(
    @Param('policyId') policyId: string,
    @Body() patch: RetentionPatch,
    @Headers('if-match') ifMatch: string | undefined,
    @Req() req: AuthenticatedStaffRequest,
    @Res({ passthrough: true }) reply: FastifyReply,
  ): { data: RetentionPolicyView } {
    const staffId = req.staffId ?? req.staffAuthority?.staffId ?? 'system';
    const { policy, etag } = this.retentionService.patchPolicy(
      policyId,
      patch,
      staffId,
      ifMatch,
    );
    reply.header('ETag', etag);
    return { data: policy };
  }

  /**
   * GET /api/v1/admin/retention/manifests
   * Lists frozen retention manifests with evidence proofs.
   * Access: S:retention.view
   */
  @Get('manifests')
  @RequirePermissions('retention.view')
  listManifests(
    @Query('cursor') cursor?: string,
    @Query('dataClass') dataClass?: string,
    @Query('status') status?: string,
  ): { data: RetentionManifestView[]; total: number; nextCursor: string | null } {
    const res = this.retentionService.listManifests({
      cursor,
      dataClass,
      status,
    });
    return {
      data: res.items,
      total: res.total,
      nextCursor: res.nextCursor,
    };
  }

  /**
   * GET /api/v1/admin/retention/manifests/:manifestId
   * Retrieves single frozen retention manifest with immutable snapshot and checksums.
   * Access: S:retention.view
   */
  @Get('manifests/:manifestId')
  @RequirePermissions('retention.view')
  getManifestById(
    @Param('manifestId') manifestId: string,
  ): { data: RetentionManifestView } {
    const manifest = this.retentionService.getManifestById(manifestId);
    return { data: manifest };
  }
}

