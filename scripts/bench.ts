/**
 * scripts/bench.ts - measures Prism on this machine and writes docs/benchmarks.md.
 *
 * The server runs as a separate child process (free port, its own event loop), so client-side
 * timing does not distort server numbers. Everything uses the dev database (bench creates its own
 * project, then deletes its bulk event data at the end). Measured:
 *   1. local SDK evaluation: p50/p99 latency and ops/s
 *   2. POST /v1/evaluate p50/p99 with memory cache, Redis-only cache, and no cache (Postgres)
 *   3. config propagation: publish API call -> SDK receives the new version over SSE
 *   4. ingestion: API accept rate, end-to-end throughput into Postgres, and drain lag
 *   5. experiment results with 1,000,000 events: rollup recompute + report query
 *   6. change simulation over 50,000 users
 * Requires `docker compose up -d`. Usage: npm run bench
 */
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import { pool } from '../src/db';
import { redis } from '../src/redis';
import { percentile } from '../src/metrics';
import { compile, evaluate } from '../src/core/evaluate';
import { rollupExperiment } from '../src/pipeline/rollup';
import { buildReport } from '../src/stats/results';
import { PrismClient } from '../packages/sdk-node/src/index';

// Ask the OS for a free port so the bench never collides with other local servers.
const PORT = await new Promise<number>((resolve) => {
  const probe = net.createServer().listen(0, '127.0.0.1', () => {
    const { port } = probe.address() as net.AddressInfo;
    probe.close(() => resolve(port));
  });
});
const URL = `http://127.0.0.1:${PORT}`;
const out: string[] = [];
const say = (s = '') => { console.log(s); out.push(s); };
const stats = (xs: number[]) => { const s = [...xs].sort((a, b) => a - b); return { p50: percentile(s, 50), p99: percentile(s, 99) }; };
const ms = (x: number) => (x < 0.1 ? `${(x * 1000).toFixed(2)} µs` : `${x.toFixed(2)} ms`);

const server = spawn(process.execPath, ['--import', 'tsx', 'src/server.ts'], {
  env: { ...process.env, PORT: String(PORT), PRISM_LOG: 'silent', ROLLUP_INTERVAL_MS: '3600000', MAX_STREAM_LENGTH: '1000000' },
  stdio: 'inherit',
});
process.on('exit', () => server.kill()); // never leave the child server running, even on a crash
for (let i = 0; ; i++) {
  try { if ((await fetch(`${URL}/health`)).ok) break; } catch { /* not up yet */ }
  if (i > 100) throw new Error('bench server did not start');
  await new Promise((r) => setTimeout(r, 200));
}

async function api(key: string, method: string, path: string, body?: unknown) {
  const r = await fetch(URL + path, { method, headers: { 'content-type': 'application/json', authorization: `Bearer ${key}` }, body: body ? JSON.stringify(body) : undefined });
  const data = await r.json();
  if (!r.ok) throw new Error(`${method} ${path}: ${JSON.stringify(data)}`);
  return data;
}

const project = await api('prism-root-dev-key', 'POST', '/api/projects', { key: `bench-${Date.now().toString(36)}`, name: 'Bench', environments: ['bench'], approvalIn: [] });
const env = project.environments[0];
const base = `/api/envs/${env.id}`;
const bool = [{ key: 'on', value: true }, { key: 'off', value: false }];
const rule = (i: number) => ({ id: `r${i}`, condition: { all: [{ attribute: 'country', op: 'in', values: ['IN', 'BR'] }, { attribute: 'age', op: 'gt', values: [20 + i] }] }, serve: { variation: 'on' } });
for (let f = 0; f < 20; f++) {
  await api(env.keys.admin, 'PUT', `${base}/flags/flag-${f}`, { type: 'boolean', variations: bool, enabled: true, offVariation: 'off', salt: `s${f}`, rules: [rule(1), rule(2), rule(3)], fallthrough: { rollout: [{ variation: 'on', weight: 2500 }, { variation: 'off', weight: 7500 }] } });
}
const ctxs = Array.from({ length: 10_000 }, (_, i) => ({ key: `user-${i}`, attributes: { country: ['IN', 'US', 'BR', 'DE'][i % 4], age: 18 + (i % 50) } }));

