import { Controller, Get, Query } from '@nestjs/common';
import { DomainException } from '../../src/modules/platform/errors/domain-exception.js';
import { DOMAIN_ERROR_CODES } from '../../src/modules/platform/errors/error-catalog.js';

@Controller('test-domain-errors')
export class TestDomainErrorsController {
  @Get('not-found')
  throwNotFound(): never {
    throw new DomainException(DOMAIN_ERROR_CODES.NOT_FOUND);
  }

  @Get('stock-unavailable')
  throwStockUnavailable(): never {
    throw new DomainException(DOMAIN_ERROR_CODES.STOCK_UNAVAILABLE, {
      message: 'Product variant size M is out of stock.',
      details: [
        {
          field: 'sku',
          code: 'STOCK_EXHAUSTED',
          message: 'SKU CLOTH-M is out of stock.',
        },
      ],
    });
  }

  @Get('rate-limited')
  throwRateLimited(): never {
    throw new DomainException(DOMAIN_ERROR_CODES.RATE_LIMITED);
  }

  @Get('maintenance')
  throwMaintenance(): never {
    throw new DomainException(DOMAIN_ERROR_CODES.MAINTENANCE_ACTIVE);
  }

  @Get('echo-query')
  echoQuery(@Query('param') param: string): { received: string } {
    return { received: param };
  }
}
