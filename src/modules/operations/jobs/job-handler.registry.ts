import { Injectable, Logger } from '@nestjs/common';
import type { JobHandler } from './job.types.js';

@Injectable()
export class JobHandlerRegistry {
  private readonly logger = new Logger(JobHandlerRegistry.name);
  private readonly handlers = new Map<string, JobHandler<any>>();

  /**
   * Registers a code job handler. Only static code handlers can be registered.
   * Arbitrary handler names from untrusted user input are rejected.
   */
  register<TCheckpoint>(handler: JobHandler<TCheckpoint>): void {
    if (!handler.handlerKey || !handler.handlerKey.trim()) {
      throw new Error(
        'Cannot register job handler without a valid handlerKey.',
      );
    }
    if (this.handlers.has(handler.handlerKey)) {
      this.logger.warn(
        `Overwriting existing job handler for key: "${handler.handlerKey}"`,
      );
    }
    this.handlers.set(handler.handlerKey, handler);
    this.logger.log(`Registered job handler for key: "${handler.handlerKey}"`);
  }

  /**
   * Retrieves an allowlisted handler by its key.
   */
  getHandler<TCheckpoint = Record<string, unknown>>(
    handlerKey: string,
  ): JobHandler<TCheckpoint> | undefined {
    return this.handlers.get(handlerKey) as JobHandler<TCheckpoint> | undefined;
  }

  isRegistered(handlerKey: string): boolean {
    return this.handlers.has(handlerKey);
  }

  clear(): void {
    this.handlers.clear();
  }
}