say('# Prism benchmarks');
say();
say(`Measured ${new Date().toISOString()} by \`npm run bench\`. Raw output; numbers vary run to run.`);
say(`Machine: ${os.cpus()[0]?.model} (${os.cpus().length} logical cores), ${(os.totalmem() / 2 ** 30).toFixed(1)} GiB RAM, ${os.type()} ${os.release()}, Node ${process.version}`);
say('Postgres 16 and Redis 7 in Docker Desktop on the same machine. Config: 20 flags, 3 rules each + percentage rollout.');
say();

// 1. Local SDK evaluation -------------------------------------------------------------------
{
  const cfg = await api(env.keys.server, 'GET', '/v1/config');
  const client = new PrismClient({ baseUrl: URL, sdkKey: env.keys.server, bootstrap: cfg, auditSampleRate: 0, flushIntervalMs: 3_600_000 });
  const compiled = compile(cfg.doc, cfg.version);
  for (let i = 0; i < 50_000; i++) client.variation(`flag-${i % 20}`, ctxs[i % 10_000], false); // warm-up
  const lat: number[] = [];
  for (let i = 0; i < 200_000; i++) {
    const t = process.hrtime.bigint();
    client.variation(`flag-${i % 20}`, ctxs[i % 10_000], false);
    lat.push(Number(process.hrtime.bigint() - t) / 1e6);
  }
  const N = 1_000_000;
  let t0 = performance.now();
  for (let i = 0; i < N; i++) client.variation(`flag-${i % 20}`, ctxs[i % 10_000], false);
  const sdkOps = N / ((performance.now() - t0) / 1000);
  t0 = performance.now();
  for (let i = 0; i < N; i++) evaluate(compiled, `flag-${i % 20}`, ctxs[i % 10_000]);
  const engineOps = N / ((performance.now() - t0) / 1000);
  const s = stats(lat);
  say('## 1. Local SDK evaluation (no network)');
  say(`- SDK variation(): p50 ${ms(s.p50)}, p99 ${ms(s.p99)} (200,000 timed calls, includes exposure dedupe)`);
  say(`- throughput: ${Math.round(sdkOps).toLocaleString('en-US')} evaluations/s via SDK, ${Math.round(engineOps).toLocaleString('en-US')}/s raw engine (1,000,000 calls, single thread)`);
  say();
  (client as unknown as { events: { buffer: unknown[] } }).events.buffer.length = 0;
  await client.close();
}

