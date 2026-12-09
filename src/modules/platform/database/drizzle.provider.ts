import type { Provider } from '@nestjs/common';
import { drizzle } from 'drizzle-orm/node-postgres';
import { DATABASE_CONSTANTS } from './database.constants.js';
import { DatabaseService } from './database.service.js';

export const DrizzleProvider: Provider = {
  provide: DATABASE_CONSTANTS.DRIZZLE_TOKEN,
  useFactory: (databaseService: DatabaseService) => {
    if (!databaseService.isConfigured()) {
      return null;
    }
    const pool = databaseService.getPool();
    return drizzle(pool);
  },
  inject: [DatabaseService],
};
