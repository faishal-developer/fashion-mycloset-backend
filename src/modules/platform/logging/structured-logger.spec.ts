import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { StructuredLoggerService } from './structured-logger.service.js';
import { REDACTED_MARKER } from './redaction.util.js';

describe('StructuredLoggerService', () => {
  let logger: StructuredLoggerService;
  let stdoutSpy: ReturnType<typeof vi.spyOn>;
  let stderrSpy: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    logger = new StructuredLoggerService('debug');
    stdoutSpy = vi
      .spyOn(process.stdout, 'write')
      .mockImplementation(() => true);
    stderrSpy = vi
      .spyOn(process.stderr, 'write')
      .mockImplementation(() => true);
  });

  afterEach(() => {
    stdoutSpy.mockRestore();
    stderrSpy.mockRestore();
  });

  it('formats info log entry as valid JSON line with canonical fields', () => {
    logger.logStructured('info', 'Test log message', {
      module: 'platform',
      requestId: '10000000-0000-4000-8000-000000000001',
      code: 'TEST_EVENT',
      status: 200,
      durationMs: 15,
      context: { orderId: 'ord-123', safeParam: 'value' },
    });

    expect(stdoutSpy).toHaveBeenCalledTimes(1);
    const output = stdoutSpy.mock.calls[0][0] as string;
    expect(output.endsWith('\n')).toBe(true);

    const parsed = JSON.parse(output.trim());
    expect(parsed.level).toBe('info');
    expect(parsed.service).toBe('backend');
    expect(parsed.module).toBe('platform');
    expect(parsed.message).toBe('Test log message');
    expect(parsed.requestId).toBe('10000000-0000-4000-8000-000000000001');
    expect(parsed.code).toBe('TEST_EVENT');
    expect(parsed.status).toBe(200);
    expect(parsed.durationMs).toBe(15);
    expect(parsed.context.orderId).toBe('ord-123');
    expect(parsed.context.safeParam).toBe('value');
    expect(parsed.timestamp).toBeDefined();
  });

  it('routes error level to stderr', () => {
    logger.logStructured('error', 'Critical failure', {
      module: 'platform',
      code: 'FATAL_ERROR',
    });

    expect(stderrSpy).toHaveBeenCalledTimes(1);
    expect(stdoutSpy).not.toHaveBeenCalled();

    const output = stderrSpy.mock.calls[0][0] as string;
    const parsed = JSON.parse(output.trim());
    expect(parsed.level).toBe('error');
    expect(parsed.message).toBe('Critical failure');
  });

  it('automatically redacts sensitive keys in context', () => {
    logger.logStructured('info', 'Customer updated profile', {
      module: 'identity',
      context: {
        password: 'PlainTextSecret',
        email: 'customer@example.com',
        phone: '+8801700000000',
        customerId: 'cust-123',
      },
    });

    const output = stdoutSpy.mock.calls[0][0] as string;
    const parsed = JSON.parse(output.trim());

    expect(parsed.context.customerId).toBe('cust-123');
    expect(parsed.context.password).toBe(REDACTED_MARKER);
    expect(parsed.context.email).toBe(REDACTED_MARKER);
    expect(parsed.context.phone).toBe(REDACTED_MARKER);
  });

  it('filters out messages below the minimum configured level', () => {
    logger.setLogLevel('warn');

    logger.debug('This is debug');
    logger.log('This is info');
    expect(stdoutSpy).not.toHaveBeenCalled();

    logger.warn('This is warning');
    expect(stdoutSpy).toHaveBeenCalledTimes(1);

    logger.error('This is error');
    expect(stderrSpy).toHaveBeenCalledTimes(1);
  });
});
