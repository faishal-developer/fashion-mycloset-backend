import {
  CanActivate,
  ExecutionContext,
  Injectable,
  HttpException,
  HttpStatus,
} from '@nestjs/common';
import type { FastifyRequest } from 'fastify';

/**
 * Machine authentication guard for internal probes and scheduled dispatchers.
 * - API SPECIFICATION.md § 14.3
 * - task-backlog.md FND-002 item 14 ("machine health separate from user auth")
 */
@Injectable()
export class MachineAuthGuard implements CanActivate {
  canActivate(context: ExecutionContext): boolean {
    const request = context.switchToHttp().getRequest<FastifyRequest>();
    const headers = request.headers;

    // Check machine authorization header or machine token
    const authHeader = headers['authorization'];
    const machineToken = headers['x-machine-token'];
    const rawMachineSecret = process.env.MACHINE_SECRET;
    if (!rawMachineSecret && process.env.NODE_ENV === 'production') {
      throw new HttpException(
        {
          code: 'INTERNAL_ERROR',
          message: 'Security configuration error: MACHINE_SECRET must be configured in production.',
          retryable: false,
        },
        HttpStatus.INTERNAL_SERVER_ERROR,
      );
    }
    const expectedSecret = rawMachineSecret ?? 'test-machine-secret';

    let providedToken: string | undefined;

    if (typeof machineToken === 'string' && machineToken.length > 0) {
      providedToken = machineToken;
    } else if (
      typeof authHeader === 'string' &&
      authHeader.startsWith('Bearer ')
    ) {
      providedToken = authHeader.slice(7).trim();
    }

    if (!providedToken || providedToken !== expectedSecret) {
      throw new HttpException(
        {
          code: 'AUTH_REQUIRED',
          message:
            'Machine or staff authentication required for readiness probe.',
        },
        HttpStatus.UNAUTHORIZED,
      );
    }

    return true;
  }
}
