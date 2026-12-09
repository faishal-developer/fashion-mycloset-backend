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
} from '../guards/staff-auth.guard.js';
import { RequireGovernance } from '../decorators/require-permissions.decorator.js';
import { DomainException } from '../../platform/errors/domain-exception.js';
import { isCanonicalUuid } from '../../platform/validation/primitives.js';
import type { Page } from '../../platform/pagination/cursor.types.js';
import { AdminStaffService } from './admin-staff.service.js';
import {
  validatePermissionOverridesInput,
  validatePermissionQueryInput,
  validateRevokeSessionsInput,
  validateStaffCreateInput,
  validateStaffPatchInput,
  validateStaffQueryInput,
  type PermissionView,
  type RoleView,
  type StaffView,
} from './admin-staff.dto.js';

@Controller('admin')
@UseGuards(StaffAuthGuard)
export class AdminStaffController {
  constructor(private readonly adminStaffService: AdminStaffService) {}

  /**
   * GET /api/v1/admin/access/roles
   * Lists the three seeded fixed roles.
   * Conforms to API SPECIFICATION.md § 12.1.
   */
  @Get('access/roles')
  @RequireGovernance()
  @HttpCode(HttpStatus.OK)
  async listRoles(): Promise<RoleView[]> {
    return await this.adminStaffService.listRoles();
  }

  /**
   * GET /api/v1/admin/access/permissions
   * Lists allowlisted permissions catalog, optionally filtered by module.
   * Conforms to API SPECIFICATION.md § 12.1.
   */
  @Get('access/permissions')
  @RequireGovernance()
  @HttpCode(HttpStatus.OK)
  async listPermissions(
    @Query() rawQuery: Record<string, unknown>,
  ): Promise<PermissionView[]> {
    const validatedQuery = validatePermissionQueryInput(rawQuery);
    return await this.adminStaffService.listPermissions(validatedQuery);
  }

  /**
   * GET /api/v1/admin/staff
   * Lists staff profiles with keyset cursor pagination and optional status filter.
   * Conforms to API SPECIFICATION.md § 12.1.
   */
  @Get('staff')
  @RequireGovernance()
  @HttpCode(HttpStatus.OK)
  async listStaff(
    @Query() rawQuery: Record<string, unknown>,
    @Req() req: AuthenticatedStaffRequest,
  ): Promise<Page<StaffView>> {
    const validatedQuery = validateStaffQueryInput(rawQuery);
    const actorScope =
      req.staffAuthority?.staffId ?? req.staffId ?? 'super_admin';
    return await this.adminStaffService.listStaff(validatedQuery, actorScope);
  }

  /**
   * POST /api/v1/admin/staff
   * Attaches a staff profile to an existing active, verified user.
   * Conforms to API SPECIFICATION.md § 12.1.
   */
  @Post('staff')
  @RequireGovernance()
  @HttpCode(HttpStatus.CREATED)
  async createStaff(
    @Req() req: AuthenticatedStaffRequest,
    @Body() rawBody: unknown,
    @Res({ passthrough: true }) res: FastifyReply,
  ): Promise<StaffView> {
    const input = validateStaffCreateInput(rawBody);
    const actorStaffId = req.staffId ?? req.staffAuthority?.staffId;
    if (!actorStaffId) {
      throw new DomainException('AUTH_REQUIRED', {
        message: 'Active authenticated staff identity required',
      });
    }

    const { staff, etag } = await this.adminStaffService.createStaff(
      input,
      actorStaffId,
    );
    res.header('ETag', etag);
    return staff;
  }

