/**
 * stats/tests.ts - hypothesis tests used to judge experiments (formulas explained in docs/STATS.md).
 *
 *   twoProportionZTest  conversion metrics (did the user convert: yes/no)
 *   welchTTest          mean metrics (revenue per user, events per user); does not assume equal variances
 *   srmTest             sample ratio mismatch: chi-square goodness of fit of unit counts vs configured weights
 *   bonferroni          splits alpha across several treatment-vs-control comparisons
 *
 * All tests are two-sided and fixed-horizon: they are valid when you look at the result ONCE, after
 * the planned sample size is reached. Looking repeatedly and stopping at the first "significant"
 * result inflates false positives, which is why results.ts hides verdicts until then.
 */
import { chiSquareSf, normalCdf, normalQuantile, tCdf, tQuantile } from './math';

export interface Comparison {
  /** treatment - control, in the metric's own unit (proportion or mean). */
  diff: number;
  ciLow: number;
  ciHigh: number;
  /** (treatment - control) / control; null when the control is 0. */
  relativeLift: number | null;
  liftCiLow: number | null;
  liftCiHigh: number | null;
  statistic: number;
  pValue: number;
  alpha: number;
  significant: boolean;
  test: 'two-proportion z-test' | "Welch's t-test";
  df?: number;
}

function liftBounds(diff: number, lo: number, hi: number, control: number) {
  // Approximation: divides the CI of the difference by the observed control value, ignoring the
  // control's own uncertainty. Good enough for display; the decision uses the difference test.
  if (control === 0) return { relativeLift: null, liftCiLow: null, liftCiHigh: null };
  return { relativeLift: diff / control, liftCiLow: lo / control, liftCiHigh: hi / control };
}

/**
 * Two-proportion z-test. Test statistic uses the POOLED proportion (under H0 both groups share
 * one rate); the confidence interval uses the UNPOOLED standard error (each group's own rate).
 */
export function twoProportionZTest(
  control: { n: number; conversions: number },
  treatment: { n: number; conversions: number },
  alpha = 0.05,
): Comparison {
  const p1 = control.conversions / control.n;
  const p2 = treatment.conversions / treatment.n;
  const pooled = (control.conversions + treatment.conversions) / (control.n + treatment.n);
  const sePooled = Math.sqrt(pooled * (1 - pooled) * (1 / control.n + 1 / treatment.n));
  const seUnpooled = Math.sqrt((p1 * (1 - p1)) / control.n + (p2 * (1 - p2)) / treatment.n);
  const diff = p2 - p1;
  const z = sePooled === 0 ? 0 : diff / sePooled;
  const pValue = 2 * (1 - normalCdf(Math.abs(z)));
  const zCrit = normalQuantile(1 - alpha / 2);
  const lo = diff - zCrit * seUnpooled;
  const hi = diff + zCrit * seUnpooled;
  return {
    diff,
    ciLow: lo,
    ciHigh: hi,
    ...liftBounds(diff, lo, hi, p1),
    statistic: z,
    pValue,
    alpha,
    significant: pValue < alpha,
    test: 'two-proportion z-test',
  };
}

export interface MeanSummary {
  n: number;
  mean: number;
  variance: number; // sample variance (n - 1 denominator)
}

/** Builds a MeanSummary from rollup sufficient statistics: n, sum(v), sum(v^2). */
export function summarize(n: number, sum: number, sumSq: number): MeanSummary {
  const mean = n > 0 ? sum / n : 0;
  const variance = n > 1 ? Math.max(0, (sumSq - (sum * sum) / n) / (n - 1)) : 0;
  return { n, mean, variance };
}

/** Welch's t-test with Welch–Satterthwaite degrees of freedom. */
export function welchTTest(control: MeanSummary, treatment: MeanSummary, alpha = 0.05): Comparison {
  const v1 = control.variance / control.n;
  const v2 = treatment.variance / treatment.n;
  const se = Math.sqrt(v1 + v2);
  const diff = treatment.mean - control.mean;
  const df = (v1 + v2) ** 2 / ((v1 * v1) / (control.n - 1) + (v2 * v2) / (treatment.n - 1));
  const t = se === 0 ? 0 : diff / se;
  const safeDf = Number.isFinite(df) && df > 0 ? df : 1;
  const pValue = se === 0 ? 1 : 2 * (1 - tCdf(Math.abs(t), safeDf));
  const tCrit = tQuantile(1 - alpha / 2, safeDf);
  const lo = diff - tCrit * se;
  const hi = diff + tCrit * se;
  return {
    diff,
    ciLow: lo,
    ciHigh: hi,
    ...liftBounds(diff, lo, hi, control.mean),
    statistic: t,
    pValue,
    alpha,
    significant: pValue < alpha,
    test: "Welch's t-test",
    df: safeDf,
  };
}

/** Bonferroni: with m comparisons, test each at alpha / m to keep the overall error rate <= alpha. */
export function bonferroni(alpha: number, comparisons: number): number {
  return alpha / Math.max(1, comparisons);
}

export interface SrmResult {
  chiSquare: number;
  df: number;
  pValue: number;
  observed: number[];
  expected: number[];
  /** True when p < threshold (default 0.001, a common industry convention for SRM alarms). */
  mismatch: boolean;
}

/**
 * Sample ratio mismatch: if you configured 50/50 but observe 5,000 vs 5,400 units, something in
 * assignment or logging is broken (bots, redirects, crashes in one variant...), and the metric
 * comparison cannot be trusted no matter how significant it looks.
 */
export function srmTest(observed: number[], weights: number[], threshold = 0.001): SrmResult {
  const total = observed.reduce((a, b) => a + b, 0);
  const wSum = weights.reduce((a, b) => a + b, 0);
  const expected = weights.map((w) => (total * w) / wSum);
  let chi = 0;
  for (let i = 0; i < observed.length; i++) if (expected[i] > 0) chi += (observed[i] - expected[i]) ** 2 / expected[i];
  const df = observed.length - 1;
  const pValue = total === 0 || df < 1 ? 1 : chiSquareSf(chi, df);
  return { chiSquare: chi, df, pValue, observed, expected, mismatch: pValue < threshold };
}
