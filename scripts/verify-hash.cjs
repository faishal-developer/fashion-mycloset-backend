const dns = require('dns');
dns.setDefaultResultOrder('ipv4first');
const { Pool } = require('pg');
const { scryptSync, timingSafeEqual } = require('node:crypto');

const pool = new Pool({
  connectionString: 'postgresql://neondb_owner:npg_kPmagpRIje29@ep-silent-recipe-b59e3jwg-pooler.c-7.us-east-2.aws.neon.tech/neondb?sslmode=require',
  connectionTimeoutMillis: 10000,
});

async function main() {
  try {
    const res = await pool.query(
      'SELECT password_hash FROM users WHERE email_normalized = $1;',
      ['admin@clothmart.com']
    );
    const storedHash = res.rows[0].password_hash;
    const parts = storedHash.split('$').filter(Boolean);
    console.log('Parts count:', parts.length, parts);
    const salt = Buffer.from(parts[2], 'hex');
    const expected = Buffer.from(parts[3], 'hex');
    const actual = scryptSync('AdminPassword123!', salt, expected.length, { N: 16384, r: 8, p: 1 });
    console.log('Valid password?:', timingSafeEqual(actual, expected));
  } catch (err) {
    console.error('Error:', err);
  } finally {
    await pool.end();
  }
}

main();

