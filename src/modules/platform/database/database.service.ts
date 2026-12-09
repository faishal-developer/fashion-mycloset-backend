import {
  Injectable,
  OnApplicationShutdown,
  Logger,
  Optional,
  Inject,
} from '@nestjs/common';
import pg from 'pg';
import type { DatabaseConfig } from './database.config.js';
import { tryLoadDatabaseConfig } from './database.config.js';

const { Pool } = pg;

export interface DatabaseHealthResult {
  readonly status: 'ok' | 'down';
  readonly latencyMs: number;
  readonly poolSize: number;
  readonly idleCount: number;
  readonly waitingCount: number;
}

@Injectable()
export class DatabaseService implements OnApplicationShutdown {
  private readonly logger = new Logger(DatabaseService.name);
  private pool: pg.Pool | null = null;
  private readonly config: DatabaseConfig | null;

  constructor(@Optional() @Inject('DATABASE_CONFIG') config?: DatabaseConfig) {
    this.config = config ?? tryLoadDatabaseConfig();
    if (process.env.NODE_ENV === 'production' && !this.config) {
      throw new Error(
        'CRITICAL: Production startup failed. Real PostgreSQL database connection (DATABASE_URL) is mandatory.',
      );
    }
  }

  isConfigured(): boolean {
    return this.config !== null;
  }

  getPool(): pg.Pool {
    if (!this.config) {
      throw new Error('DatabaseService error: DATABASE_URL is not configured.');
    }
    if (!this.pool) {
      this.pool = this.createPool(this.config);
    }
    return this.pool;
  }

  async getClient(): Promise<pg.PoolClient> {
    const pool = this.getPool();
    return pool.connect();
  }

  async query<R extends pg.QueryResultRow = pg.QueryResultRow, I = unknown>(
    queryText: string,
    values?: I[],
  ): Promise<pg.QueryResult<R>> {
    const pool = this.getPool();
    return pool.query<R>(queryText, values);
  }

  async transaction<T>(
    work: (client: pg.PoolClient) => Promise<T>,
  ): Promise<T> {
    const client = await this.getClient();
    try {
      await client.query('BEGIN');
      const result = await work(client);
      await client.query('COMMIT');
      return result;
    } catch (err) {
      try {
        await client.query('ROLLBACK');
      } catch {
        // ignore rollback errors on severed clients
      }
      throw err;
    } finally {
      client.release();
    }
  }

  async checkHealth(): Promise<DatabaseHealthResult> {
    if (!this.config) {
      return {
        status: 'down',
        latencyMs: 0,
        poolSize: 0,
        idleCount: 0,
        waitingCount: 0,
      };
    }

    const start = Date.now();
    try {
      const pool = this.getPool();
      await pool.query('SELECT 1 AS alive;');
      const latencyMs = Date.now() - start;

      return {
        status: 'ok',
        latencyMs,
        poolSize: pool.totalCount,
        idleCount: pool.idleCount,
        waitingCount: pool.waitingCount,
      };
    } catch {
      return {
        status: 'down',
        latencyMs: Date.now() - start,
        poolSize: this.pool?.totalCount ?? 0,
        idleCount: this.pool?.idleCount ?? 0,
        waitingCount: this.pool?.waitingCount ?? 0,
      };
    }
  }

  async onApplicationShutdown(): Promise<void> {
    if (this.pool) {
      this.logger.log('Closing database connection pool...');
      try {
        await this.pool.end();
      } catch (err) {
        this.logger.error('Error closing database pool', err);
      } finally {
        this.pool = null;
      }
    }
  }

  private createPool(config: DatabaseConfig): pg.Pool {
    const pool = new Pool({
      connectionString: config.connectionString,
      max: config.max,
      connectionTimeoutMillis: config.connectionTimeoutMillis,
      idleTimeoutMillis: config.idleTimeoutMillis,
      ssl: config.ssl,
      keepAlive: true,
      keepAliveInitialDelayMillis: 10000,
    });

    pool.on('error', (err) => {
      // Log without leaking connection string
      this.logger.error(
        `Unexpected error on idle database client: ${err.message}`,
      );
    });

    // Configure connection defaults on acquisition
    pool.on('connect', (client) => {
      const stmtTimeout = config.statementTimeoutMs;
      const lockTimeout = config.lockTimeoutMs;
      void client.query(
        `SET statement_timeout = ${stmtTimeout}; SET lock_timeout = ${lockTimeout};`,
      );
    });

    return pool;
  }
}
