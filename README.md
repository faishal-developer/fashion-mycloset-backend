# B2C e-commerce backend

This is the NestJS backend application. The approved runtime adapter is Fastify. PostgreSQL access uses Drizzle ORM with the `pg` driver; FND-001 defines configuration only and does not connect to a database or create migrations.

## Toolchain

- Node.js 24.20.0 (`.nvmrc`); the Node 24 release line is LTS.
- npm 11.19.0 (`packageManager` and `engines` in `package.json`).
- Direct dependencies and the full dependency graph are pinned in `package.json` and `package-lock.json`.

Use `npm ci` for a clean install. Package changes must be reviewed and saved at exact versions.

## Local configuration

Copy `.env.example` to `.env`, then set `DATABASE_URL` in that ignored local file or inject it through the process environment. Keep credentials out of source files, logs, task evidence, and Git. The application validates configuration at startup, emits generic errors without URL contents, and requires a PostgreSQL URL with TLS in production. Local development may start without a database until a database task needs it.

No connection or migration is run by FND-001. Use an isolated development/test database for FND-004; never use production credentials in tests.

## Commands

- `npm run start:dev` — local watch mode.
- `npm run build` — production TypeScript build.
- `npm run start:prod` — run the compiled application.
- `npm test` / `npm run test:e2e` — unit / HTTP integration tests.
- `npm run typecheck`, `npm run lint`, and `npm run format:check` — static checks.
