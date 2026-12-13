import { Module } from '@nestjs/common';
import { HealthController } from './health/health.controller.js';
import { HealthService } from './health/health.service.js';
import { MachineAuthGuard } from './health/machine-auth.guard.js';
import { PlatformValidationPipe } from './validation/validation.pipe.js';
import { GlobalExceptionFilter } from './filters/global-exception.filter.js';
import { StructuredLoggerService } from './logging/structured-logger.service.js';
import { DatabaseModule } from './database/database.module.js';
import { RedisModule } from './redis/redis.module.js';

import { UnitOfWorkService } from './command/unit-of-work.service.js';
import { IdempotencyService } from './command/idempotency.service.js';
import { ETagService } from './concurrency/etag.service.js';
import { CursorService } from './pagination/cursor.service.js';

@Module({
  imports: [DatabaseModule, RedisModule],
  controllers: [HealthController],
  providers: [
    HealthService,
    MachineAuthGuard,
    PlatformValidationPipe,
    GlobalExceptionFilter,
    StructuredLoggerService,
    UnitOfWorkService,
    IdempotencyService,
    ETagService,
    CursorService,
  ],
  exports: [
    DatabaseModule,
    RedisModule,
    HealthService,
    MachineAuthGuard,
    PlatformValidationPipe,
    GlobalExceptionFilter,
    StructuredLoggerService,
    UnitOfWorkService,
    IdempotencyService,
    ETagService,
    CursorService,
  ],
})
export class PlatformModule {}
