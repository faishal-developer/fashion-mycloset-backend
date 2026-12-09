import {
  CanActivate,
  ExecutionContext,
  Injectable,
  HttpException,
  HttpStatus,
  Logger,
} from '@nestjs/common';
import type { FastifyRequest } from 'fastify';
import { createHash, createHmac, timingSafeEqual } from 'node:crypto';
import {
  MACHINE_AUTH_DRIFT_WINDOW_MS,
  MACHINE_AUTH_HEADERS,
} from './machine-auth.constants.js';

export interface MachineHmacPayload {
  method: string;
  path: string;
  timestamp: string;
  body: string | Record<string, unknown> | null | undefined;
}

/**
 * Computes canonical HMAC-SHA256 signature for machine authentication.
 * Canonical format: METHOD\nPATH\nTIMESTAMP\nSHA256(RAW_BODY)
 */
export function computeMachineHmac(
  payload: MachineHmacPayload,
  secret: string,
): string {
  const method = payload.method.toUpperCase();
  const normalizedPath = payload.path.split('?')[0] ?? payload.path;

  let bodyStr = '';
  if (typeof payload.body === 'string') {
    bodyStr = payload.body;
  } else if (payload.body !== null && payload.body !== undefined) {
    bodyStr = JSON.stringify(payload.body);
  }

  const bodySha256 = createHash('sha256').update(bodyStr).digest('hex');
  const canonicalString = `${method}\n${normalizedPath}\n${payload.timestamp}\n${bodySha256}`;

  return createHmac('sha256', secret).update(canonicalString).digest('hex');
}

@Injectable()
export class MachineHmacGuard implements CanActivate {
  private readonly logger = new Logger(MachineHmacGuard.name);

  canActivate(context: ExecutionContext): boolean {
    const request = context.switchToHttp().getRequest<FastifyRequest>();
    const headers = request.headers;

    const token = headers[MACHINE_AUTH_HEADERS.TOKEN];
    const timestamp = headers[MACHINE_AUTH_HEADERS.TIMESTAMP];
    const signature = headers[MACHINE_AUTH_HEADERS.SIGNATURE];

    if (
      typeof token !== 'string' ||
      typeof timestamp !== 'string' ||
      typeof signature !== 'string' ||
      !token.trim() ||
      !timestamp.trim() ||
      !signature.trim()
    ) {
      throw new HttpException(
        {
          code: 'AUTH_REQUIRED',
          message:
            'Machine authentication headers required (x-machine-token, x-machine-timestamp, x-machine-signature).',
        },
        HttpStatus.UNAUTHORIZED,
      );
    }

    // Validate timestamp freshness (API § 14.3: 60-second replay window)
    const now = Date.now();
    let requestTime: number;

    const numericTimestamp = Number(timestamp);
    if (!Number.isNaN(numericTimestamp)) {
      // Handle both seconds (epoch <= 1e11) and milliseconds (epoch > 1e11)
      requestTime =
        numericTimestamp > 1e11 ? numericTimestamp : numericTimestamp * 1000;
    } else {
      requestTime = Date.parse(timestamp);
    }

    if (Number.isNaN(requestTime)) {
      throw new HttpException(
        {
          code: 'AUTH_REQUIRED',
          message: 'Invalid x-machine-timestamp format.',
        },
        HttpStatus.UNAUTHORIZED,
      );
    }

    const driftMs = Math.abs(now - requestTime);
    if (driftMs > MACHINE_AUTH_DRIFT_WINDOW_MS) {
      this.logger.warn(
        `Machine request rejected: timestamp drift ${driftMs}ms exceeds ${MACHINE_AUTH_DRIFT_WINDOW_MS}ms window.`,
      );
      throw new HttpException(
        {
          code: 'PERMISSION_DENIED',
          message:
            'Machine request timestamp outside allowed 60-second replay window.',
        },
        HttpStatus.FORBIDDEN,
      );
    }

    // Get independent machine secret (distinct from JWT secret)
    const secret =
      process.env.MACHINE_AUTH_SECRET ??
      process.env.MACHINE_SECRET ??
      'test-machine-secret';

    const expectedSignature = computeMachineHmac(
      {
        method: request.method,
        path: request.url,
        timestamp,
        body: request.body as Record<string, unknown> | string | undefined,
      },
      secret,
    );

    const providedBuffer = Buffer.from(signature, 'hex');
    const expectedBuffer = Buffer.from(expectedSignature, 'hex');

    if (
      providedBuffer.length !== expectedBuffer.length ||
      !timingSafeEqual(providedBuffer, expectedBuffer)
    ) {
      this.logger.warn('Machine request rejected: HMAC signature mismatch.');
      throw new HttpException(
        {
          code: 'PERMISSION_DENIED',
          message: 'Invalid machine HMAC signature.',
        },
        HttpStatus.FORBIDDEN,
      );
    }

    return true;
  }
}
