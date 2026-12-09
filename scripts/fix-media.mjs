import pg from 'pg';
import dotenv from 'dotenv';
dotenv.config();

const client = new pg.Client({
  connectionString: process.env.DATABASE_URL,
  ssl: { rejectUnauthorized: false }
});

async function main() {
  await client.connect();
  const r1 = await client.query("UPDATE media_assets SET status = 'published';");
  console.log('Updated media_assets rows:', r1.rowCount);
  const r2 = await client.query("UPDATE product_media SET variant_id = NULL WHERE is_primary = TRUE;");
  console.log('Updated product_media rows:', r2.rowCount);
  await client.end();
}

main().catch(console.error);

