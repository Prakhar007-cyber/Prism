// Phase 6: the hand-written stats engine checked against published table values and worked examples.
import { describe, expect, it } from 'vitest';
import { chiSquareSf, normalCdf, normalQuantile, tCdf, tQuantile } from '../../src/stats/math';
import { bonferroni, srmTest, summarize, twoProportionZTest, welchTTest } from '../../src/stats/tests';
import { durationDays, planExperiment, sampleSizeMean, sampleSizeProportion } from '../../src/stats/power';

describe('distributions vs. statistical tables', () => {
  it('standard normal', () => {
    expect(normalCdf(0)).toBeCloseTo(0.5, 7);
    expect(normalCdf(1)).toBeCloseTo(0.841345, 5);
    expect(normalCdf(1.96)).toBeCloseTo(0.975002, 5);
    expect(normalCdf(-1.645)).toBeCloseTo(0.049985, 5);
    expect(normalCdf(3)).toBeCloseTo(0.99865, 5);
    expect(normalQuantile(0.975)).toBeCloseTo(1.959964, 5);
    expect(normalQuantile(0.95)).toBeCloseTo(1.644854, 5);
    expect(normalQuantile(0.8)).toBeCloseTo(0.841621, 5);
    expect(normalQuantile(0.001)).toBeCloseTo(-3.090232, 4);
  });

  it("Student's t (two-sided 95% critical values from t tables)", () => {
    expect(tQuantile(0.975, 1)).toBeCloseTo(12.706, 2);
    expect(tQuantile(0.975, 10)).toBeCloseTo(2.228, 3);
    expect(tQuantile(0.975, 30)).toBeCloseTo(2.042, 3);
    expect(tQuantile(0.95, 5)).toBeCloseTo(2.015, 3);
    expect(tCdf(2.228, 10)).toBeCloseTo(0.975, 4);
    expect(tCdf(-2.228, 10)).toBeCloseTo(0.025, 4);
    expect(tQuantile(0.975, 1e6)).toBeCloseTo(1.96, 2); // t -> normal as df grows
  });

  it('chi-square upper tail (critical values from chi-square tables)', () => {
    expect(chiSquareSf(3.841, 1)).toBeCloseTo(0.05, 4);
    expect(chiSquareSf(5.991, 2)).toBeCloseTo(0.05, 4);
    expect(chiSquareSf(11.345, 3)).toBeCloseTo(0.01, 4);
    expect(chiSquareSf(10.828, 1)).toBeCloseTo(0.001, 5);
    expect(chiSquareSf(0, 4)).toBe(1);
  });
});

describe('hypothesis tests', () => {
  it('two-proportion z-test: 100/1000 vs 130/1000 (worked by hand)', () => {
    // pooled p = 0.115; SE = sqrt(0.115 * 0.885 * (2/1000)) = 0.014267; z = 0.03 / 0.014267 = 2.1028
    const r = twoProportionZTest({ n: 1000, conversions: 100 }, { n: 1000, conversions: 130 });
    expect(r.statistic).toBeCloseTo(2.1028, 3);
    expect(r.pValue).toBeCloseTo(0.0355, 3);
    expect(r.significant).toBe(true);
    // Unpooled SE = sqrt(.1*.9/1000 + .13*.87/1000) = 0.014259 -> CI = 0.03 +/- 1.96 * 0.014259
    expect(r.ciLow).toBeCloseTo(0.03 - 1.959964 * 0.0142583, 4);
    expect(r.ciHigh).toBeCloseTo(0.03 + 1.959964 * 0.0142583, 4);
    expect(r.relativeLift).toBeCloseTo(0.3, 6);
  });

  it("Welch's t-test on a classic two-sample dataset", () => {
    const a1 = [27.5, 21.0, 19.0, 23.6, 17.0, 17.9, 16.9, 20.1, 21.9, 22.6, 23.1, 19.6, 19.0, 21.7, 21.4];
    const a2 = [27.1, 22.0, 20.8, 23.4, 23.4, 23.5, 25.8, 22.0, 24.8, 20.2, 21.9, 22.1, 22.9, 20.5, 24.4];
    const sum = (xs: number[]) => xs.reduce((a, b) => a + b, 0);
    const s1 = summarize(a1.length, sum(a1), sum(a1.map((x) => x * x)));
    const s2 = summarize(a2.length, sum(a2), sum(a2.map((x) => x * x)));
    expect(s1.mean).toBeCloseTo(20.82, 2);
    expect(s2.mean).toBeCloseTo(22.987, 2);
    const r = welchTTest(s1, s2);
    expect(r.statistic).toBeCloseTo(2.46, 2);
    expect(r.df).toBeCloseTo(24.99, 2); // cross-checked with Python statistics module
    // t table, df ~ 25: t(0.99) = 2.485 > 2.46 > t(0.975) = 2.060, so 0.02 < p < 0.05.
    expect(r.pValue).toBeGreaterThan(0.02);
    expect(r.pValue).toBeLessThan(0.05);
  });

  it('Bonferroni divides alpha by the number of comparisons', () => {
    expect(bonferroni(0.05, 3)).toBeCloseTo(0.016667, 6);
    expect(bonferroni(0.05, 0)).toBe(0.05);
  });

  it('SRM: chi-square goodness of fit', () => {
    // 5000 vs 5200 on a 50/50 split: chi2 = 2 * 100^2 / 5100 = 3.9216, p = 0.0477 -> not an SRM alarm at 0.001
    const ok = srmTest([5000, 5200], [5000, 5000]);
    expect(ok.chiSquare).toBeCloseTo(3.9216, 3);
    expect(ok.pValue).toBeCloseTo(0.0477, 3);
    expect(ok.mismatch).toBe(false);
    const bad = srmTest([5000, 5500], [1, 1]);
    expect(bad.mismatch).toBe(true);
    expect(srmTest([2000, 3000, 5000], [2000, 3000, 5000]).pValue).toBeCloseTo(1, 6);
  });
});

describe('power analysis', () => {
  it('conversion: 10% baseline, +20% relative MDE, alpha .05, power .8 -> 3841 per variant', () => {
    expect(sampleSizeProportion(0.1, 0.2)).toBe(3841);
  });

  it('mean: sd 1, delta 0.5 -> 63 per group (classic textbook answer)', () => {
    expect(sampleSizeMean(1, 0.5)).toBe(63);
  });

  it('duration and Bonferroni-adjusted planning', () => {
    expect(durationDays(3841, 2, 1000, 0.5)).toBe(16);
    const plan = planExperiment({
      metric: 'conversion',
      baseline: 0.1,
      mde: 0.2,
      variants: 3,
      dailyUnits: 1000,
    });
    expect(plan.alphaPerComparison).toBeCloseTo(0.025, 6);
    expect(plan.perVariant).toBeGreaterThan(3841);
  });
});
