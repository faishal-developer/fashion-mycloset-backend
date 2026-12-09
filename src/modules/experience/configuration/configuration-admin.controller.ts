import {
  Controller,
  Get,
  Post,
  Put,
  Param,
  Body,
  Headers,
  Req,
  Res,
  UseGuards,
  HttpCode,
  HttpStatus,
} from '@nestjs/common';
import type { FastifyRequest, FastifyReply } from 'fastify';
import { StaffAuthGuard } from '../../identity/guards/staff-auth.guard.js';
import { RequirePermissions } from '../../identity/decorators/require-permissions.decorator.js';
import type { EffectiveStaffAuthority } from '../../identity/identity.types.js';
import { ConfigurationService } from './configuration.service.js';
import type {
  ConfigurationDraftInput,
  CreateDraftOptions,
  PreviewOptions,
  PublishVersionInput,
  RestoreVersionInput,
} from './configuration.types.js';

interface StaffRequest extends FastifyRequest {
  staffAuthority: EffectiveStaffAuthority;
}

@Controller('admin/configuration')
@UseGuards(StaffAuthGuard)
export class ConfigurationAdminController {
  constructor(private readonly configService: ConfigurationService) {}

  @Get()
  @RequirePermissions('content.view')
  async listConfigurations(@Req() req: StaffRequest) {
    const result = await this.configService.listSets(req.staffAuthority);
    return { data: result.data };
  }

  @Get(':key')
  @RequirePermissions('content.view')
  async getConfiguration(
    @Param('key') key: string,
    @Req() req: StaffRequest,
    @Res({ passthrough: true }) res: FastifyReply,
  ) {
    const { set, etag } = await this.configService.getSetByKey(
      key,
      req.staffAuthority,
    );
    res.header('ETag', etag);
    return { data: set };
  }

  @Get(':key/versions')
  @RequirePermissions('content.view')
  async listVersions(@Param('key') key: string, @Req() req: StaffRequest) {
    const result = await this.configService.listVersions(
      key,
      req.staffAuthority,
    );
    return { data: result.data };
  }

  @Post(':key/drafts')
  @HttpCode(HttpStatus.CREATED)
  @RequirePermissions('content.edit')
  async createDraft(
    @Param('key') key: string,
    @Body() body: CreateDraftOptions,
    @Headers('if-match') ifMatch: string | undefined,
    @Req() req: StaffRequest,
    @Res({ passthrough: true }) res: FastifyReply,
  ) {
    const { version, etag } = await this.configService.createDraft(
      key,
      req.staffAuthority,
      body,
      ifMatch,
    );
    res.header('ETag', etag);
    return { data: version };
  }

  @Put(':key/drafts/:versionId')
  @RequirePermissions('content.edit')
  async updateDraft(
    @Param('key') key: string,
    @Param('versionId') versionId: string,
    @Body() body: ConfigurationDraftInput,
    @Headers('if-match') ifMatch: string | undefined,
    @Req() req: StaffRequest,
    @Res({ passthrough: true }) res: FastifyReply,
  ) {
    const { version, etag } = await this.configService.updateDraft(
      key,
      versionId,
      body,
      req.staffAuthority,
      ifMatch,
    );
    res.header('ETag', etag);
    return { data: version };
  }

  @Post(':key/versions/:versionId/preview')
  @HttpCode(HttpStatus.OK)
  @RequirePermissions('content.view')
  async previewVersion(
    @Param('key') key: string,
    @Param('versionId') versionId: string,
    @Body() body: PreviewOptions,
    @Req() req: StaffRequest,
    @Res({ passthrough: true }) res: FastifyReply,
  ) {
    const preview = await this.configService.previewVersion(
      key,
      versionId,
      req.staffAuthority,
      body,
    );
    res.header('Cache-Control', 'private, no-store');
    return { data: preview };
  }

  @Post(':key/versions/:versionId/publish')
  @HttpCode(HttpStatus.OK)
  @RequirePermissions('content.publish')
  async publishVersion(
    @Param('key') key: string,
    @Param('versionId') versionId: string,
    @Body() body: PublishVersionInput,
    @Headers('if-match') ifMatch: string | undefined,
    @Req() req: StaffRequest,
  ) {
    const result = await this.configService.publishVersion(
      key,
      versionId,
      req.staffAuthority,
      body,
      ifMatch,
    );
    return { data: result };
  }

  @Post(':key/restore')
  @HttpCode(HttpStatus.CREATED)
  @RequirePermissions('content.publish')
  async restoreVersion(
    @Param('key') key: string,
    @Body() body: RestoreVersionInput,
    @Headers('if-match') ifMatch: string | undefined,
    @Req() req: StaffRequest,
  ) {
    const result = await this.configService.restoreVersion(
      key,
      body,
      req.staffAuthority,
      ifMatch,
    );
    return { data: result };
  }
}
