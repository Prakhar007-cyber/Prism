/**
 * db.ts - PostgreSQL access: a shared pool, a transaction helper, and the migration runner.
 *
 * Raw SQL only (no ORM). `tx()` hands a dedicated client to a callback and guarantees
 * COMMIT on success and ROLLBACK on any thrown error, so callers never leak half-written state.
 */
import fs from 'node:fs';
import path from 'node:path';
import pg from 'pg';
import { config, log } from './config';

// Postgres BIGINT/NUMERIC come back as strings by default (to avoid precision loss). Our counts
// fit comfortably in a JS number, so parse them for convenience.
pg.types.setTypeParser(20, (v) => Number(v));
pg.types.setTypeParser(1700, (v) => Number(v));

export const pool = new pg.Pool({ connectionString: config.DATABASE_URL, max: 20 });

export type Db = pg.Pool | pg.PoolClient;

export async function tx<T>(fn: (client: pg.PoolClient) => Promise<T>): Promise<T> {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const result = await fn(client);
    await client.query('COMMIT');
    return result;
  } catch (err) {
    await client.query('ROLLBACK');
    throw err;
  } finally {
    client.release();
  }
}

/** Applies every migrations/*.sql file not yet recorded in schema_migrations, in name order. */
export async function migrate(): Promise<string[]> {
  const dir = path.resolve(process.cwd(), 'migrations');
  await pool.query(
    'CREATE TABLE IF NOT EXISTS schema_migrations (name text PRIMARY KEY, applied_at timestamptz DEFAULT now())',
  );
  const done = new Set((await pool.query('SELECT name FROM schema_migrations')).rows.map((r) => r.name));
  const applied: string[] = [];
  for (const file of fs
    .readdirSync(dir)
    .filter((f) => f.endsWith('.sql'))
    .sort()) {
    if (done.has(file)) continue;
    const sql = fs.readFileSync(path.join(dir, file), 'utf8');
    await tx(async (c) => {
      await c.query(sql);
      await c.query('INSERT INTO schema_migrations (name) VALUES ($1)', [file]);
    });
    log('applied migration', file);
    applied.push(file);
  }
  return applied;
}
