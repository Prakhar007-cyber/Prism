/**
 * features/interactions.ts - Feature D: do two overlapping experiments distort each other?
 *
 * Experiments in DIFFERENT layers can share users. Usually that is fine (randomization is
 * independent), but if experiment B's treatment changes how users respond to experiment A's
 * treatment, A's measured effect depends on which B variant the user saw: an interaction.
 *
 * For a pair (A measured on its primary metric, B as the "moderator") we split A's exposed units
 * into 4 cells by (A variant, B variant) and compute
 *     effect_when_B_control   = mean(A=treat, B=control) - mean(A=control, B=control)
 *     effect_when_B_treatment = mean(A=treat, B=treat)   - mean(A=control, B=treat)
 *     difference (diff-in-diff) = effect_when_B_treatment - effect_when_B_control
 * The four cells are independent samples, so Var(difference) = sum over cells of variance/n, and
 * z = difference / sqrt(Var). Two-sided p-value from the normal distribution.
 *
 * Many pairs means many tests, so we apply a Bonferroni correction across all tests run. If any
 * cell has fewer than `minCell` units we say "not enough data" instead of guessing. Interaction
 * tests have much less power than main-effect tests (each cell holds only ~1/4 of the overlap).
 */
import { pool } from '../db';
import { normalCdf } from '../stats/math';
import { summarize } from '../stats/tests';

export interface Cell {
  n: number;
  sum: number;
  sumSq: number;
}

export interface InteractionStat {
  status: 'ready' | 'not_enough_data';
  effectWhenBControl: number | null;
  effectWhenBTreatment: number | null;
  difference: number | null;
  z: number | null;
  pValue: number | null;
  minCellSize: number;
}

/** Pure diff-in-diff z-test over the four cells; exported for unit tests with planted data. */
export function interactionTest(
  cells: { aC_bC?: Cell; aT_bC?: Cell; aC_bT?: Cell; aT_bT?: Cell },
  minCell = 200,
): InteractionStat {
  const list = [cells.aC_bC, cells.aT_bC, cells.aC_bT, cells.aT_bT];
  const minCellSize = Math.min(...list.map((c) => c?.n ?? 0));
  if (minCellSize < minCell) {
    return {
      status: 'not_enough_data',
      effectWhenBControl: null,
      effectWhenBTreatment: null,
      difference: null,
      z: null,
      pValue: null,
      minCellSize,
    };
  }
  const [cc, tc, ct, tt] = list.map((c) => summarize(c!.n, c!.sum, c!.sumSq));
  const e0 = tc.mean - cc.mean;
  const e1 = tt.mean - ct.mean;
  const diff = e1 - e0;
  const se = Math.sqrt([cc, tc, ct, tt].reduce((s, c) => s + c.variance / c.n, 0));
  const z = se === 0 ? 0 : diff / se;
  return {
    status: 'ready',
    effectWhenBControl: e0,
    effectWhenBTreatment: e1,
    difference: diff,
    z,
    pValue: 2 * (1 - normalCdf(Math.abs(z))),
    minCellSize,
  };
}

const UNIT_COLUMN = { user: 'user_key', org: 'org_key', device: 'device_key' } as const;

interface Exp {
  key: string;
  unit: keyof typeof UNIT_COLUMN;
  layer_key: string | null;
  variants: { variation: string }[];
  primary_metric: string;
}