  /**
   * GET /api/v1/admin/staff/:staffId
   * Retrieves single staff profile with effective permissions and overrides.
   * Conforms to API SPECIFICATION.md § 12.1.
   */
  @Get('staff/:staffId')
  @RequireGovernance()
  @HttpCode(HttpStatus.OK)
  async getStaff(
    @Param('staffId') staffId: string,
    @Headers('if-none-match') ifNoneMatch: string | undefined,
    @Res({ passthrough: true }) res: FastifyReply,
  ): Promise<StaffView | undefined> {
    this.assertValidStaffId(staffId);

    const { staff, etag } = await this.adminStaffService.getStaff(staffId);

    if (ifNoneMatch) {
      const cleanIfNoneMatch = ifNoneMatch.replace(/^W\//, '').trim();
      const cleanETag = etag.replace(/^W\//, '').trim();
      if (cleanIfNoneMatch === cleanETag || cleanIfNoneMatch === '*') {
        res.status(HttpStatus.NOT_MODIFIED);
        return undefined;
      }
    }

    res.header('ETag', etag);
    return staff;
  }

  /**
   * PATCH /api/v1/admin/staff/:staffId
   * Updates staff display name, role, or status with last-owner protection.
   * Conforms to API SPECIFICATION.md § 12.1.
   */
  @Patch('staff/:staffId')
  @RequireGovernance()
  @HttpCode(HttpStatus.OK)
  async patchStaff(
    @Param('staffId') staffId: string,
    @Body() rawBody: unknown,
    @Headers('if-match') ifMatch: string | undefined,
    @Req() req: AuthenticatedStaffRequest,
    @Res({ passthrough: true }) res: FastifyReply,
  ): Promise<StaffView> {
    this.assertValidStaffId(staffId);

    const input = validateStaffPatchInput(rawBody);
    const actorStaffId = req.staffId ?? req.staffAuthority?.staffId;
    if (!actorStaffId) {
      throw new DomainException('AUTH_REQUIRED', {
        message: 'Active authenticated staff identity required',
      });
    }

    const { staff, etag } = await this.adminStaffService.patchStaff(
      staffId,
      input,
      actorStaffId,
      ifMatch,
    );
    res.header('ETag', etag);
    return staff;
  }

  /**
   * PUT /api/v1/admin/staff/:staffId/permission-overrides
   * Replaces bounded desired override set for target staff profile.
   * Conforms to API SPECIFICATION.md § 12.1.
   */
  @Put('staff/:staffId/permission-overrides')
  @RequireGovernance()
  @HttpCode(HttpStatus.OK)
  async updatePermissionOverrides(
    @Param('staffId') staffId: string,
    @Body() rawBody: unknown,
    @Headers('if-match') ifMatch: string | undefined,
    @Req() req: AuthenticatedStaffRequest,
    @Res({ passthrough: true }) res: FastifyReply,
  ): Promise<StaffView> {
    this.assertValidStaffId(staffId);

    const input = validatePermissionOverridesInput(rawBody);
    const actorStaffId = req.staffId ?? req.staffAuthority?.staffId;
    if (!actorStaffId) {
      throw new DomainException('AUTH_REQUIRED', {
        message: 'Active authenticated staff identity required',
      });
    }

    const { staff, etag } =
      await this.adminStaffService.updatePermissionOverrides(
        staffId,
        input,
        actorStaffId,
        ifMatch,
      );
    res.header('ETag', etag);
    return staff;
  }

  /**
   * POST /api/v1/admin/staff/:staffId/revoke-sessions
   * Durably revokes all active staff refresh sessions and bumps user auth revision.
   * Conforms to API SPECIFICATION.md § 12.1.
   */
  @Post('staff/:staffId/revoke-sessions')
  @RequireGovernance()
  @HttpCode(HttpStatus.NO_CONTENT)
  async revokeSessions(
    @Param('staffId') staffId: string,
    @Body() rawBody: unknown,
    @Req() req: AuthenticatedStaffRequest,
  ): Promise<void> {
    this.assertValidStaffId(staffId);

    const input = validateRevokeSessionsInput(rawBody);
    const actorStaffId = req.staffId ?? req.staffAuthority?.staffId;
    if (!actorStaffId) {
      throw new DomainException('AUTH_REQUIRED', {
        message: 'Active authenticated staff identity required',
      });
    }

    await this.adminStaffService.revokeStaffSessions(
      staffId,
      input,
      actorStaffId,
    );
  }

  private assertValidStaffId(staffId: string): void {
    if (!isCanonicalUuid(staffId)) {
      throw new DomainException('VALIDATION_FAILED', {
        message: 'Invalid staffId format. Must be a canonical UUID.',
        details: [
          {
            field: 'staffId',
            code: 'INVALID_UUID',
            message: 'staffId must be a valid canonical UUID',
          },
        ],
      });
    }
  }
}