// 2. /v1/evaluate per cache tier -------------------------------------------------------------
say('## 2. POST /v1/evaluate (1 flag, sequential requests, keep-alive)');
for (const mode of ['memory', 'redis', 'none']) {
  const lat: number[] = [];
  for (let i = 0; i < 2300; i++) {
    const t = performance.now();
    const r = await fetch(`${URL}/v1/evaluate?cache=${mode}`, { method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${env.keys.client}` }, body: JSON.stringify({ context: ctxs[i % 10_000], flags: ['flag-3'] }) });
    await r.json();
    if (i >= 300) lat.push(performance.now() - t); // first 300 = warm-up
  }
  const s = stats(lat);
  const label = { memory: 'in-process cache (default)', redis: 'Redis cache only', none: 'no cache (Postgres every request)' }[mode];
  say(`- ${label}: p50 ${ms(s.p50)}, p99 ${ms(s.p99)} (2,000 requests)`);
}
say();

// 3. Config propagation via SSE ---------------------------------------------------------------
{
  const client = new PrismClient({ baseUrl: URL, sdkKey: env.keys.server, auditSampleRate: 0, flushIntervalMs: 3_600_000 });
  await client.init();
  while (!client.streamConnected) await new Promise((r) => setTimeout(r, 20));
  const lat: number[] = [];
  for (let i = 0; i < 50; i++) {
    const got = new Promise<void>((resolve) => client.onUpdate(() => resolve()));
    const t = performance.now();
    await api(env.keys.admin, 'POST', `${base}/flags/flag-0/kill`, { on: i % 2 === 0 });
    await got;
    lat.push(performance.now() - t);
  }
  const s = stats(lat);
  say('## 3. Config propagation (publish API call -> SDK has the new version via SSE)');
  say(`- p50 ${ms(s.p50)}, p99 ${ms(s.p99)} over 50 publishes (includes the publish transaction, Redis pub/sub, SSE push)`);
  say();
  await client.close();
}

// 4. Ingestion -------------------------------------------------------------------------------
{
  const TOTAL = 200_000;
  const BATCH = 500;
  const CONC = 8;
  const before = Number((await pool.query('SELECT count(*) FROM events WHERE env_id = $1', [env.id])).rows[0].count);
  const batches = Array.from({ length: TOTAL / BATCH }, (_, b) =>
    JSON.stringify({ events: Array.from({ length: BATCH }, (_, i) => ({ id: randomUUID(), type: 'conversion', key: 'purchase', value: 10, ts: new Date().toISOString(), context: { key: `user-${(b * BATCH + i) % 10_000}` } })) }));
  const t0 = performance.now();
  let next = 0;
  await Promise.all(Array.from({ length: CONC }, async () => {
    while (next < batches.length) {
      const body = batches[next++];
      for (;;) {
        const r = await fetch(`${URL}/v1/events`, { method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${env.keys.server}` }, body });
        await r.text();
        if (r.status === 202) break;
        await new Promise((res) => setTimeout(res, 200)); // backpressure: retry
      }
    }
  }));
  const accepted = performance.now();
  while (Number((await pool.query('SELECT count(*) FROM events WHERE env_id = $1', [env.id])).rows[0].count) - before < TOTAL) await new Promise((r) => setTimeout(r, 50));
  const drained = performance.now();
  say(`## 4. Event ingestion (${TOTAL.toLocaleString('en-US')} conversion events, batches of ${BATCH}, ${CONC} concurrent senders)`);
  say(`- API accepted ${Math.round(TOTAL / ((accepted - t0) / 1000)).toLocaleString('en-US')} events/s (validated + written to the Redis Stream)`);
  say(`- end to end into Postgres: ${Math.round(TOTAL / ((drained - t0) / 1000)).toLocaleString('en-US')} events/s; backlog drained ${ms(drained - accepted)} after the last request was accepted`);
  say();
}