/** Per (A variant, B variant) cell sufficient statistics of A's primary metric. */
async function cellsFor(envId: number, a: Exp, b: Exp): Promise<Map<string, Cell>> {
  const metric = (
    await pool.query('SELECT type, event_key FROM metrics WHERE env_id = $1 AND key = $2', [envId, a.primary_metric])
  ).rows[0];
  const col = UNIT_COLUMN[a.unit];
  const r = await pool.query(
    `WITH pairs AS (
       SELECT xa.variation AS va, xb.variation AS vb, xa.unit_key, xa.first_ts
       FROM exposures xa JOIN exposures xb ON xb.env_id = xa.env_id AND xb.unit_key = xa.unit_key AND xb.experiment_key = $3
       WHERE xa.env_id = $1 AND xa.experiment_key = $2
     ), per_unit AS (
       SELECT p.va, p.vb, p.unit_key, COUNT(ev.id) AS cnt, COALESCE(SUM(ev.value), 0) AS total
       FROM pairs p LEFT JOIN events ev ON ev.env_id = $1 AND ev.event_key = $4 AND ev.${col} = p.unit_key AND ev.ts >= p.first_ts
       GROUP BY p.va, p.vb, p.unit_key
     ), valued AS (
       SELECT va, vb, CASE $5 WHEN 'conversion' THEN (cnt > 0)::int::float8 WHEN 'count' THEN cnt::float8 ELSE total END AS v FROM per_unit
     )
     SELECT va, vb, COUNT(*)::int AS n, SUM(v) AS sum, SUM(v * v) AS sum_sq FROM valued GROUP BY va, vb`,
    [envId, a.key, b.key, metric.event_key, metric.type],
  );
  return new Map(r.rows.map((row) => [`${row.va}|${row.vb}`, { n: row.n, sum: row.sum, sumSq: row.sum_sq }]));
}

export async function detectInteractions(envId: number, opts: { alpha?: number; minCell?: number } = {}) {
  const alpha = opts.alpha ?? 0.05;
  const minCell = opts.minCell ?? 200;
  const exps: Exp[] = (
    await pool.query(
      `SELECT key, unit, layer_key, variants, primary_metric FROM experiments WHERE env_id = $1 AND status = 'running' ORDER BY key`,
      [envId],
    )
  ).rows;
  const raw = [];
  for (let i = 0; i < exps.length; i++) {
    for (let j = 0; j < exps.length; j++) {
      const a = exps[i];
      const b = exps[j];
      if (i === j || a.unit !== b.unit) continue; // different units cannot be matched unit-by-unit
      if (a.layer_key !== null && a.layer_key === b.layer_key) continue; // same layer => never overlap
      const cells = await cellsFor(envId, a, b);
      const overlap = [...cells.values()].reduce((s, c) => s + c.n, 0);
      if (overlap === 0) continue;
      const aC = a.variants[0].variation;
      const bC = b.variants[0].variation;
      for (const aT of a.variants.slice(1).map((v) => v.variation)) {
        for (const bT of b.variants.slice(1).map((v) => v.variation)) {
          const stat = interactionTest(
            {
              aC_bC: cells.get(`${aC}|${bC}`),
              aT_bC: cells.get(`${aT}|${bC}`),
              aC_bT: cells.get(`${aC}|${bT}`),
              aT_bT: cells.get(`${aT}|${bT}`),
            },
            minCell,
          );
          raw.push({
            measured: a.key,
            metric: a.primary_metric,
            moderator: b.key,
            aTreatment: aT,
            bTreatment: bT,
            overlap,
            ...stat,
          });
        }
      }
    }
  }
  const tests = raw.filter((r) => r.status === 'ready').length;
  const adjustedAlpha = alpha / Math.max(1, tests);
  return {
    alpha,
    correction: 'bonferroni',
    testsRun: tests,
    adjustedAlpha,
    results: raw.map((r) => ({
      ...r,
      flagged: r.status === 'ready' && (r.pValue as number) < adjustedAlpha,
      message:
        r.status !== 'ready'
          ? `not enough data: smallest cell has ${r.minCellSize} units (need ${minCell})`
          : (r.pValue as number) < adjustedAlpha
            ? `POSSIBLE INTERACTION: "${r.measured}" effect is ${fmt(r.effectWhenBControl)} when "${r.moderator}"=control but ${fmt(r.effectWhenBTreatment)} when "${r.moderator}"=${r.bTreatment}`
            : 'no evidence of interaction (absence of evidence is not proof of absence; interaction tests have low power)',
    })),
  };
}

const fmt = (x: number | null) => (x === null ? 'n/a' : (x >= 0 ? '+' : '') + x.toFixed(4));
