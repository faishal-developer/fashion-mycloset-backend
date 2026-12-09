import { Controller, Get, Res, HttpStatus, UseGuards } from '@nestjs/common';
import type { FastifyReply } from 'fastify';
import { HealthService } from './health.service.js';
import type { LivenessView } from './health.dto.js';
import { MachineAuthGuard } from './machine-auth.guard.js';

@Controller('health')
export class HealthController {
  constructor(private readonly healthService: HealthService) {}

  /**
   * Public liveness probe (API Spec § 14.3: GET /health/live, access P).
   * Verifies only that the process is alive; never leaks dependencies.
   */
  @Get('live')
  getLive(): LivenessView {
    return this.healthService.getLiveness();
  }

  /**
   * Readiness probe (API Spec § 14.3: GET /health/ready, access Machine or S:diagnostics.view).
   * Authenticated check; returns 200 when ready or 503 when writes cannot be safely served.
   */
  @Get('ready')
  @UseGuards(MachineAuthGuard)
  async getReady(@Res() reply: FastifyReply): Promise<void> {
    const result = await this.healthService.getReadiness();
    const status = result.isReady
      ? HttpStatus.OK
      : HttpStatus.SERVICE_UNAVAILABLE;

    void reply.status(status).send(result.view);
  }
}
