import {
  Controller,
  Get,
  Param,
  Query,
  Headers,
  Res,
  HttpStatus,
} from '@nestjs/common';
import type { FastifyReply } from 'fastify';
import { ETagService } from '../../platform/concurrency/etag.service.js';
import { ConfigurationService } from './configuration.service.js';

@Controller('content/pages')
export class ContentPublicController {
  constructor(
    private readonly configService: ConfigurationService,
    private readonly etagService: ETagService,
  ) {}

  @Get(':key')
  async getPolicyPage(
    @Param('key') key: string,
    @Query('locale') localeQuery: string | undefined,
    @Headers('if-none-match') ifNoneMatch: string | undefined,
    @Res({ passthrough: true }) res: FastifyReply,
  ) {
    const locale = localeQuery === 'en' ? 'en' : 'bn';
    const page = await this.configService.getPublicPolicyPage(key, locale);

    const etag = this.etagService.computeAggregateETag(
      'public_content_page',
      `${key}:${locale}`,
      { revision: page.revision },
    );

    res.header('ETag', etag);
    res.header('Cache-Control', 'public, max-age=300');

    if (ifNoneMatch) {
      const normalizedHeader = this.etagService.normalizeETag(ifNoneMatch);
      const normalizedCurrent = this.etagService.normalizeETag(etag);
      if (normalizedHeader === normalizedCurrent) {
        res.status(HttpStatus.NOT_MODIFIED);
        return;
      }
    }

    return { data: page };
  }
}
