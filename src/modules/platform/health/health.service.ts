import { Injectable, Optional } from '@nestjs/common';
import type {
  LivenessView,
  ReadinessView,
  DependencyStatus,
} from './health.dto.js';
import { DatabaseService } from '../database/database.service.js';
import { RedisService, type RedisHealthResult } from '../redis/redis.service.js';

export interface ReadinessCheckResult {
  readonly isReady: boolean;
  readonly view: ReadinessView;
}

@Injectable()
export class HealthService {
  constructor(
    @Optional() private readonly databaseService?: DatabaseService,
    @Optional() private readonly redisService?: RedisService,
  ) {}

  getLiveness(): LivenessView {
    return { status: 'ok' };
  }

  async getRedisHealth(): Promise<RedisHealthResult> {
    if (!this.redisService) {
      return {
        status: 'disabled',
        connected: false,
        mode: 'disabled',
        message: 'RedisService not initialized.',
        checkedAt: new Date().toISOString(),
      };
    }

    return this.redisService.checkHealth();
  }

  async getReadiness(): Promise<ReadinessCheckResult> {
    const checkedAt = new Date().toISOString();

    let dbStatus: DependencyStatus = {
      status: 'unavailable',
      message: 'Database connection not initialized.',
    };

    if (this.databaseService) {
      try {
        const health = await this.databaseService.checkHealth();
        if (health.status === 'ok') {
          dbStatus = {
            status: 'ready',
            latencyMs: health.latencyMs,
          };
        } else {
          dbStatus = {
            status: 'unavailable',
            message: 'Database connection check failed.',
          };
        }
      } catch {
        dbStatus = {
          status: 'unavailable',
          message: 'Database connection error.',
        };
      }
    }

    const isReady = dbStatus.status === 'ready';

    let redisStatus: DependencyStatus | undefined;
    if (this.redisService) {
      if (!this.redisService.isConfigured()) {
        redisStatus = {
          status: 'degraded',
          message: 'Redis disabled (in-memory fallback active).',
        };
      } else {
        const redisHealth = await this.redisService.checkHealth();
        redisStatus =
          redisHealth.status === 'ok'
            ? { status: 'ready', latencyMs: redisHealth.latencyMs }
            : { status: 'degraded', message: redisHealth.message };
      }
    }

    const view: ReadinessView = {
      status: isReady ? 'ready' : 'unavailable',
      checkedAt,
      dependencies: {
        database: dbStatus,
        ...(redisStatus ? { redis: redisStatus } : {}),
      },
    };

    return {
      isReady,
      view,
    };
  }
}