// 5. Results with 1M events --------------------------------------------------------------------
{
  await api(env.keys.admin, 'POST', `${base}/metrics`, { key: 'buy', type: 'conversion', eventKey: 'buy' });
  await api(env.keys.admin, 'POST', `${base}/metrics`, { key: 'spend', type: 'mean', eventKey: 'buy' });
  await api(env.keys.admin, 'POST', `${base}/experiments`, { key: 'big', flagKey: 'flag-1', variants: [{ variation: 'off', weight: 5000 }, { variation: 'on', weight: 5000 }], primaryMetric: 'buy', secondaryMetrics: ['spend'] });
  // Left in status 'draft' on purpose: other Prism processes sharing this database (e.g. `npm run dev`)
  // roll up every RUNNING experiment, and would compete with the measurement.
  const t0 = performance.now();
  await pool.query(`INSERT INTO exposures (env_id, experiment_key, unit_key, variation, flag_key, first_ts)
    SELECT $1, 'big', 'bu-' || g, CASE WHEN g % 2 = 0 THEN 'off' ELSE 'on' END, 'flag-1', now() - interval '1 day' FROM generate_series(1, 200000) g`, [env.id]);
  await pool.query(`INSERT INTO events (id, env_id, type, event_key, user_key, value, ts)
    SELECT gen_random_uuid(), $1, 'conversion', 'buy', 'bu-' || (1 + (g::bigint * 7919) % 200000), 1 + g % 50, now() - interval '1 hour' FROM generate_series(1, 1000000) g`, [env.id]);
  await pool.query('ANALYZE exposures; ANALYZE events');
  const load = performance.now() - t0;
  const times: number[] = [];
  for (let i = 0; i < 3; i++) { const t = performance.now(); await rollupExperiment(env.id, 'big'); times.push(performance.now() - t); }
  const reads: number[] = [];
  for (let i = 0; i < 20; i++) { const t = performance.now(); await buildReport(env.id, 'big'); reads.push(performance.now() - t); }
  // Diagnostic: the rollup's per-unit aggregation under default vs raised work_mem.
  const diag: string[] = [];
  for (const wm of ['4MB', '64MB']) {
    const c = await pool.connect();
    try {
      await c.query('BEGIN');
      await c.query(`SET LOCAL work_mem = '${wm}'`);
      const plan = await c.query(`EXPLAIN (ANALYZE, FORMAT JSON) SELECT x.variation, x.unit_key, COUNT(ev.id), SUM(ev.value)
        FROM exposures x LEFT JOIN events ev ON ev.env_id = x.env_id AND ev.event_key = 'buy' AND ev.user_key = x.unit_key AND ev.ts >= x.first_ts
        WHERE x.env_id = $1 AND x.experiment_key = 'big' GROUP BY x.variation, x.unit_key`, [env.id]);
      await c.query('COMMIT');
      const text = JSON.stringify(plan.rows[0]['QUERY PLAN']);
      const spilled = /"Disk Usage"|"Hash Batches":\s*[2-9]|"Sort Method":\s*"external/.test(text) || /"Planned Partitions":\s*[1-9]/.test(text) || /"HashAgg Batches":\s*[2-9]/.test(text);
      diag.push(`work_mem ${wm}: ${ms(plan.rows[0]['QUERY PLAN'][0]['Execution Time'])}, spilled to disk: ${spilled ? 'yes' : 'no'}`);
    } finally {
      c.release();
    }
  }
  say('## 5. Experiment results: 200,000 exposed users, 1,000,000 events, 2 metrics');
  say(`- bulk load via SQL (setup, not measured as a feature): ${(load / 1000).toFixed(1)} s`);
  say(`- rollup recompute (both metrics, from raw events): median ${ms(stats(times).p50)} over 3 runs`);
  say(`- results report from rollups (SRM + power + tests): p50 ${ms(stats(reads).p50)} over 20 runs`);
  say(`- diagnostic, one metric's per-unit aggregation (EXPLAIN ANALYZE): ${diag.join('; ')}`);
  say();
}

// 6. Simulation over 50k users ------------------------------------------------------------------
{
  await pool.query(`INSERT INTO contexts (env_id, user_key, attributes, last_seen)
    SELECT $1, 'sim-' || g, jsonb_build_object('country', (ARRAY['IN','US','BR','DE'])[1 + g % 4], 'age', 18 + g % 50), now() FROM generate_series(1, 50000) g
    ON CONFLICT DO NOTHING`, [env.id]);
  const flag = await api(env.keys.admin, 'GET', `${base}/flags/flag-5`);
  const draft = await api(env.keys.admin, 'POST', `${base}/drafts`, { changes: { flags: { 'flag-5': { ...flag, fallthrough: { rollout: [{ variation: 'on', weight: 5000 }, { variation: 'off', weight: 5000 }] } } } } });
  const runs: number[] = [];
  let report: { sampledUsers: number; flags: Array<{ changed: number }> } | null = null;
  for (let i = 0; i < 5; i++) {
    const t = performance.now();
    report = await api(env.keys.admin, 'POST', `${base}/simulate`, { draftId: draft.id, flag: 'flag-5', sample: 50_000 });
    runs.push(performance.now() - t);
  }
  say('## 6. Change-impact simulation');
  say(`- ${report!.sampledUsers.toLocaleString('en-US')} users, current vs draft: median ${ms(stats(runs).p50)} end to end over 5 runs (${report!.flags[0].changed.toLocaleString('en-US')} users would change variant)`);
  say();
}

// Cleanup bulk data (config versions are immutable and small, so they stay).
await pool.query('DELETE FROM events WHERE env_id = $1', [env.id]);
await pool.query('DELETE FROM exposures WHERE env_id = $1', [env.id]);
await pool.query('DELETE FROM contexts WHERE env_id = $1', [env.id]);
fs.writeFileSync('docs/benchmarks.md', out.join('\n') + '\n');
console.log('\nwrote docs/benchmarks.md');
server.kill();
await pool.end();
redis.disconnect();
