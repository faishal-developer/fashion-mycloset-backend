import { Controller, Post, Body, Req, Res, HttpStatus } from '@nestjs/common';
import type { FastifyRequest, FastifyReply } from 'fastify';
import { EventIntakeService } from './event-intake.service.js';
import { AnalyticsValidatorService } from './analytics-validator.service.js';

@Controller('diagnostics')
export class DiagnosticsController {
  constructor(
    private readonly eventIntakeService: EventIntakeService,
    private readonly validator: AnalyticsValidatorService,
  ) {}

  /**
   * POST /api/v1/diagnostics/browser-events
   * Centralized intake for browser diagnostics and Core Web Vitals.
   * Access: G or C
   * Conforms to API SPECIFICATION.md § 4.3.
   */
  @Post('browser-events')
  async recordBrowserDiagnostics(
    @Body() rawBody: unknown,
    @Req() req: FastifyRequest,
    @Res() reply: FastifyReply,
  ): Promise<void> {
    const batch = this.validator.validateBrowserDiagnosticBatch(rawBody);
    await this.eventIntakeService.recordBrowserDiagnostics(batch, req.ip);

    reply.status(HttpStatus.ACCEPTED).send({ accepted: true });
  }
}
