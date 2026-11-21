/**
 * stats/results.ts - turns rollups into an honest experiment report.
 *
 * Order of checks, from "can I trust anything?" to "what is the effect?":
 *   1. SRM: chi-square of exposed units per variant vs configured weights. If it fails, the
 *      report is marked untrustworthy whatever the metrics say.
 *   2. Peeking guard: for each metric, the required units per variant come from a power
 *      calculation (alpha with Bonferroni, power, the experiment's MDE, and the control's
 *      observed baseline/variance). Until every variant reaches it, comparisons are withheld and
 *      the metric says "not enough data" with progress.
 *   3. Comparisons: every treatment vs control (the first variant), z-test for conversion metrics
 *      and Welch's t-test for count/mean metrics, at the Bonferroni-adjusted alpha.
 * All results are labelled fixed-horizon: valid for one look at the planned sample size.
 */
import { pool } from '../db';
import { notFound } from '../http';
import {
  bonferroni,
  srmTest,
  summarize,
  twoProportionZTest,
  welchTTest,
  type Comparison,
  type SrmResult,
} from './tests';
import { sampleSizeMean, sampleSizeProportion } from './power';

interface VariantRow {
  variation: string;
  units: number;
  total: number;
  total_sq: number;
  converters: number;
}

export interface MetricReport {
  key: string;
  type: string;
  primary: boolean;
  requiredPerVariant: number | null;
  ready: boolean;
  message: string;
  variants: Array<{ variation: string; units: number; value: number; progress: number | null }>;
  comparisons: Array<{ variation: string; vs: string } & Comparison> | null;
}

export interface ExperimentReport {
  experiment: string;
  status: string;
  analysis: { method: 'fixed-horizon'; note: string };
  srm: SrmResult & { warning: string | null };
  trustworthy: boolean;
  metrics: MetricReport[];
}

const MIN_UNITS = 100; // never compute a verdict on fewer units, whatever the power analysis says

export async function buildReport(envId: number, experimentKey: string): Promise<ExperimentReport> {
  const exp = (await pool.query('SELECT * FROM experiments WHERE env_id = $1 AND key = $2', [envId, experimentKey]))
    .rows[0];
  if (!exp) throw notFound(`experiment "${experimentKey}"`);
  const variants: { variation: string; weight: number }[] = exp.variants;
  const control = variants[0].variation;
  const alpha = bonferroni(exp.alpha, variants.length - 1);

  // Exposed units per variant: the rollup already has them (units of the primary metric), so the
  // report never scans the exposures table. Before the first rollup, count exposures directly.
  let counts = await pool.query(
    'SELECT variation, units::int AS n FROM experiment_rollups WHERE env_id = $1 AND experiment_key = $2 AND metric_key = $3',
    [envId, experimentKey, exp.primary_metric],
  );
  if (counts.rowCount === 0) {
    counts = await pool.query(
      'SELECT variation, count(*)::int AS n FROM exposures WHERE env_id = $1 AND experiment_key = $2 GROUP BY variation',
      [envId, experimentKey],
    );
  }
  const exposed = new Map<string, number>(counts.rows.map((r) => [r.variation, r.n]));
  const srm = srmTest(
    variants.map((v) => exposed.get(v.variation) ?? 0),
    variants.map((v) => v.weight),
  );
  const srmWarning = srm.mismatch
    ? `SAMPLE RATIO MISMATCH (p = ${srm.pValue.toExponential(2)}): observed ${srm.observed.join(' / ')} units vs expected ` +
      `${srm.expected.map((e) => Math.round(e)).join(' / ')}. Assignment or logging is broken; do not trust these results.`
    : null;

  const metricRows = (
    await pool.query('SELECT key, type FROM metrics WHERE env_id = $1 AND key = ANY($2)', [
      envId,
      [exp.primary_metric, ...exp.secondary_metrics],
    ])
  ).rows;
  const rollups = (
    await pool.query(
      'SELECT metric_key, variation, units, total, total_sq, converters FROM experiment_rollups WHERE env_id = $1 AND experiment_key = $2',
      [envId, experimentKey],
    )
  ).rows;

  const metrics: MetricReport[] = [];
  for (const key of [exp.primary_metric, ...exp.secondary_metrics]) {
    const meta = metricRows.find((m) => m.key === key);
    if (!meta) continue;
    const rows = new Map<string, VariantRow>(rollups.filter((r) => r.metric_key === key).map((r) => [r.variation, r]));
    const ctl = rows.get(control);
    const isConversion = meta.type === 'conversion';

    // Required sample size from the control's observed baseline (or variance).
    let required: number | null = null;
    if (ctl && ctl.units > 1) {
      const s = summarize(ctl.units, ctl.total, ctl.total_sq);
      if (isConversion && s.mean > 0 && s.mean < 1) required = sampleSizeProportion(s.mean, exp.mde, alpha, exp.power);
      if (!isConversion && s.mean !== 0 && s.variance > 0)
        required = sampleSizeMean(Math.sqrt(s.variance), Math.abs(s.mean * exp.mde), alpha, exp.power);
    }
    const need = required === null ? null : Math.max(required, MIN_UNITS);
    const variantReports = variants.map((v) => {
      const r = rows.get(v.variation);
      const units = r?.units ?? 0;
      return {
        variation: v.variation,
        units,
        value: r && units ? r.total / units : 0,
        progress: need ? Math.min(1, units / need) : null,
      };
    });
    const ready = need !== null && variantReports.every((v) => v.units >= need);

    let comparisons: MetricReport['comparisons'] = null;
    if (ready && ctl) {
      comparisons = variants.slice(1).map((v) => {
        const t = rows.get(v.variation) as VariantRow;
        const cmp = isConversion
          ? twoProportionZTest(
              { n: ctl.units, conversions: ctl.converters },
              { n: t.units, conversions: t.converters },
              alpha,
            )
          : welchTTest(summarize(ctl.units, ctl.total, ctl.total_sq), summarize(t.units, t.total, t.total_sq), alpha);
        return { variation: v.variation, vs: control, ...cmp };
      });
    }
    const message = ready
      ? srm.mismatch
        ? 'computed, but invalid because of sample ratio mismatch'
        : 'ready (fixed-horizon analysis at planned sample size)'
      : need === null
        ? 'not enough data: cannot estimate the required sample size yet (no baseline signal in control)'
        : `not enough data: need ${need} units per variant, have ${Math.min(...variantReports.map((v) => v.units))}`;
    metrics.push({
      key,
      type: meta.type,
      primary: key === exp.primary_metric,
      requiredPerVariant: need,
      ready,
      message,
      variants: variantReports,
      comparisons,
    });
  }

  return {
    experiment: experimentKey,
    status: exp.status,
    analysis: {
      method: 'fixed-horizon',
      note: 'p-values and intervals assume ONE look at the planned sample size. Verdicts stay hidden until every variant reaches it. Stopping early on a "significant" result inflates false positives.',
    },
    srm: { ...srm, warning: srmWarning },
    trustworthy: !srm.mismatch,
    metrics,
  };
}
