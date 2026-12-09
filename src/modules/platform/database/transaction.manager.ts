import { Injectable } from '@nestjs/common';
import type pg from 'pg';
import { DatabaseService } from './database.service.js';

export type IsolationLevel =
  'READ COMMITTED' | 'REPEATABLE READ' | 'SERIALIZABLE';

export interface TransactionOptions {
  readonly isolationLevel?: IsolationLevel;
  readonly statementTimeoutMs?: number;
  readonly lockTimeoutMs?: number;
  readonly readOnly?: boolean;
}

@Injectable()
export class TransactionManager {
  constructor(private readonly databaseService: DatabaseService) {}

  /**
   * Executes a work unit inside a managed PostgreSQL transaction.
   *
   * Applies transaction-local timeout overrides and isolation level.
   * Automatically commits on success and rolls back on exception.
   * Guarantees connection release back to the pool.
   */
  async withTransaction<T>(
    work: (client: pg.PoolClient) => Promise<T>,
    options?: TransactionOptions,
  ): Promise<T> {
    const client = await this.databaseService.getClient();

    try {
      let beginSql = 'BEGIN';
      if (options?.isolationLevel) {
        beginSql += ` ISOLATION LEVEL ${options.isolationLevel}`;
      }
      if (options?.readOnly) {
        beginSql += ' READ ONLY';
      }
      await client.query(beginSql);

      // Apply transaction-local settings (reverts cleanly on commit/rollback)
      if (typeof options?.statementTimeoutMs === 'number') {
        await client.query(
          `SET LOCAL statement_timeout = ${Math.floor(options.statementTimeoutMs)};`,
        );
      }
      if (typeof options?.lockTimeoutMs === 'number') {
        await client.query(
          `SET LOCAL lock_timeout = ${Math.floor(options.lockTimeoutMs)};`,
        );
      }

      const result = await work(client);

      await client.query('COMMIT;');
      return result;
    } catch (error) {
      try {
        await client.query('ROLLBACK;');
      } catch {
        // Rollback failure is ignored if connection was severed
      }
      throw error;
    } finally {
      client.release();
    }
  }
}
