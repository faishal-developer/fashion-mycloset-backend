import { loadConfig } from './env.js';

describe('loadConfig', () => {
  it('uses safe local defaults without requiring a database connection', () => {
    expect(loadConfig({})).toEqual({ nodeEnv: 'development', port: 3000 });
  });

  it('requires a database URL in production without echoing its value', () => {
    expect(() => loadConfig({ NODE_ENV: 'production' })).toThrow(
      'DATABASE_URL is required',
    );
  });

  it('rejects malformed and non-PostgreSQL database URLs', () => {
    for (const value of ['not-a-url', 'https://user:secret@example.test/db']) {
      let message = '';
      try {
        loadConfig({ DATABASE_URL: value });
      } catch (error) {
        message = error instanceof Error ? error.message : '';
      }
      expect(message).toContain('DATABASE_URL is invalid');
      expect(message).not.toContain(value);
    }
  });

  it('requires TLS for production database URLs', () => {
    expect(() =>
      loadConfig({
        NODE_ENV: 'production',
        DATABASE_URL: 'postgresql://user:secret@db.example.test/app',
      }),
    ).toThrow('production DATABASE_URL must require TLS');
  });

  it('accepts a TLS PostgreSQL URL without exposing it in errors', () => {
    const config = loadConfig({
      NODE_ENV: 'production',
      DATABASE_URL:
        'postgresql://user:secret@db.example.test/app?sslmode=require',
    });
    expect(config.nodeEnv).toBe('production');
    expect(config.port).toBe(3000);
  });

  it('rejects invalid ports', () => {
    expect(() => loadConfig({ PORT: '70000' })).toThrow('PORT must be between');
  });
});
