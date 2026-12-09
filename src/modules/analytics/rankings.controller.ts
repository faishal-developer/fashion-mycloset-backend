import {
  Controller,
  Get,
  Query,
  Res,
  UseGuards,
  HttpStatus,
} from '@nestjs/common';
import type { FastifyReply } from 'fastify';
import { StaffAuthGuard } from '../identity/guards/staff-auth.guard.js';
import { RequirePermissions } from '../identity/decorators/require-permissions.decorator.js';
import { RankingsService } from './rankings.service.js';
import type { RankingKind, ProductRankingQuery } from './rankings.types.js';

@Controller('admin/reports/products')
@UseGuards(StaffAuthGuard)
export class RankingsController {
  constructor(private readonly rankingsService: RankingsService) {}

  /**
   * GET /api/v1/admin/reports/products
   * Reads published product ranking snapshot (trending or bestseller).
   * Access: S:reports.view
   * Conforms to API SPECIFICATION.md § 13.1.
   */
  @Get()
  @RequirePermissions('reports.view')
  async getProductRankings(
    @Query() rawQuery: Record<string, string | undefined>,
    @Res() reply: FastifyReply,
  ): Promise<void> {
    const ranking = (rawQuery.ranking ?? 'trending') as RankingKind;

    if (!['trending', 'bestseller'].includes(ranking)) {
      reply.status(HttpStatus.UNPROCESSABLE_ENTITY).send({
        error: {
          code: 'VALIDATION_FAILED',
          message:
            'Invalid ranking kind. Permitted values: trending, bestseller.',
        },
      });
      return;
    }

    let parsedLimit: number | undefined;
    if (rawQuery.limit) {
      const num = parseInt(rawQuery.limit, 10);
      if (!isNaN(num) && num > 0) {
        parsedLimit = Math.min(num, 100);
      }
    }

    const query: ProductRankingQuery = {
      ranking,
      categoryId: rawQuery.categoryId,
      limit: parsedLimit,
      asOfDate: rawQuery.asOfDate ? new Date(rawQuery.asOfDate) : undefined,
    };

    const report = await this.rankingsService.getRankingReport(query);
    reply.status(HttpStatus.OK).send(report);
  }
}
