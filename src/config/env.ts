import 'dotenv/config';

export interface AppConfig {
  readonly nodeEnv: 'development' | 'test' | 'production';
  readonly port: number;
  readonly databaseUrl?: string;
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): AppConfig {
  const nodeEnv = env.NODE_ENV ?? 'development';
  if (!['development', 'test', 'production'].includes(nodeEnv)) {
    throw new Error(
      'Invalid application configuration: NODE_ENV is unsupported.',
    );
  }

  const rawPort = env.PORT ?? '3000';
  const port = Number(rawPort);
  if (
    !/^\d+$/.test(rawPort) ||
    !Number.isInteger(port) ||
    port < 1 ||
    port > 65535
  ) {
    throw new Error(
      'Invalid application configuration: PORT must be between 1 and 65535.',
    );
  }

  const rawDatabaseUrl = env.DATABASE_URL?.trim();
  if (nodeEnv === 'production' && !rawDatabaseUrl) {
    throw new Error(
      'Invalid application configuration: DATABASE_URL is required.',
    );
  }

  let databaseUrl: string | undefined;
  if (rawDatabaseUrl) {
    let parsed: URL;
    try {
      parsed = new URL(rawDatabaseUrl);
    } catch {
      throw new Error(
        'Invalid application configuration: DATABASE_URL is invalid.',
      );
    }

    if (
      !['postgres:', 'postgresql:'].includes(parsed.protocol) ||
      !parsed.hostname ||
      !parsed.username ||
      !parsed.password
    ) {
      throw new Error(
        'Invalid application configuration: DATABASE_URL is invalid.',
      );
    }

    if (
      nodeEnv === 'production' &&
      !['require', 'verify-ca', 'verify-full'].includes(
        parsed.searchParams.get('sslmode') ?? '',
      )
    ) {
      throw new Error(
        'Invalid application configuration: production DATABASE_URL must require TLS.',
      );
    }
    databaseUrl = rawDatabaseUrl;
  }

  return Object.freeze({
    nodeEnv: nodeEnv as AppConfig['nodeEnv'],
    port,
    ...(databaseUrl ? { databaseUrl } : {}),
  });
}
