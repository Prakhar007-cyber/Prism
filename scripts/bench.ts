/**
 * scripts/bench.ts - measures Prism on this machine and writes docs/benchmarks.md.
 *
 * The server runs as a separate child process (free port, its own event loop), so client-side
 * timing does not distort server numbers. Everything uses the dev database (bench creates its own
 * project, then deletes its bulk event data at the end). Sections 4-6 live in bench-data.ts. Measured:
 *   1. local SDK evaluation: p50/p99 latency and ops/s
 *   2. POST /v1/evaluate p50/p99 with memory cache, Redis-only cache, and no cache (Postgres)
 *   3. config propagation: publish API call -> SDK receives the new version over SSE
 *   4. ingestion: API accept rate, end-to-end throughput into Postgres, and drain lag
 *   5. experiment results with 1,000,000 events: rollup recompute + report query
 *   6. change simulation over 50,000 users
 * Requires `docker compose up -d`. Usage: npm run bench
 */
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import { pool } from '../src/db';
import { redis } from '../src/redis';
import { percentile } from '../src/metrics';
import { compile, evaluate } from '../src/core/evaluate';
import { PrismClient } from '../packages/sdk-node/src/index';
import { runDataBenchmarks } from './bench-data';

// Ask the OS for a free port so the bench never collides with other local servers.
const PORT = await new Promise<number>((resolve) => {
  const probe = net.createServer().listen(0, '127.0.0.1', () => {
    const { port } = probe.address() as net.AddressInfo;
    probe.close(() => resolve(port));
  });
});
const URL = `http://127.0.0.1:${PORT}`;
const out: string[] = [];
const say = (s = '') => {
  console.log(s);
  out.push(s);
};
const stats = (xs: number[]) => {
  const s = [...xs].sort((a, b) => a - b);
  return { p50: percentile(s, 50), p99: percentile(s, 99) };
};
const ms = (x: number) => (x < 0.1 ? `${(x * 1000).toFixed(2)} µs` : `${x.toFixed(2)} ms`);

const server = spawn(process.execPath, ['--import', 'tsx', 'src/server.ts'], {
  env: {
    ...process.env,
    PORT: String(PORT),
    PRISM_LOG: 'silent',
    ROLLUP_INTERVAL_MS: '3600000',
    MAX_STREAM_LENGTH: '1000000',
  },
  stdio: 'inherit',
});
process.on('exit', () => server.kill()); // never leave the child server running, even on a crash
for (let i = 0; ; i++) {
  try {
    if ((await fetch(`${URL}/health`)).ok) break;
  } catch {
    /* not up yet */
  }
  if (i > 100) throw new Error('bench server did not start');
  await new Promise((r) => setTimeout(r, 200));
}

async function api(key: string, method: string, path: string, body?: unknown) {
  const r = await fetch(URL + path, {
    method,
    headers: { 'content-type': 'application/json', authorization: `Bearer ${key}` },
    body: body ? JSON.stringify(body) : undefined,
  });
  const data = await r.json();
  if (!r.ok) throw new Error(`${method} ${path}: ${JSON.stringify(data)}`);
  return data;
}

const project = await api('prism-root-dev-key', 'POST', '/api/projects', {
  key: `bench-${Date.now().toString(36)}`,
  name: 'Bench',
  environments: ['bench'],
  approvalIn: [],
});
const env = project.environments[0];
const base = `/api/envs/${env.id}`;
const bool = [
  { key: 'on', value: true },
  { key: 'off', value: false },
];
const rule = (i: number) => ({
  id: `r${i}`,
  condition: {
    all: [
      { attribute: 'country', op: 'in', values: ['IN', 'BR'] },
      { attribute: 'age', op: 'gt', values: [20 + i] },
    ],
  },
  serve: { variation: 'on' },
});
for (let f = 0; f < 20; f++) {
  await api(env.keys.admin, 'PUT', `${base}/flags/flag-${f}`, {
    type: 'boolean',
    variations: bool,
    enabled: true,
    offVariation: 'off',
    salt: `s${f}`,
    rules: [rule(1), rule(2), rule(3)],
    fallthrough: {
      rollout: [
        { variation: 'on', weight: 2500 },
        { variation: 'off', weight: 7500 },
      ],
    },
  });
}
const ctxs = Array.from({ length: 10_000 }, (_, i) => ({
  key: `user-${i}`,
  attributes: { country: ['IN', 'US', 'BR', 'DE'][i % 4], age: 18 + (i % 50) },
}));

say('# Prism benchmarks');
say();
say(`Measured ${new Date().toISOString()} by \`npm run bench\`. Raw output; numbers vary run to run.`);
say(
  `Machine: ${os.cpus()[0]?.model} (${os.cpus().length} logical cores), ${(os.totalmem() / 2 ** 30).toFixed(1)} GiB RAM, ${os.type()} ${os.release()}, Node ${process.version}`,
);
say(
  'Postgres 16 and Redis 7 in Docker Desktop on the same machine. Config: 20 flags, 3 rules each + percentage rollout.',
);
say();

// 1. Local SDK evaluation -------------------------------------------------------------------
{
  const cfg = await api(env.keys.server, 'GET', '/v1/config');
  const client = new PrismClient({
    baseUrl: URL,
    sdkKey: env.keys.server,
    bootstrap: cfg,
    auditSampleRate: 0,
    flushIntervalMs: 3_600_000,
  });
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
  say(
    `- throughput: ${Math.round(sdkOps).toLocaleString('en-US')} evaluations/s via SDK, ${Math.round(engineOps).toLocaleString('en-US')}/s raw engine (1,000,000 calls, single thread)`,
  );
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
    const r = await fetch(`${URL}/v1/evaluate?cache=${mode}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${env.keys.client}` },
      body: JSON.stringify({ context: ctxs[i % 10_000], flags: ['flag-3'] }),
    });
    await r.json();
    if (i >= 300) lat.push(performance.now() - t); // first 300 = warm-up
  }
  const s = stats(lat);
  const label = {
    memory: 'in-process cache (default)',
    redis: 'Redis cache only',
    none: 'no cache (Postgres every request)',
  }[mode];
  say(`- ${label}: p50 ${ms(s.p50)}, p99 ${ms(s.p99)} (2,000 requests)`);
}
say();

// 3. Config propagation via SSE ---------------------------------------------------------------
{
  const client = new PrismClient({
    baseUrl: URL,
    sdkKey: env.keys.server,
    auditSampleRate: 0,
    flushIntervalMs: 3_600_000,
  });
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
  say(
    `- p50 ${ms(s.p50)}, p99 ${ms(s.p99)} over 50 publishes (includes the publish transaction, Redis pub/sub, SSE push)`,
  );
  say();
  await client.close();
}

// 4-6. Data-volume benchmarks (ingestion, 1M-event results, 50k-user simulation) + cleanup.
await runDataBenchmarks({ URL, env, base, api, say, ms, stats });

fs.writeFileSync('docs/benchmarks.md', out.join('\n') + '\n');
console.log('\nwrote docs/benchmarks.md');
server.kill();
await pool.end();
redis.disconnect();
