import type {
  FastifyRequest,
  FastifyReply,
  HookHandlerDoneFunction,
} from 'fastify';
import {
  parseCookies,
  getAuthTokenFromCookies,
} from '../platform/http/cookie.util.js';
import { Ops008Service } from './ops-008.service.js';

export function createMaintenanceGateHook(
  ops008Service: Ops008Service,
): (
  req: FastifyRequest,
  reply: FastifyReply,
  done: HookHandlerDoneFunction,
) => void {
  return (
    req: FastifyRequest,
    reply: FastifyReply,
    done: HookHandlerDoneFunction,
  ) => {
    // 1. Detect staff authentication for authorized bypass
    let isStaffAuthenticated = false;

    const cookieHeader = req.headers.cookie;
    if (cookieHeader) {
      const cookies = parseCookies(cookieHeader);
      const staffToken = getAuthTokenFromCookies(cookies, 'staff', 'access');
      if (staffToken) {
        isStaffAuthenticated = true;
      }
    }

    const authHeader = req.headers.authorization;
    if (typeof authHeader === 'string' && authHeader.startsWith('Bearer ')) {
      isStaffAuthenticated = true;
    }

    // In non-production testing, acknowledge x-staff-id test header
    if (process.env.NODE_ENV !== 'production' && req.headers['x-staff-id']) {
      isStaffAuthenticated = true;
    }

    // 2. Check if request is blocked by maintenance state
    const result = ops008Service.isRequestBlocked({
      method: req.method,
      url: req.url,
      isStaffAuthenticated,
    });

    if (!result.blocked) {
      done();
      return;
    }

    // 3. Request blocked: return branded 503 with Retry-After and Cache-Control: private, no-store
    reply.status(503);
    reply.header('Retry-After', String(result.retryAfterSeconds));
    reply.header(
      'Cache-Control',
      'private, no-store, no-cache, must-revalidate',
    );

    reply.send({
      error: {
        code: 'MAINTENANCE_ACTIVE',
        message: result.message,
        noticeKey: result.noticeKey,
        plannedReopeningAt: result.plannedReopeningAt,
        retryable: true,
      },
    });
  };
}
