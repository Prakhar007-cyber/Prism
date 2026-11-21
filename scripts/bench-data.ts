/**
 * scripts/bench-data.ts - the data-volume half of the benchmark suite (called by scripts/bench.ts):
 *   4. ingestion: API accept rate, end-to-end throughput into Postgres, drain lag
 *   5. experiment results with 1,000,000 events: rollup recompute + report query (+ work_mem diagnostic)
 *   6. change simulation over 50,000 users
 * Bulk data is deleted afterwards; the benchmark experiment stays in status 'draft' so other Prism
 * processes sharing the database never roll it up concurrently.
 */
import { randomUUID } from 'node:crypto';
import { pool } from '../src/db';
import { rollupExperiment } from '../src/pipeline/rollup';
import { buildReport } from '../src/stats/results';

export interface BenchContext {
  URL: string;
  env: { id: number; keys: { server: string; admin: string; client: string } };
  base: string;
  // Raw API responses: shapes differ per endpoint and are only read field by field here.
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  api: (key: string, method: string, path: string, body?: unknown) => Promise<any>;
  say: (s?: string) => void;
  ms: (x: number) => string;
  stats: (xs: number[]) => { p50: number; p99: number };
}

export async function runDataBenchmarks({ URL, env, base, api, say, ms, stats }: BenchContext): Promise<void> {
  // 4. Ingestion -------------------------------------------------------------------------------
  {
    const TOTAL = 200_000;
    const BATCH = 500;
    const CONC = 8;
    const before = Number((await pool.query('SELECT count(*) FROM events WHERE env_id = $1', [env.id])).rows[0].count);
    const batches = Array.from({ length: TOTAL / BATCH }, (_, b) =>
      JSON.stringify({
        events: Array.from({ length: BATCH }, (_, i) => ({
          id: randomUUID(),
          type: 'conversion',
          key: 'purchase',
          value: 10,
          ts: new Date().toISOString(),
          context: { key: `user-${(b * BATCH + i) % 10_000}` },
        })),
      }),
    );
    const t0 = performance.now();
    let next = 0;
    await Promise.all(
      Array.from({ length: CONC }, async () => {
        while (next < batches.length) {
          const body = batches[next++];
          for (;;) {
            const r = await fetch(`${URL}/v1/events`, {
              method: 'POST',
              headers: { 'content-type': 'application/json', authorization: `Bearer ${env.keys.server}` },
              body,
            });
            await r.text();
            if (r.status === 202) break;
            await new Promise((res) => setTimeout(res, 200)); // backpressure: retry
          }
        }
      }),
    );
    const accepted = performance.now();
    while (
      Number((await pool.query('SELECT count(*) FROM events WHERE env_id = $1', [env.id])).rows[0].count) - before <
      TOTAL
    )
      await new Promise((r) => setTimeout(r, 50));
    const drained = performance.now();
    say(
      `## 4. Event ingestion (${TOTAL.toLocaleString('en-US')} conversion events, batches of ${BATCH}, ${CONC} concurrent senders)`,
    );
    say(
      `- API accepted ${Math.round(TOTAL / ((accepted - t0) / 1000)).toLocaleString('en-US')} events/s (validated + written to the Redis Stream)`,
    );
    say(
      `- end to end into Postgres: ${Math.round(TOTAL / ((drained - t0) / 1000)).toLocaleString('en-US')} events/s; backlog drained ${ms(drained - accepted)} after the last request was accepted`,
    );
    say();
  }

  // 5. Results with 1M events --------------------------------------------------------------------
  {
    await api(env.keys.admin, 'POST', `${base}/metrics`, { key: 'buy', type: 'conversion', eventKey: 'buy' });
    await api(env.keys.admin, 'POST', `${base}/metrics`, { key: 'spend', type: 'mean', eventKey: 'buy' });
    await api(env.keys.admin, 'POST', `${base}/experiments`, {
      key: 'big',
      flagKey: 'flag-1',
      variants: [
        { variation: 'off', weight: 5000 },
        { variation: 'on', weight: 5000 },
      ],
      primaryMetric: 'buy',
      secondaryMetrics: ['spend'],
    });
    // Left in status 'draft' on purpose: other Prism processes sharing this database (e.g. `npm run dev`)
    // roll up every RUNNING experiment, and would compete with the measurement.
    const t0 = performance.now();
    await pool.query(
      `INSERT INTO exposures (env_id, experiment_key, unit_key, variation, flag_key, first_ts)
      SELECT $1, 'big', 'bu-' || g, CASE WHEN g % 2 = 0 THEN 'off' ELSE 'on' END, 'flag-1', now() - interval '1 day' FROM generate_series(1, 200000) g`,
      [env.id],
    );
    await pool.query(
      `INSERT INTO events (id, env_id, type, event_key, user_key, value, ts)
      SELECT gen_random_uuid(), $1, 'conversion', 'buy', 'bu-' || (1 + (g::bigint * 7919) % 200000), 1 + g % 50, now() - interval '1 hour' FROM generate_series(1, 1000000) g`,
      [env.id],
    );
    await pool.query('ANALYZE exposures; ANALYZE events');
    const load = performance.now() - t0;
    const times: number[] = [];
    for (let i = 0; i < 3; i++) {
      const t = performance.now();
      await rollupExperiment(env.id, 'big');
      times.push(performance.now() - t);
    }
    const reads: number[] = [];
    for (let i = 0; i < 20; i++) {
      const t = performance.now();
      await buildReport(env.id, 'big');
      reads.push(performance.now() - t);
    }
    // Diagnostic: the rollup's per-unit aggregation under default vs raised work_mem.
    const diag: string[] = [];
    for (const wm of ['4MB', '64MB']) {
      const c = await pool.connect();
      try {
        await c.query('BEGIN');
        await c.query(`SET LOCAL work_mem = '${wm}'`);
        const plan = await c.query(
          `EXPLAIN (ANALYZE, FORMAT JSON) SELECT x.variation, x.unit_key, COUNT(ev.id), SUM(ev.value)
          FROM exposures x LEFT JOIN events ev ON ev.env_id = x.env_id AND ev.event_key = 'buy' AND ev.user_key = x.unit_key AND ev.ts >= x.first_ts
          WHERE x.env_id = $1 AND x.experiment_key = 'big' GROUP BY x.variation, x.unit_key`,
          [env.id],
        );
        await c.query('COMMIT');
        const text = JSON.stringify(plan.rows[0]['QUERY PLAN']);
        const spilled =
          /"Disk Usage"|"Hash Batches":\s*[2-9]|"Sort Method":\s*"external/.test(text) ||
          /"Planned Partitions":\s*[1-9]/.test(text) ||
          /"HashAgg Batches":\s*[2-9]/.test(text);
        diag.push(
          `work_mem ${wm}: ${ms(plan.rows[0]['QUERY PLAN'][0]['Execution Time'])}, spilled to disk: ${spilled ? 'yes' : 'no'}`,
        );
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
    await pool.query(
      `INSERT INTO contexts (env_id, user_key, attributes, last_seen)
      SELECT $1, 'sim-' || g, jsonb_build_object('country', (ARRAY['IN','US','BR','DE'])[1 + g % 4], 'age', 18 + g % 50), now() FROM generate_series(1, 50000) g
      ON CONFLICT DO NOTHING`,
      [env.id],
    );
    const flag = await api(env.keys.admin, 'GET', `${base}/flags/flag-5`);
    const draft = await api(env.keys.admin, 'POST', `${base}/drafts`, {
      changes: {
        flags: {
          'flag-5': {
            ...flag,
            fallthrough: {
              rollout: [
                { variation: 'on', weight: 5000 },
                { variation: 'off', weight: 5000 },
              ],
            },
          },
        },
      },
    });
    const runs: number[] = [];
    let report: { sampledUsers: number; flags: Array<{ changed: number }> } | null = null;
    for (let i = 0; i < 5; i++) {
      const t = performance.now();
      report = await api(env.keys.admin, 'POST', `${base}/simulate`, {
        draftId: draft.id,
        flag: 'flag-5',
        sample: 50_000,
      });
      runs.push(performance.now() - t);
    }
    say('## 6. Change-impact simulation');
    say(
      `- ${report!.sampledUsers.toLocaleString('en-US')} users, current vs draft: median ${ms(stats(runs).p50)} end to end over 5 runs (${report!.flags[0].changed.toLocaleString('en-US')} users would change variant)`,
    );
    say();
  }

  // Cleanup bulk data (config versions are immutable and small, so they stay).
  await pool.query('DELETE FROM events WHERE env_id = $1', [env.id]);
  await pool.query('DELETE FROM exposures WHERE env_id = $1', [env.id]);
  await pool.query('DELETE FROM contexts WHERE env_id = $1', [env.id]);
}
