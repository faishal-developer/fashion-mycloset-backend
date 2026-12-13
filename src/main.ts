import dns from 'node:dns';
dns.setDefaultResultOrder('ipv4first');

import { NestFactory } from '@nestjs/core';
import {
  FastifyAdapter,
  NestFastifyApplication,
} from '@nestjs/platform-fastify';
import { loadConfig } from './config/env.js';
import { AppModule } from './app.module.js';
import { setupApp } from './modules/platform/setup.js';

process.on('uncaughtException', (err) => {
  console.error('[UNCAUGHT_EXCEPTION] Recovered from background error:', err.message);
});

process.on('unhandledRejection', (reason) => {
  console.error('[UNHANDLED_REJECTION] Recovered from background rejection:', reason);
});

async function bootstrap(): Promise<void> {
  const config = loadConfig();
  const app = await NestFactory.create<NestFastifyApplication>(
    AppModule,
    new FastifyAdapter({ bodyLimit: 1048576 }),
  );
  setupApp(app);
  await app.listen(config.port, '0.0.0.0');
}

await bootstrap();
