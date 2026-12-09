import {
  Controller,
  Get,
  Patch,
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
  CustomerAuthGuard,
  type AuthenticatedCustomerRequest,
} from '../guards/customer-auth.guard.js';
import { CustomerProfileService } from './customer-profile.service.js';
import {
  validateProfilePatchInput,
  type CustomerProfileResponse,
} from './customer-profile.dto.js';

@Controller('me/profile')
@UseGuards(CustomerAuthGuard)
export class CustomerProfileController {
  constructor(
    private readonly customerProfileService: CustomerProfileService,
  ) {}

  /**
   * GET /api/v1/me/profile
   * Returns authenticated customer's own profile with ETag.
   * Conforms to API SPECIFICATION.md § 5.
   */
  @Get()
  @HttpCode(HttpStatus.OK)
  async getProfile(
    @Req() req: AuthenticatedCustomerRequest,
    @Res({ passthrough: true }) res: FastifyReply,
  ): Promise<{ data: CustomerProfileResponse }> {
    const { profile, etag } = await this.customerProfileService.getProfile(
      req.user.id,
    );
    res.header('ETag', etag);
    return { data: profile };
  }

  /**
   * PATCH /api/v1/me/profile
   * Updates display name, locale, or preferences with If-Match concurrency guard.
   * Conforms to API SPECIFICATION.md § 5.
   */
  @Patch()
  @HttpCode(HttpStatus.OK)
  async updateProfile(
    @Req() req: AuthenticatedCustomerRequest,
    @Headers('if-match') ifMatchHeader: string | undefined,
    @Body() body: unknown,
    @Res({ passthrough: true }) res: FastifyReply,
  ): Promise<{ data: CustomerProfileResponse }> {
    const validatedInput = validateProfilePatchInput(body);
    const { profile, etag } = await this.customerProfileService.updateProfile(
      req.user.id,
      validatedInput,
      ifMatchHeader,
    );
    res.header('ETag', etag);
    return { data: profile };
  }
}
