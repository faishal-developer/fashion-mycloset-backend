import { Module, Global } from '@nestjs/common';
import { DatabaseService } from './database.service.js';
import { TransactionManager } from './transaction.manager.js';
import { DrizzleProvider } from './drizzle.provider.js';
import { SystemClock } from './clock/system-clock.js';
import { DATABASE_CONSTANTS } from './database.constants.js';

@Global()
@Module({
  providers: [
    DatabaseService,
    TransactionManager,
    DrizzleProvider,
    SystemClock,
    {
      provide: DATABASE_CONSTANTS.CLOCK_TOKEN,
      useClass: SystemClock,
    },
  ],
  exports: [
    DatabaseService,
    TransactionManager,
    DATABASE_CONSTANTS.DRIZZLE_TOKEN,
    DATABASE_CONSTANTS.CLOCK_TOKEN,
    SystemClock,
  ],
})
export class DatabaseModule {}
