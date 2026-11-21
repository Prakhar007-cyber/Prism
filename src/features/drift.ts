/**
 * features/drift.ts - Feature C (runtime half): auditing SDK evaluations against the reference engine.
 *
 * SDKs send a small random sample of their evaluations as `eval_sample` events: inputs (context),
 * the config version they used, and their answer (variation + bucket). The consumer calls
 * auditSamples() with them. We load that exact config version (immutable, so it is the same
 * document the SDK had), re-evaluate with the reference engine, and compare.
 * Any difference is a drift incident: a bug in an SDK port (hashing, an operator, rule order...).
 *
 * The offline half of feature C is the conformance suite (scripts/gen-conformance.ts), which both
 * SDKs must pass in CI. Sampling catches what the suite missed, in production, on real inputs.
 */
import type { PoolClient } from 'pg';
import { pool } from '../db';
import { evaluate } from '../core/evaluate';
import { getCompiledVersion } from '../store/cache';
import { inc } from '../metrics';
import type { IngestEvent } from '../routes/events';

type Sample = { envId: number; event: Extract<IngestEvent, { type: 'eval_sample' }> };

export async function auditSamples(c: PoolClient, samples: Sample[]): Promise<void> {
  const perEnv = new Map<number, { checked: number; mismatched: number }>();
  for (const { envId, event } of samples) {
    let compiled;
    try {
      compiled = await getCompiledVersion(envId, event.configVersion);
    } catch {
      inc('drift_unverifiable_total'); // SDK claims a version this environment never published
      continue;
    }
    const ref = evaluate(compiled, event.flagKey, event.context);
    const bucketDiffers = event.bucket != null && ref.bucket !== undefined && event.bucket !== ref.bucket;
    const mismatch = ref.variation !== event.variation || bucketDiffers;
    const stat = perEnv.get(envId) ?? { checked: 0, mismatched: 0 };
    stat.checked++;
    if (mismatch) {
      stat.mismatched++;
      await c.query(
        `INSERT INTO drift_incidents (env_id, flag_key, config_version, sdk, context, sdk_variation, server_variation, sdk_bucket, server_bucket)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)`,
        [
          envId,
          event.flagKey,
          event.configVersion,
          event.sdk,
          JSON.stringify(event.context),
          event.variation,
          ref.variation,
          event.bucket ?? null,
          ref.bucket ?? null,
        ],
      );
    }
    perEnv.set(envId, stat);
  }
  for (const [envId, s] of perEnv) {
    await c.query(
      `INSERT INTO drift_checks (env_id, checked, mismatched) VALUES ($1, $2, $3)
       ON CONFLICT (env_id) DO UPDATE SET checked = drift_checks.checked + $2, mismatched = drift_checks.mismatched + $3`,
      [envId, s.checked, s.mismatched],
    );
    inc('drift_checks_total', s.checked);
    inc('drift_mismatches_total', s.mismatched);
  }
}

export async function driftReport(envId: number, limit = 20) {
  const totals = (await pool.query('SELECT checked, mismatched FROM drift_checks WHERE env_id = $1', [envId]))
    .rows[0] ?? { checked: 0, mismatched: 0 };
  const bySdk = (
    await pool.query(
      `SELECT sdk, flag_key AS "flagKey", count(*)::int AS incidents, max(detected_at) AS "lastSeen"
       FROM drift_incidents WHERE env_id = $1 GROUP BY sdk, flag_key ORDER BY incidents DESC`,
      [envId],
    )
  ).rows;
  const recent = (
    await pool.query(
      `SELECT id, sdk, flag_key AS "flagKey", config_version AS "configVersion", context, sdk_variation AS "sdkVariation",
              server_variation AS "serverVariation", sdk_bucket AS "sdkBucket", server_bucket AS "serverBucket", detected_at AS "detectedAt"
       FROM drift_incidents WHERE env_id = $1 ORDER BY id DESC LIMIT $2`,
      [envId, limit],
    )
  ).rows;
  return {
    checked: totals.checked,
    mismatched: totals.mismatched,
    mismatchRate: totals.checked ? totals.mismatched / totals.checked : 0,
    status: totals.checked === 0 ? 'no samples yet' : totals.mismatched === 0 ? 'no drift detected' : 'DRIFT DETECTED',
    bySdk,
    recent,
  };
}
