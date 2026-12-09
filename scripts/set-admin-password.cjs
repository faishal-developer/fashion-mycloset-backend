const dns = require('dns');
dns.setDefaultResultOrder('ipv4first');
const { randomBytes, scryptSync, timingSafeEqual } = require('node:crypto');
const { Pool } = require('pg');

const password = 'AdminPassword123!';
const salt = randomBytes(16); // Buffer, NOT hex string!
const derivedKey = scryptSync(password, salt, 64, { N: 16384, r: 8, p: 1 });
const passwordHash = `$scrypt$N=16384,r=8,p=1$${salt.toString('hex')}$${derivedKey.toString('hex')}`;

// Immediate self-verification
const verifyDerived = scryptSync(password, salt, 64, { N: 16384, r: 8, p: 1 });
console.log('Self verify matches:', timingSafeEqual(derivedKey, verifyDerived));

const pool = new Pool({
  connectionString: 'postgresql://neondb_owner:npg_kPmagpRIje29@ep-silent-recipe-b59e3jwg-pooler.c-7.us-east-2.aws.neon.tech/neondb?sslmode=require',
  connectionTimeoutMillis: 10000,
});

async function main() {
  try {
    const res = await pool.query(
      'UPDATE users SET password_hash = $1 WHERE email_normalized = $2;',
      [passwordHash, 'admin@clothmart.com']
    );
    console.log('Rows updated in DB:', res.rowCount);
  } catch (err) {
    console.error('Failed:', err);
  } finally {
    await pool.end();
  }
}

main();
