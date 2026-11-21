/**
 * pipeline/rollup.ts - maintains per-experiment, per-metric, per-variant aggregates.
 *
 * For each unit exposed to an experiment, we compute that unit's metric value using only events
 * AFTER its first exposure (events before exposure cannot have been caused by the variant):
 *   conversion: 1 if the unit had at least one matching event, else 0
 *   count:      number of matching events
 *   mean:       sum of matching event values
 * Then, per variant, we store n (units), sum(v), sum(v^2) and converters. Those sufficient
 * statistics are all the z-test and Welch t-test need: mean = sum/n and
 * variance = (sum_sq - sum^2/n) / (n-1). Results queries never scan raw events.
 *
 * Trade-off: each run recomputes an experiment's rollup from scratch (simple and always correct,
 * including late-arriving events) rather than updating incrementally. The join uses the
 * (env, event_key, unit, ts) indexes. Measured cost is in docs/benchmarks.md.
 */
import { pool, tx } from '../db';
import { config, repeatWithoutOverlap } from '../config';

const UNIT_COLUMN = { user: 'user_key', org: 'org_key', device: 'device_key' } as const;

export async function rollupExperiment(envId: number, experimentKey: string): Promise<void> {
  const exp = (
    await pool.query(
      `SELECT e.unit, e.primary_metric, e.secondary_metrics, e.stopped_at FROM experiments e WHERE env_id = $1 AND key = $2`,
      [envId, experimentKey],
    )
  ).rows[0];
  if (!exp) return;
  const metricKeys: string[] = [exp.primary_metric, ...exp.secondary_metrics];
  const metrics = (
    await pool.query('SELECT key, type, event_key FROM metrics WHERE env_id = $1 AND key = ANY($2)', [
      envId,
      metricKeys,
    ])
  ).rows;
  const unitCol = UNIT_COLUMN[exp.unit as keyof typeof UNIT_COLUMN]; // whitelisted, safe to interpolate

  await tx(async (c) => {
    // The per-unit GROUP BY hashes every (exposure, event) pair; the default 4 MB work_mem makes
    // that spill to disk at ~1M events. 64 MB for this transaction only keeps it in memory.
    await c.query(`SET LOCAL work_mem = '64MB'`);
    for (const m of metrics) {
      const rows = await c.query(
        `WITH per_unit AS (
           SELECT x.variation, x.unit_key, COUNT(ev.id) AS cnt, COALESCE(SUM(ev.value), 0) AS total
           FROM exposures x
           LEFT JOIN events ev ON ev.env_id = x.env_id AND ev.event_key = $3 AND ev.${unitCol} = x.unit_key
                AND ev.ts >= x.first_ts AND ($5::timestamptz IS NULL OR ev.ts <= $5)
           WHERE x.env_id = $1 AND x.experiment_key = $2
           GROUP BY x.variation, x.unit_key
         ), valued AS (
           SELECT variation, cnt,
             CASE $4 WHEN 'conversion' THEN (cnt > 0)::int::float8 WHEN 'count' THEN cnt::float8 ELSE total END AS v
           FROM per_unit
         )
         SELECT variation, COUNT(*) AS units, SUM(v) AS total, SUM(v * v) AS total_sq,
                COUNT(*) FILTER (WHERE cnt > 0) AS converters
         FROM valued GROUP BY variation`,
        [envId, experimentKey, m.event_key, m.type, exp.stopped_at],
      );
      await c.query('DELETE FROM experiment_rollups WHERE env_id = $1 AND experiment_key = $2 AND metric_key = $3', [
        envId,
        experimentKey,
        m.key,
      ]);
      for (const r of rows.rows) {
        await c.query(
          `INSERT INTO experiment_rollups (env_id, experiment_key, metric_key, variation, units, total, total_sq, converters)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
          [envId, experimentKey, m.key, r.variation, r.units, r.total, r.total_sq, r.converters],
        );
      }
    }
  });
}

/** Rolls up every running experiment, plus ones stopped in the last day (late events). */
export async function rollupAll(): Promise<number> {
  const exps = await pool.query(
    `SELECT env_id, key FROM experiments
     WHERE status = 'running' OR (status = 'stopped' AND stopped_at > now() - interval '1 day')`,
  );
  for (const e of exps.rows) await rollupExperiment(e.env_id, e.key);
  return exps.rowCount ?? 0;
}

export function startRollups(): () => void {
  return repeatWithoutOverlap('rollup', config.ROLLUP_INTERVAL_MS, rollupAll);
}
