import dotenv from 'dotenv';
import pg from 'pg';
import { DatabaseService } from '../src/modules/platform/database/database.service.js';
import { IdentitySeedService } from '../src/modules/identity/identity-seed.service.js';
import { OwnerBootstrapService } from '../src/modules/identity/owner-bootstrap.service.js';

dotenv.config();

const email = process.env.BOOTSTRAP_OWNER_EMAIL || process.argv[2];
const phone = process.env.BOOTSTRAP_OWNER_PHONE || process.argv[3];
const password = process.env.BOOTSTRAP_OWNER_PASSWORD || process.argv[4];
const displayName = process.env.BOOTSTRAP_OWNER_NAME || process.argv[5] || 'System Owner';

if (!email || !phone || !password) {
  console.error(
    JSON.stringify({
      status: 'error',
      message:
        'Usage: node scripts/bootstrap-owner.mjs <email> <phone> <password> [displayName] or set BOOTSTRAP_OWNER_* env variables',
    }),
  );
  process.exit(1);
}

const pool = new pg.Pool({
  connectionString: process.env.DATABASE_URL,
  max: 2,
});

const db = new DatabaseService(pool);
const seedService = new IdentitySeedService(db);
const bootstrapService = new OwnerBootstrapService(db, seedService);

try {
  const result = await bootstrapService.bootstrapOwner({
    email,
    phone,
    password,
    displayName,
  });

  console.log(
    JSON.stringify(
      {
        status: 'success',
        result,
      },
      null,
      2,
    ),
  );
} catch (err) {
  console.error(
    JSON.stringify(
      {
        status: 'error',
        message: err instanceof Error ? err.message : String(err),
      },
      null,
      2,
    ),
  );
  process.exit(1);
} finally {
  await pool.end();
}
