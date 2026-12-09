import { Injectable, LoggerService, Optional, Inject } from '@nestjs/common';
import { redactObject, sanitizeLogString } from './redaction.util.js';

export type LogLevel = 'debug' | 'info' | 'warn' | 'error';

export interface StructuredLogEntry {
  readonly timestamp: string;
  readonly level: LogLevel;
  readonly service: 'backend';
  readonly module: string;
  readonly message: string;
  readonly requestId?: string;
  readonly code?: string;
  readonly status?: number;
  readonly durationMs?: number;
  readonly context?: Record<string, unknown>;
}

const LEVEL_SEVERITY: Record<LogLevel, number> = {
  debug: 10,
  info: 20,
  warn: 30,
  error: 40,
};

@Injectable()
export class StructuredLoggerService implements LoggerService {
  private readonly serviceName = 'backend';
  private minLevel: LogLevel = 'info';

  constructor(@Optional() @Inject('LOG_LEVEL') level?: LogLevel) {
    if (level && LEVEL_SEVERITY[level] !== undefined) {
      this.minLevel = level;
    } else {
      const envLevel = process.env.LOG_LEVEL?.toLowerCase() as
        LogLevel | undefined;
      if (envLevel && LEVEL_SEVERITY[envLevel] !== undefined) {
        this.minLevel = envLevel;
      }
    }
  }

  setLogLevel(level: LogLevel): void {
    this.minLevel = level;
  }

  log(message: unknown, context?: string): void {
    this.writeEntry('info', message, context);
  }

  error(message: unknown, trace?: string, context?: string): void {
    this.writeEntry('error', message, context, trace);
  }

  warn(message: unknown, context?: string): void {
    this.writeEntry('warn', message, context);
  }

  debug(message: unknown, context?: string): void {
    this.writeEntry('debug', message, context);
  }

  verbose(message: unknown, context?: string): void {
    this.writeEntry('debug', message, context);
  }

  logStructured(
    level: LogLevel,
    message: string,
    metadata?: {
      readonly module?: string;
      readonly requestId?: string;
      readonly code?: string;
      readonly status?: number;
      readonly durationMs?: number;
      readonly context?: Record<string, unknown>;
    },
  ): void {
    if (LEVEL_SEVERITY[level] < LEVEL_SEVERITY[this.minLevel]) {
      return;
    }

    const entry: StructuredLogEntry = {
      timestamp: new Date().toISOString(),
      level,
      service: this.serviceName,
      module: metadata?.module ?? 'platform',
      message: sanitizeLogString(message),
      ...(metadata?.requestId ? { requestId: metadata.requestId } : {}),
      ...(metadata?.code ? { code: metadata.code } : {}),
      ...(typeof metadata?.status === 'number'
        ? { status: metadata.status }
        : {}),
      ...(typeof metadata?.durationMs === 'number'
        ? { durationMs: metadata.durationMs }
        : {}),
      ...(metadata?.context ? { context: redactObject(metadata.context) } : {}),
    };

    const serialized = JSON.stringify(entry) + '\n';
    if (level === 'error') {
      process.stderr.write(serialized);
    } else {
      process.stdout.write(serialized);
    }
  }

  private writeEntry(
    level: LogLevel,
    rawMessage: unknown,
    moduleContext?: string,
    trace?: string,
  ): void {
    if (LEVEL_SEVERITY[level] < LEVEL_SEVERITY[this.minLevel]) {
      return;
    }

    let message = '';
    let extraContext: Record<string, unknown> | undefined;

    if (typeof rawMessage === 'string') {
      message = rawMessage;
    } else if (rawMessage instanceof Error) {
      message = rawMessage.message;
      extraContext = {
        name: rawMessage.name,
        stack: trace ? sanitizeLogString(trace) : undefined,
      };
    } else if (typeof rawMessage === 'object' && rawMessage !== null) {
      const obj = rawMessage as Record<string, unknown>;
      message = typeof obj.message === 'string' ? obj.message : 'Log event';
      extraContext = redactObject(obj);
    } else {
      message = String(rawMessage);
    }

    this.logStructured(level, message, {
      module: moduleContext ?? 'platform',
      context: extraContext,
    });
  }
}
