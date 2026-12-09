import { Injectable, Optional } from '@nestjs/common';
import type {
  LivenessView,
  ReadinessView,
  DependencyStatus,
} from './health.dto.js';
import { DatabaseService } from '../database/database.service.js';

export interface ReadinessCheckResult {
  readonly isReady: boolean;
  readonly view: ReadinessView;
}

@Injectable()
export class HealthService {
  constructor(@Optional() private readonly databaseService?: DatabaseService) {}

  getLiveness(): LivenessView {
    return { status: 'ok' };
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

    const view: ReadinessView = {
      status: isReady ? 'ready' : 'unavailable',
      checkedAt,
      dependencies: {
        database: dbStatus,
      },
    };

    return {
      isReady,
      view,
    };
  }
}
