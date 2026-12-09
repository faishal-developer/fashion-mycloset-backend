import {
  Injectable,
  type CanActivate,
  type ExecutionContext,
  SetMetadata,
} from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import type { FastifyRequest, FastifyReply } from 'fastify';
import { DomainException } from '../../platform/errors/domain-exception.js';
import { DurableThrottlerService } from './durable-throttler.service.js';
import type { ThrottlePolicy } from './throttler.types.js';
import { extractClientIp } from './proxy-trust.util.js';

export const THROTTLE_POLICY_KEY = 'security:throttle_policy';

/**
 * Decorator to attach durable throttling policy to a controller method.
 */
export const ApplyThrottle = (policy: ThrottlePolicy) =>
  SetMetadata(THROTTLE_POLICY_KEY, policy);

@Injectable()
export class DurableThrottlerGuard implements CanActivate {
  constructor(
    private readonly reflector: Reflector,
    private readonly throttlerService: DurableThrottlerService,
  ) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    const policy = this.reflector.getAllAndOverride<ThrottlePolicy | undefined>(
      THROTTLE_POLICY_KEY,
      [context.getHandler(), context.getClass()],
    );

    if (!policy) {
      return true;
    }

    const http = context.switchToHttp();
    const req = http.getRequest<FastifyRequest>();
    const reply = http.getResponse<FastifyReply>();

    // 1. Extract subject based on IP address
    const clientIp = extractClientIp(
      req.headers as Record<string, string | string[] | undefined>,
      req.socket?.remoteAddress,
      Boolean(process.env.TRUST_PROXY === 'true'),
    );

    // 2. Increment and check counter
    const result = await this.throttlerService.incrementAndCheck(
      policy.scope,
      clientIp,
      policy,
    );

    if (!result.allowed) {
      const retryAfter = result.retryAfterSeconds ?? 60;
      reply.header('Retry-After', retryAfter.toString());
      throw new DomainException('RATE_LIMITED', {
        message: `Too many requests from this network. Please retry after ${retryAfter} seconds.`,
      });
    }

    return true;
  }
}
