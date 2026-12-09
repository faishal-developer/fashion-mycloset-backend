import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import {
  MachineHmacGuard,
  computeMachineHmac,
} from '../../src/modules/operations/security/machine-hmac.guard.js';
import {
  MACHINE_AUTH_HEADERS,
  MACHINE_AUTH_DRIFT_WINDOW_MS,
} from '../../src/modules/operations/security/machine-auth.constants.js';
import type { ExecutionContext } from '@nestjs/common';
import type { FastifyRequest } from 'fastify';

describe('OPS-001 — Machine HMAC Authentication Guard Unit Tests', () => {
  let guard: MachineHmacGuard;
  const originalEnv = process.env;
  const testSecret = 'super-secret-machine-key-12345';

  beforeEach(() => {
    process.env = { ...originalEnv, MACHINE_AUTH_SECRET: testSecret };
    guard = new MachineHmacGuard();
  });

  afterEach(() => {
    process.env = originalEnv;
    vi.clearAllMocks();
  });

  function createMockContext(
    headers: Record<string, string | undefined>,
    reqOverrides: Partial<FastifyRequest> = {},
  ): ExecutionContext {
    const mockRequest = {
      method: 'POST',
      url: '/api/v1/internal/dispatcher/tick',
      headers,
      body: { tickId: 'tick-001', issuedAt: new Date().toISOString() },
      ...reqOverrides,
    } as unknown as FastifyRequest;

    return {
      switchToHttp: () => ({
        getRequest: () => mockRequest,
        getResponse: vi.fn(),
        getNext: vi.fn(),
      }),
      getType: () => 'http',
      getClass: vi.fn(),
      getHandler: vi.fn(),
      getArgs: vi.fn(),
      getArgByIndex: vi.fn(),
      switchToRpc: vi.fn(),
      switchToWs: vi.fn(),
    } as unknown as ExecutionContext;
  }

  it('allows access with valid HMAC signature and fresh timestamp', () => {
    const timestamp = Date.now().toString();
    const body = { tickId: 'tick-001', issuedAt: new Date().toISOString() };
    const signature = computeMachineHmac(
      {
        method: 'POST',
        path: '/api/v1/internal/dispatcher/tick',
        timestamp,
        body,
      },
      testSecret,
    );

    const context = createMockContext(
      {
        [MACHINE_AUTH_HEADERS.TOKEN]: 'cron-worker-01',
        [MACHINE_AUTH_HEADERS.TIMESTAMP]: timestamp,
        [MACHINE_AUTH_HEADERS.SIGNATURE]: signature,
      },
      { body },
    );

    const result = guard.canActivate(context);
    expect(result).toBe(true);
  });

  it('throws 401 AUTH_REQUIRED when token header is missing', () => {
    const timestamp = Date.now().toString();
    const context = createMockContext({
      [MACHINE_AUTH_HEADERS.TIMESTAMP]: timestamp,
      [MACHINE_AUTH_HEADERS.SIGNATURE]: 'abc',
    });

    expect(() => guard.canActivate(context)).toThrowError(
      expect.objectContaining({
        status: 401,
        response: expect.objectContaining({ code: 'AUTH_REQUIRED' }),
      }),
    );
  });

  it('throws 401 AUTH_REQUIRED when timestamp header is missing', () => {
    const context = createMockContext({
      [MACHINE_AUTH_HEADERS.TOKEN]: 'cron-worker',
      [MACHINE_AUTH_HEADERS.SIGNATURE]: 'abc',
    });

    expect(() => guard.canActivate(context)).toThrowError(
      expect.objectContaining({
        status: 401,
        response: expect.objectContaining({ code: 'AUTH_REQUIRED' }),
      }),
    );
  });

  it('throws 401 AUTH_REQUIRED when signature header is missing', () => {
    const timestamp = Date.now().toString();
    const context = createMockContext({
      [MACHINE_AUTH_HEADERS.TOKEN]: 'cron-worker',
      [MACHINE_AUTH_HEADERS.TIMESTAMP]: timestamp,
    });

    expect(() => guard.canActivate(context)).toThrowError(
      expect.objectContaining({
        status: 401,
        response: expect.objectContaining({ code: 'AUTH_REQUIRED' }),
      }),
    );
  });

  it('throws 401 AUTH_REQUIRED when timestamp is not parseable', () => {
    const context = createMockContext({
      [MACHINE_AUTH_HEADERS.TOKEN]: 'cron-worker',
      [MACHINE_AUTH_HEADERS.TIMESTAMP]: 'not-a-timestamp',
      [MACHINE_AUTH_HEADERS.SIGNATURE]: 'abc',
    });

    expect(() => guard.canActivate(context)).toThrowError(
      expect.objectContaining({
        status: 401,
        response: expect.objectContaining({ code: 'AUTH_REQUIRED' }),
      }),
    );
  });

  it('throws 403 PERMISSION_DENIED when timestamp is older than 60 seconds (replay attack)', () => {
    const expiredTimestamp = (
      Date.now() -
      (MACHINE_AUTH_DRIFT_WINDOW_MS + 5000)
    ).toString();
    const body = { tickId: 'tick-002', issuedAt: new Date().toISOString() };
    const signature = computeMachineHmac(
      {
        method: 'POST',
        path: '/api/v1/internal/dispatcher/tick',
        timestamp: expiredTimestamp,
        body,
      },
      testSecret,
    );

    const context = createMockContext(
      {
        [MACHINE_AUTH_HEADERS.TOKEN]: 'cron-worker',
        [MACHINE_AUTH_HEADERS.TIMESTAMP]: expiredTimestamp,
        [MACHINE_AUTH_HEADERS.SIGNATURE]: signature,
      },
      { body },
    );

    expect(() => guard.canActivate(context)).toThrowError(
      expect.objectContaining({
        status: 403,
        response: expect.objectContaining({
          code: 'PERMISSION_DENIED',
          message: expect.stringContaining('60-second replay window'),
        }),
      }),
    );
  });

  it('throws 403 PERMISSION_DENIED when timestamp is in the future beyond 60 seconds', () => {
    const futureTimestamp = (
      Date.now() +
      (MACHINE_AUTH_DRIFT_WINDOW_MS + 5000)
    ).toString();
    const body = { tickId: 'tick-003', issuedAt: new Date().toISOString() };
    const signature = computeMachineHmac(
      {
        method: 'POST',
        path: '/api/v1/internal/dispatcher/tick',
        timestamp: futureTimestamp,
        body,
      },
      testSecret,
    );

    const context = createMockContext(
      {
        [MACHINE_AUTH_HEADERS.TOKEN]: 'cron-worker',
        [MACHINE_AUTH_HEADERS.TIMESTAMP]: futureTimestamp,
        [MACHINE_AUTH_HEADERS.SIGNATURE]: signature,
      },
      { body },
    );

    expect(() => guard.canActivate(context)).toThrowError(
      expect.objectContaining({
        status: 403,
        response: expect.objectContaining({
          code: 'PERMISSION_DENIED',
          message: expect.stringContaining('60-second replay window'),
        }),
      }),
    );
  });

  it('throws 403 PERMISSION_DENIED when payload is tampered', () => {
    const timestamp = Date.now().toString();
    const originalBody = {
      tickId: 'tick-004',
      issuedAt: '2026-10-25T12:00:00Z',
    };
    const signature = computeMachineHmac(
      {
        method: 'POST',
        path: '/api/v1/internal/dispatcher/tick',
        timestamp,
        body: originalBody,
      },
      testSecret,
    );

    // Tampered body sent to server
    const tamperedBody = {
      tickId: 'tick-004-tampered',
      issuedAt: '2026-10-25T12:00:00Z',
    };

    const context = createMockContext(
      {
        [MACHINE_AUTH_HEADERS.TOKEN]: 'cron-worker',
        [MACHINE_AUTH_HEADERS.TIMESTAMP]: timestamp,
        [MACHINE_AUTH_HEADERS.SIGNATURE]: signature,
      },
      { body: tamperedBody },
    );

    expect(() => guard.canActivate(context)).toThrowError(
      expect.objectContaining({
        status: 403,
        response: expect.objectContaining({
          code: 'PERMISSION_DENIED',
          message: 'Invalid machine HMAC signature.',
        }),
      }),
    );
  });

  it('throws 403 PERMISSION_DENIED when path is altered', () => {
    const timestamp = Date.now().toString();
    const body = { tickId: 'tick-005', issuedAt: '2026-10-25T12:00:00Z' };
    const signature = computeMachineHmac(
      {
        method: 'POST',
        path: '/api/v1/internal/dispatcher/tick',
        timestamp,
        body,
      },
      testSecret,
    );

    // Context with different URL
    const context = createMockContext(
      {
        [MACHINE_AUTH_HEADERS.TOKEN]: 'cron-worker',
        [MACHINE_AUTH_HEADERS.TIMESTAMP]: timestamp,
        [MACHINE_AUTH_HEADERS.SIGNATURE]: signature,
      },
      { url: '/api/v1/internal/other/endpoint', body },
    );

    expect(() => guard.canActivate(context)).toThrowError(
      expect.objectContaining({
        status: 403,
        response: expect.objectContaining({
          code: 'PERMISSION_DENIED',
        }),
      }),
    );
  });

  it('throws 403 PERMISSION_DENIED when signed with different secret (e.g. JWT secret)', () => {
    const timestamp = Date.now().toString();
    const body = { tickId: 'tick-006', issuedAt: '2026-10-25T12:00:00Z' };
    const wrongSignature = computeMachineHmac(
      {
        method: 'POST',
        path: '/api/v1/internal/dispatcher/tick',
        timestamp,
        body,
      },
      'some-other-jwt-secret-key-99999',
    );

    const context = createMockContext(
      {
        [MACHINE_AUTH_HEADERS.TOKEN]: 'cron-worker',
        [MACHINE_AUTH_HEADERS.TIMESTAMP]: timestamp,
        [MACHINE_AUTH_HEADERS.SIGNATURE]: wrongSignature,
      },
      { body },
    );

    expect(() => guard.canActivate(context)).toThrowError(
      expect.objectContaining({
        status: 403,
        response: expect.objectContaining({
          code: 'PERMISSION_DENIED',
        }),
      }),
    );
  });
});
