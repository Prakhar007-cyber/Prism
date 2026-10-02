/**
 * migrate.ts - command-line entry point: `npm run migrate` applies pending SQL migrations.
 */
import { migrate, pool } from './db';

const applied = await migrate();
console.log(applied.length ? `applied: ${applied.join(', ')}` : 'database is up to date');
await pool.end();
