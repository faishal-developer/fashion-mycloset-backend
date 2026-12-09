import { Injectable, Logger } from '@nestjs/common';
import type { OutboxHandler } from './outbox.types.js';

@Injectable()
export class OutboxHandlerRegistry {
  private readonly logger = new Logger(OutboxHandlerRegistry.name);
  private readonly handlers = new Map<string, OutboxHandler>();

  /**
   * Registers a handler for an exact topic or a topic prefix wildcard (e.g., 'notification.*').
   */
  register(topic: string, handler: OutboxHandler): void {
    if (this.handlers.has(topic)) {
      this.logger.warn(
        `Overwriting existing outbox handler for topic: "${topic}"`,
      );
    }
    this.handlers.set(topic, handler);
    this.logger.log(`Registered outbox handler for topic: "${topic}"`);
  }

  /**
   * Retrieves the handler matching the given topic.
   * Matches exact topic name first, then checks wildcard prefix patterns (e.g. 'domain.*').
   */
  getHandler(topic: string): OutboxHandler | undefined {
    // 1. Exact match
    const exact = this.handlers.get(topic);
    if (exact) {
      return exact;
    }

    // 2. Wildcard prefix match
    for (const [pattern, handler] of this.handlers.entries()) {
      if (pattern.endsWith('.*')) {
        const prefix = pattern.slice(0, -2);
        if (topic === prefix || topic.startsWith(`${prefix}.`)) {
          return handler;
        }
      }
    }

    return undefined;
  }

  /**
   * Clears registered handlers (useful for testing).
   */
  clear(): void {
    this.handlers.clear();
  }
}
