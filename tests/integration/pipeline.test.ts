// Phase 5: ingestion pipeline end to end - validation, batch limits, backpressure (429),
// Redis Stream -> Postgres with idempotency and exposure dedupe, dead-lettering, and rollups.
import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { config } from '../../src/config';
import { pool } from '../../src/db';
import { keys, redis } from '../../src/redis';
import { replayDeadLetters } from '../../src/pipeline/consumer';
import { rollupExperiment } from '../../src/pipeline/rollup';
import { startServer, type Running } from '../../src/server';

let srv: Running;
let base: string;
let key: string;
let envId: number;

export async function waitFor(check: () => Promise<boolean>, timeoutMs = 10_000): Promise<void> {
  const until = Date.now() + timeoutMs;
  while (Date.now() < until) {
    if (await check()) return;
    await new Promise((r) => setTimeout(r, 50));
  }
  throw new Error('timed out waiting for condition');
}

const post = (events: unknown[]) =>
  fetch(`${base}/v1/events`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: `Bearer ${key}` },
    body: JSON.stringify({ events }),
  });

const ts = (offsetMs = 0) => new Date(Date.now() + offsetMs).toISOString();
const exposure = (user: string, variation: string, at = ts()) => ({
  id: randomUUID(), type: 'exposure', ts: at, flagKey: 'f', variation, experimentKey: 'exp1', unitKey: user, configVersion: 1,
  context: { key: user, attributes: { country: 'IN' } },
});
const conversion = (user: string, at = ts(1000), value = 1, id = randomUUID()) => ({
  id, type: 'conversion', ts: at, key: 'purchase', value, context: { key: user },
});

beforeAll(async () => {
  config.CONSUMER_RECLAIM_IDLE_MS = 100;
  srv = await startServer({ port: 0, workers: true });
  base = `http://127.0.0.1:${srv.port}`;
  const r = await fetch(`${base}/api/projects`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: 'Bearer prism-root-dev-key' },
    body: JSON.stringify({ key: `pipe-${Date.now()}`, name: 'Pipe', environments: ['dev'] }),
  });
  const p = await r.json();
  envId = p.environments[0].id;
  key = p.environments[0].keys.client;
});

afterAll(async () => {
  await srv.close();
  await pool.end();
  redis.disconnect();
});

describe('event ingestion', () => {
  it('rejects invalid events and oversized batches', async () => {
    expect((await post([{ type: 'conversion', id: 'nope' }])).status).toBe(400);
    const big = Array.from({ length: config.MAX_EVENTS_PER_BATCH + 1 }, () => conversion('u'));
    const r = await post(big);
    expect(r.status).toBe(413);
    expect((await r.json()).error.code).toBe('batch_too_large');
  });

  it('writes to Postgres idempotently and deduplicates exposures', async () => {
    const dupId = randomUUID();
    const batch = [exposure('u1', 'control'), exposure('u1', 'control'), conversion('u1', ts(1000), 1, dupId)];
    expect((await post(batch)).status).toBe(202);
    expect((await post([conversion('u1', ts(1000), 1, dupId)])).status).toBe(202); // same event id again
    await waitFor(async () => (await redis.xlen(keys.events)) === 0);
    await waitFor(async () => (await pool.query('SELECT 1 FROM events WHERE id = $1', [dupId])).rowCount === 1);
    const ev = await pool.query('SELECT count(*)::int AS n FROM events WHERE env_id = $1', [envId]);
    const ex = await pool.query('SELECT count(*)::int AS n FROM exposures WHERE env_id = $1', [envId]);
    const ctx = await pool.query('SELECT attributes FROM contexts WHERE env_id = $1 AND user_key = $2', [envId, 'u1']);
    expect(ev.rows[0].n).toBe(1);
    expect(ex.rows[0].n).toBe(1);
    expect(ctx.rows[0].attributes).toEqual({ country: 'IN' });
  });

  it('applies backpressure with 429 and Retry-After when the backlog is too long', async () => {
    const saved = config.MAX_STREAM_LENGTH;
    config.MAX_STREAM_LENGTH = 0;
    const r = await post([conversion('u2')]);
    config.MAX_STREAM_LENGTH = saved;
    expect(r.status).toBe(429);
    expect(r.headers.get('retry-after')).toBe('2');
  });

  it('moves a poison entry to the dead-letter stream after repeated failures', async () => {
    const before = await redis.xlen(keys.deadLetter);
    // A batch Postgres will reject (id is not a UUID), injected straight into the stream past validation.
    const poison = [{ ...conversion('u3'), id: 'not-a-uuid' }];
    await redis.xadd(keys.events, '*', 'env', String(envId), 'events', JSON.stringify(poison), 'at', '0');
    await waitFor(async () => (await redis.xlen(keys.deadLetter)) === before + 1, 15_000);
    const [[, fields]] = (await redis.xrevrange(keys.deadLetter, '+', '-', 'COUNT', 1)) as [string, string[]][];
    expect(fields).toContain('error');
    expect(await replayDeadLetters()).toBeGreaterThanOrEqual(1);
  });
});

describe('rollups', () => {
  it('aggregates per-variant metric values counting only post-exposure events', async () => {
    await pool.query(`INSERT INTO metrics (env_id, key, type, event_key) VALUES ($1, 'buy', 'conversion', 'purchase'), ($1, 'revenue', 'mean', 'purchase')`, [envId]);
    await pool.query(
      `INSERT INTO experiments (env_id, key, flag_key, unit, variants, allocation, primary_metric, secondary_metrics, status)
       VALUES ($1, 'exp1', 'f', 'user', '[]', 10000, 'buy', '{revenue}', 'running')`,
      [envId],
    );
    const t0 = Date.now();
    const at = (ms: number) => new Date(t0 + ms).toISOString();
    await post([
      exposure('a1', 'control', at(0)), exposure('a2', 'control', at(0)),
      exposure('b1', 'treatment', at(0)), exposure('b2', 'treatment', at(0)),
      conversion('a1', at(-5000), 50), // before exposure: must be ignored
      conversion('b1', at(1000), 10), conversion('b1', at(2000), 30), conversion('b2', at(1000), 20),
    ]);
    await waitFor(async () => (await pool.query(`SELECT 1 FROM exposures WHERE env_id = $1 AND unit_key = 'b2'`, [envId])).rowCount === 1);
    await waitFor(async () => (await pool.query(`SELECT count(*)::int n FROM events WHERE env_id = $1 AND user_key IN ('b1','b2','a1')`, [envId])).rows[0].n === 4);
    await rollupExperiment(envId, 'exp1');
    const r = await pool.query(
      `SELECT metric_key, variation, units, total, total_sq, converters FROM experiment_rollups
       WHERE env_id = $1 AND experiment_key = 'exp1' ORDER BY metric_key, variation`,
      [envId],
    );
    // u1 (from the earlier test) is also exposed to exp1 in control, with a purchase after exposure.
    expect(r.rows).toEqual([
      { metric_key: 'buy', variation: 'control', units: 3, total: 1, total_sq: 1, converters: 1 },
      { metric_key: 'buy', variation: 'treatment', units: 2, total: 2, total_sq: 2, converters: 2 },
      { metric_key: 'revenue', variation: 'control', units: 3, total: 1, total_sq: 1, converters: 1 },
      { metric_key: 'revenue', variation: 'treatment', units: 2, total: 60, total_sq: 40 * 40 + 20 * 20, converters: 2 },
    ]);
  });
});
