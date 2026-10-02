// Runs once before the whole test suite: migrate prism_test, wipe data, flush the test Redis DB.
export default async function setup(): Promise<void> {
  process.env.DATABASE_URL = 'postgres://prism:prism@127.0.0.1:5433/prism_test';
  process.env.REDIS_URL = 'redis://127.0.0.1:6380/1';
  process.env.PRISM_LOG = 'silent';
  const { migrate, pool } = await import('../src/db');
  const { redis } = await import('../src/redis');
  await migrate();
  const tables = await pool.query(
    `SELECT tablename FROM pg_tables WHERE schemaname = 'public' AND tablename <> 'schema_migrations'`,
  );
  await pool.query(`TRUNCATE ${tables.rows.map((r) => r.tablename).join(', ')} RESTART IDENTITY CASCADE`);
  await redis.flushdb();
  await pool.end();
  redis.disconnect();
}
