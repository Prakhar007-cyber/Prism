// Phase 6: experiments over the API - layer allocation, start/stop versions, peeking guard,
// significant result, SRM warning.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { pool } from '../../src/db';
import { redis } from '../../src/redis';
import { startServer, type Running } from '../../src/server';
import { findFreeRange } from '../../src/routes/experiments';

let srv: Running;
let base: string;
let admin: string;
let envId: number;

async function call(method: string, path: string, body?: unknown) {
  const r = await fetch(base + path, {
    method,
    headers: { 'content-type': 'application/json', authorization: `Bearer ${admin}` },
    body: body ? JSON.stringify(body) : undefined,
  });
  return { status: r.status, body: await r.json() };
}

/** Inserts synthetic exposures and post-exposure conversions directly (fast, deterministic). */
let seq = 0;
async function seed(exp: string, variation: string, units: number, converters: number) {
  const prefix = `${exp}-${variation}-${seq++}`; // unique unit keys per call
  await pool.query(
    `INSERT INTO exposures (env_id, experiment_key, unit_key, variation, flag_key, first_ts)
     SELECT $1, $2, $3 || '-' || g, $4, 'checkout', now() - interval '1 hour' FROM generate_series(1, $5) g`,
    [envId, exp, prefix, variation, units],
  );
  await pool.query(
    `INSERT INTO events (id, env_id, type, event_key, user_key, value, ts)
     SELECT gen_random_uuid(), $1, 'conversion', 'purchase', $2 || '-' || g, 1, now() FROM generate_series(1, $3) g`,
    [envId, prefix, converters],
  );
}

beforeAll(async () => {
  srv = await startServer({ port: 0, workers: false });
  base = `http://127.0.0.1:${srv.port}`;
  const r = await fetch(`${base}/api/projects`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: 'Bearer prism-root-dev-key' },
    body: JSON.stringify({ key: `exp-${Date.now()}`, name: 'Exp', environments: ['dev'] }),
  });
  const p = await r.json();
  envId = p.environments[0].id;
  admin = p.environments[0].keys.admin;
  const variations = [
    { key: 'control', value: 'old' },
    { key: 'treatment', value: 'new' },
  ];
  for (const key of ['checkout', 'banner', 'search']) {
    expect((await call('POST', `/api/envs/${envId}/flags`, { key, type: 'string', variations })).status).toBe(201);
  }
  await call('POST', `/api/envs/${envId}/metrics`, { key: 'buy', type: 'conversion', eventKey: 'purchase' });
  await call('POST', `/api/envs/${envId}/layers`, { key: 'growth' });
});

afterAll(async () => {
  await srv.close();
  await pool.end();
  redis.disconnect();
});

const variants = [
  { variation: 'control', weight: 5000 },
  { variation: 'treatment', weight: 5000 },
];

describe('experiments', () => {
  it('finds free layer ranges first-fit', () => {
    expect(findFreeRange([], 3000)).toBe(0);
    expect(
      findFreeRange(
        [
          { start: 0, end: 3000 },
          { start: 5000, end: 10000 },
        ],
        2000,
      ),
    ).toBe(3000);
    expect(findFreeRange([{ start: 0, end: 6000 }], 5000)).toBeNull();
  });

  it('allocates non-overlapping ranges in a layer and refuses when the layer is full', async () => {
    const mk = (key: string, flagKey: string) =>
      call('POST', `/api/envs/${envId}/experiments`, {
        key,
        flagKey,
        layer: 'growth',
        variants,
        allocationPercent: 50,
        primaryMetric: 'buy',
        mde: 0.3,
      });
    expect((await mk('e-checkout', 'checkout')).status).toBe(201);
    expect((await mk('e-banner', 'banner')).status).toBe(201);
    expect((await mk('e-search', 'search')).status).toBe(201);
    const a = await call('POST', `/api/envs/${envId}/experiments/e-checkout/start`);
    const b = await call('POST', `/api/envs/${envId}/experiments/e-banner/start`);
    expect(a.body.layer).toMatchObject({ start: 0, end: 5000 });
    expect(b.body.layer).toMatchObject({ start: 5000, end: 10000 });
    expect(b.body.version).toBe(a.body.version + 1);
    const c = await call('POST', `/api/envs/${envId}/experiments/e-search/start`);
    expect(c.status).toBe(409);
    expect(c.body.error.code).toBe('layer_full');
  });

  it('peeking guard: withholds the verdict until the planned sample size is reached', async () => {
    await seed('e-checkout', 'control', 300, 30);
    await seed('e-checkout', 'treatment', 300, 45);
    const r = await call('GET', `/api/envs/${envId}/experiments/e-checkout/results?refresh=1`);
    const m = r.body.metrics[0];
    expect(r.body.analysis.method).toBe('fixed-horizon');
    expect(m.ready).toBe(false);
    expect(m.comparisons).toBeNull();
    expect(m.message).toMatch(/not enough data/);
    expect(m.requiredPerVariant).toBeGreaterThan(1000);
  });

  it('reports a significant lift once enough data exists', async () => {
    await seed('e-checkout', 'control', 1700, 170); // totals: 2000 units, 200 conversions (10%)
    await seed('e-checkout', 'treatment', 1700, 255); // totals: 2000 units, 300 conversions (15%)
    const r = await call('GET', `/api/envs/${envId}/experiments/e-checkout/results?refresh=1`);
    const m = r.body.metrics[0];
    expect(r.body.trustworthy).toBe(true);
    expect(m.ready).toBe(true);
    expect(m.comparisons[0]).toMatchObject({ variation: 'treatment', vs: 'control', significant: true });
    expect(m.comparisons[0].relativeLift).toBeCloseTo(0.5, 5);
  });

  it('flags sample ratio mismatch and marks results untrustworthy', async () => {
    await seed('e-banner', 'control', 2000, 200);
    await seed('e-banner', 'treatment', 2400, 240);
    const r = await call('GET', `/api/envs/${envId}/experiments/e-banner/results?refresh=1`);
    expect(r.body.srm.mismatch).toBe(true);
    expect(r.body.trustworthy).toBe(false);
    expect(r.body.srm.warning).toMatch(/SAMPLE RATIO MISMATCH/);
  });

  it('stop publishes a new version without the experiment; power helper works', async () => {
    const s = await call('POST', `/api/envs/${envId}/experiments/e-banner/stop`);
    expect(s.body.status).toBe('stopped');
    const cfg = await call('GET', `/api/envs/${envId}/versions/${s.body.version}`);
    expect(Object.keys(cfg.body.doc.experiments)).toEqual(['e-checkout']);
    const p = await call('GET', '/api/power?baseline=0.1&mde=0.2&dailyUnits=1000');
    expect(p.body.perVariant).toBe(3841);
    expect(p.body.days).toBe(8);
  });
});
