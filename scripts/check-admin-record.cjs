const dns = require('dns');
dns.setDefaultResultOrder('ipv4first');
const { Pool } = require('pg');

const pool = new Pool({
  connectionString: 'postgresql://neondb_owner:npg_kPmagpRIje29@ep-silent-recipe-b59e3jwg-pooler.c-7.us-east-2.aws.neon.tech/neondb?sslmode=require',
  connectionTimeoutMillis: 10000,
});

async function main() {
  try {
    const res = await pool.query(
      'SELECT u.id, u.email_normalized, u.password_hash, u.status, sp.status as staff_status FROM users u JOIN staff_profiles sp ON u.id = sp.user_id WHERE u.email_normalized = $1;',
      ['admin@clothmart.com']
    );
    console.log('Record:', res.rows[0]);
  } catch (err) {
    console.error('Error:', err);
  } finally {
    await pool.end();
  }
}

main();

