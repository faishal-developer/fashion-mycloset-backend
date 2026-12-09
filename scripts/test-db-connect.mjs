import pg from 'pg';

const connectionString = 'postgresql://neondb_owner:npg_kPmagpRIje29@ep-silent-recipe-b59e3jwg-pooler.c-7.us-east-2.aws.neon.tech/neondb?sslmode=require&channel_binding=require';

async function testConnection() {
  console.log('Testing connection to Neon PostgreSQL...');
  const client = new pg.Client({
    connectionString,
    ssl: { rejectUnauthorized: false }
  });

  try {
    await client.connect();
    const res = await client.query('SELECT version(), current_database(), current_user, NOW() as server_time;');
    console.log('Connected successfully!');
    console.log('Database:', res.rows[0].current_database);
    console.log('User:', res.rows[0].current_user);
    console.log('PostgreSQL version:', res.rows[0].version);
    console.log('Server time:', res.rows[0].server_time);
    
    // Check existing tables
    const tablesRes = await client.query(`
      SELECT table_name 
      FROM information_schema.tables 
      WHERE table_schema = 'public' 
      ORDER BY table_name;
    `);
    console.log('Existing public tables count:', tablesRes.rows.length);
    if (tablesRes.rows.length > 0) {
      console.log('Tables:', tablesRes.rows.map(r => r.table_name));
    }
  } catch (err) {
    console.error('Connection failed:', err);
  } finally {
    await client.end();
  }
}

testConnection();

