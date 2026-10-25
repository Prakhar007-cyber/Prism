/**
 * stats/power.ts - how many units an experiment needs, and how long that will take.
 *
 * Power analysis answers: "to detect an effect at least this big (the minimum detectable effect,
 * MDE) with probability `power`, while keeping false positives at `alpha`, how many units do I
 * need per variant?" Smaller effects need many more units; required n grows with 1/MDE^2.
 *
 * These numbers also drive the PEEKING GUARD: results.ts refuses to show a verdict until every
 * variant has reached the required sample size.
 */
import { normalQuantile } from './math';

/**
 * Units per variant for a conversion metric (two-sided, no continuity correction):
 *   n = ( z(1-a/2) * sqrt(2 * pbar * (1-pbar)) + z(power) * sqrt(p1(1-p1) + p2(1-p2)) )^2 / (p2 - p1)^2
 * where p1 = baseline, p2 = baseline * (1 + relativeMde), pbar = (p1 + p2) / 2.
 */
export function sampleSizeProportion(baseline: number, relativeMde: number, alpha = 0.05, power = 0.8): number {
  const p1 = baseline;
  const p2 = Math.min(0.999999, baseline * (1 + relativeMde));
  const pbar = (p1 + p2) / 2;
  const za = normalQuantile(1 - alpha / 2);
  const zb = normalQuantile(power);
  const num = za * Math.sqrt(2 * pbar * (1 - pbar)) + zb * Math.sqrt(p1 * (1 - p1) + p2 * (1 - p2));
  return Math.ceil((num * num) / ((p2 - p1) * (p2 - p1)));
}

/** Units per variant for a mean metric: n = 2 * (z(1-a/2) + z(power))^2 * sd^2 / delta^2. */
export function sampleSizeMean(sd: number, absoluteMde: number, alpha = 0.05, power = 0.8): number {
  const za = normalQuantile(1 - alpha / 2);
  const zb = normalQuantile(power);
  return Math.ceil((2 * (za + zb) ** 2 * sd * sd) / (absoluteMde * absoluteMde));
}

/**
 * Days needed: every variant needs `perVariant` units; the experiment receives
 * dailyUnits * allocation units per day, split across variants.
 */
export function durationDays(perVariant: number, variants: number, dailyUnits: number, allocation = 1): number {
  if (dailyUnits <= 0 || allocation <= 0) return Infinity;
  return Math.ceil((perVariant * variants) / (dailyUnits * allocation));
}

export interface PowerPlan {
  perVariant: number;
  total: number;
  alphaPerComparison: number;
  days: number | null;
}

/** Convenience used by the API/CLI: applies Bonferroni when there are several treatments. */
export function planExperiment(input: {
  metric: 'conversion' | 'mean';
  baseline: number;
  sd?: number;
  mde: number; // relative, e.g. 0.05 = 5% lift
  variants: number;
  alpha?: number;
  power?: number;
  dailyUnits?: number;
  allocation?: number;
}): PowerPlan {
  const alpha = (input.alpha ?? 0.05) / Math.max(1, input.variants - 1);
  const power = input.power ?? 0.8;
  const perVariant =
    input.metric === 'conversion'
      ? sampleSizeProportion(input.baseline, input.mde, alpha, power)
      : sampleSizeMean(input.sd ?? 1, Math.abs(input.baseline * input.mde), alpha, power);
  return {
    perVariant,
    total: perVariant * input.variants,
    alphaPerComparison: alpha,
    days: input.dailyUnits ? durationDays(perVariant, input.variants, input.dailyUnits, input.allocation ?? 1) : null,
  };
}
