import {
  Controller,
  Get,
  Post,
  Body,
  Query,
  Headers,
  Req,
  Res,
  UseGuards,
  HttpCode,
} from '@nestjs/common';
import type { FastifyReply } from 'fastify';
import {
  StaffAuthGuard,
  type AuthenticatedStaffRequest,
} from '../identity/guards/staff-auth.guard.js';
import { RequirePermissions } from '../identity/decorators/require-permissions.decorator.js';
import { OpsCache002Service } from './cache-002.service.js';
import type { CacheInvalidationInput, CacheOperation } from './cache-002.types.js';
import type { CacheDiagnostics } from './cache-001.types.js';
import { DomainException } from '../platform/errors/domain-exception.js';
import { DOMAIN_ERROR_CODES } from '../platform/errors/error-catalog.js';

@Controller('admin/cache')
@UseGuards(StaffAuthGuard)
export class CacheOperationsAdminController {
  constructor(private readonly cache002Service: OpsCache002Service) { }

  /**
   * GET /admin/cache
   * Access: S:diagnostics.view
   * Query: namespace?
   * Conforms to API Specification §14.3
   */
  @Get()
  @RequirePermissions('diagnostics.view')
  getDiagnostics(
    @Query('namespace') namespace: string | undefined,
    @Res({ passthrough: true }) res: FastifyReply,
  ): CacheDiagnostics {
    res.header('Cache-Control', 'private, no-store');
    return this.cache002Service.getDiagnostics(namespace);
  }

  /**
   * POST /admin/cache/invalidations
   * Access: S:diagnostics.manage, K (Idempotency-Key required)
   * Status: 202 Accepted
   * Conforms to API Specification §14.3
   */
  @Post('invalidations')
  @HttpCode(202)
  @RequirePermissions('diagnostics.manage')
  async invalidateCache(
    @Body() body: CacheInvalidationInput,
    @Headers('idempotency-key') idempotencyKey: string | undefined,
    @Req() req: AuthenticatedStaffRequest,
    @Res({ passthrough: true }) res: FastifyReply,
  ): Promise<CacheOperation> {
    res.header('Cache-Control', 'private, no-store');

    if (!idempotencyKey || !idempotencyKey.trim()) {
      throw new DomainException(DOMAIN_ERROR_CODES.VALIDATION_FAILED, {
        message: 'Idempotency-Key header is required for cache invalidation (API §14.3).',
      });
    }

    const actorSnapshot = {
      staffId: req.staffId,
      role: req.staffAuthority?.roleCode,
      user: req.user,
    };

    return await this.cache002Service.invalidateScoped(
      body,
      actorSnapshot,
      idempotencyKey.trim(),
    );
  }
}

