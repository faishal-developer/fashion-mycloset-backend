import {
  Controller,
  Get,
  Post,
  Query,
  UseGuards,
  Res,
  HttpCode,
} from '@nestjs/common';
import type { FastifyReply } from 'fastify';
import { StaffAuthGuard } from '../identity/guards/staff-auth.guard.js';
import { RequirePermissions } from '../identity/decorators/require-permissions.decorator.js';
import { OpsCache001Service } from './cache-001.service.js';
import { BenchmarkSuiteReport } from './cache-001.types.js';

@Controller('admin/cache')
@UseGuards(StaffAuthGuard)
export class CacheBenchmarkAdminController {
  constructor(private readonly cacheService: OpsCache001Service) {}

  /**
   * GET /admin/cache/benchmark
   * Access: S:diagnostics.view
   * Evaluates uncached vs 8 MiB in-process vs 32 MiB Redis per ADR-004 & CACHE-001
   */
  @Get('benchmark')
  @RequirePermissions('diagnostics.view')
  async getBenchmarkReport(
    @Query('samples') samplesStr?: string,
    @Res({ passthrough: true }) res?: FastifyReply,
  ): Promise<BenchmarkSuiteReport> {
    if (res) {
      res.header('Cache-Control', 'private, no-store');
    }
    const samples = samplesStr
      ? Math.min(Math.max(parseInt(samplesStr, 10) || 20, 5), 100)
      : 20;
    return await this.cacheService.runBenchmarkSuite(samples);
  }

  /**
   * POST /admin/cache/benchmark
   * Access: S:diagnostics.manage
   * Triggers explicit benchmark evaluation run
   */
  @Post('benchmark')
  @HttpCode(200)
  @RequirePermissions('diagnostics.manage')
  async runBenchmark(
    @Query('samples') samplesStr?: string,
    @Res({ passthrough: true }) res?: FastifyReply,
  ): Promise<BenchmarkSuiteReport> {
    if (res) {
      res.header('Cache-Control', 'private, no-store');
    }
    const samples = samplesStr
      ? Math.min(Math.max(parseInt(samplesStr, 10) || 20, 5), 100)
      : 20;
    return await this.cacheService.runBenchmarkSuite(samples);
  }
}
