import { Controller, Get, Query, Res } from '@nestjs/common';
import type { FastifyReply } from 'fastify';
import { CsrfService, type CsrfContext } from './csrf.service.js';

export class CsrfQueryDto {
  audience?: 'customer' | 'staff';
}

@Controller('session')
export class CsrfController {
  constructor(private readonly csrfService: CsrfService) {}

  /**
   * Public endpoint to obtain a stateless signed CSRF context.
   * Conforms strictly to API SPECIFICATION.md § 3.3.
   *
   * Rate-limited; sets Cache-Control: private, no-store; requires no DB queries.
   */
  @Get('csrf')
  getCsrfContext(
    @Query() query: CsrfQueryDto,
    @Res({ passthrough: true }) reply: FastifyReply,
  ): CsrfContext {
    const audience = query.audience ?? 'customer';

    // API Spec § 3.1 & § 15: N rule (no shared caching)
    reply.header('Cache-Control', 'private, no-store');

    return this.csrfService.generateToken(audience);
  }
}
