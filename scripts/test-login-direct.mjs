import dotenv from 'dotenv';
dotenv.config();

import { DatabaseService } from '../dist/modules/platform/database/database.service.js';
import { loadDatabaseConfig } from '../dist/modules/platform/database/database.config.js';
import { PasswordLoginService } from '../dist/modules/identity/login/password-login.service.js';
import { UnitOfWorkService } from '../dist/modules/platform/command/unit-of-work.service.js';
import { PasswordHasherService } from '../dist/modules/identity/password/password-hasher.service.js';
import { DurableThrottlerService } from '../dist/modules/identity/throttling/durable-throttler.service.js';
import { AuthSessionService } from '../dist/modules/identity/session/auth-session.service.js';
import { TokenService } from '../dist/modules/identity/token/token.service.js';
import { CursorService } from '../dist/modules/platform/pagination/cursor.service.js';
import { PermissionEvaluatorService } from '../dist/modules/identity/permission-evaluator.service.js';

async function test() {
  const config = loadDatabaseConfig(process.env);
  const db = new DatabaseService(config);
  const uow = new UnitOfWorkService(db);
  const hasher = new PasswordHasherService();
  const throttler = new DurableThrottlerService(db);
  const tokenService = new TokenService();
  const cursorService = new CursorService();
  const permEvaluator = new PermissionEvaluatorService(db);
  const sessionService = new AuthSessionService(db, tokenService, uow, throttler, hasher, cursorService, permEvaluator);

  const loginService = new PasswordLoginService(
    db,
    uow,
    hasher,
    throttler,
    sessionService,
    permEvaluator
  );

  console.log('Testing PasswordLoginService.login directly...');
  try {
    const res = await loginService.login(
      'customer',
      { identifier: 'buyer@clothmart.com', password: 'BuyerPassword123!' },
      '127.0.0.1'
    );
    console.log('Login succeeded! Result:', res);
  } catch (err) {
    console.error('Login threw error:', err);
  } finally {
    await db.onApplicationShutdown();
  }
}

test();

