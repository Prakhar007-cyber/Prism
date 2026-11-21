/**
 * scripts/simulate-stats.ts - Feature E: does the stats engine actually behave as advertised?
 *
 * Monte Carlo simulations with a seeded PRNG (reproducible), using the SAME functions the API uses:
 *   1. A/A conversion (no real difference): false positive rate should be close to alpha = 5%.
 *   2. A/A revenue per user (skewed: 90% zeros, lognormal spenders): Welch's t-test FPR.
 *   3. A/B with a planted +10% relative lift at the power-calculated sample size: power ~80%.
 *   4. Peeking: A/A, checking 10 times and stopping at the first p < 0.05. Shows why the peeking
 *      guard exists.
 *   5. Four variants that are all identical, compared to control: family-wise error with and
 *      without Bonferroni.
 *   6. SRM: false alarm rate with correct 50/50 assignment, and detection rate when 2% of
 *      treatment units are silently lost, at 20k and 200k units (SRM power depends on n).
 * Usage: npm run simulate-stats [-- --quick]
 */
import os from 'node:os';
import { mulberry32 } from '../src/stats/math';
import { bonferroni, srmTest, summarize, twoProportionZTest, welchTTest } from '../src/stats/tests';
import { sampleSizeProportion } from '../src/stats/power';

const quick = process.argv.includes('--quick');
const SIMS = quick ? 500 : 4000;
const rand = mulberry32(12345);
const ALPHA = 0.05;

function conversions(n: number, p: number): number {
  let c = 0;
  for (let i = 0; i < n; i++) if (rand() < p) c++;
  return c;
}

function gaussian(): number {
  // Box-Muller transform: two uniforms -> one standard normal.
  const u = 1 - rand();
  return Math.sqrt(-2 * Math.log(u)) * Math.cos(2 * Math.PI * rand());
}

/** Revenue per user: 10% buyers spending lognormal(3, 1) (median ~$20, long right tail), others 0. */
function revenueSummary(n: number, lift = 1) {
  let sum = 0;
  let sumSq = 0;
  for (let i = 0; i < n; i++) {
    const v = rand() < 0.1 ? Math.exp(3 + gaussian()) * lift : 0;
    sum += v;
    sumSq += v * v;
  }
  return summarize(n, sum, sumSq);
}

/** 95% Wilson-free normal-approx margin for a measured proportion, for honest reporting. */
const margin = (p: number, n: number) => 1.96 * Math.sqrt((p * (1 - p)) / n);
const fmt = (p: number, n: number) => `${(p * 100).toFixed(2)}% (±${(margin(p, n) * 100).toFixed(2)})`;
const rows: string[][] = [];
const started = performance.now();

// 1. A/A conversion
{
  const n = 5000;
  let fp = 0;
  for (let s = 0; s < SIMS; s++) {
    if (
      twoProportionZTest({ n, conversions: conversions(n, 0.1) }, { n, conversions: conversions(n, 0.1) }, ALPHA)
        .significant
    )
      fp++;
  }
  rows.push([
    'A/A conversion, z-test',
    `${SIMS} sims x ${n}/arm, p=10%`,
    'false positive rate',
    fmt(fp / SIMS, SIMS),
    '5%',
  ]);
}

// 2. A/A skewed revenue
{
  const n = 5000;
  let fp = 0;
  for (let s = 0; s < SIMS; s++) if (welchTTest(revenueSummary(n), revenueSummary(n), ALPHA).significant) fp++;
  rows.push([
    "A/A revenue, Welch's t",
    `${SIMS} sims x ${n}/arm, skewed`,
    'false positive rate',
    fmt(fp / SIMS, SIMS),
    '5%',
  ]);
}

// 3. A/B planted lift at the planned sample size
{
  const n = sampleSizeProportion(0.1, 0.1, ALPHA, 0.8);
  const sims = quick ? 300 : 2000;
  let hits = 0;
  for (let s = 0; s < sims; s++) {
    if (
      twoProportionZTest({ n, conversions: conversions(n, 0.1) }, { n, conversions: conversions(n, 0.11) }, ALPHA)
        .significant
    )
      hits++;
  }
  rows.push(['A/B +10% lift, z-test', `${sims} sims x ${n}/arm (power calc)`, 'power', fmt(hits / sims, sims), '80%']);
}

// 4. Peeking: 10 looks, stop at the first "significant" one
{
  const looks = 10;
  const perLook = 500;
  let fp = 0;
  for (let s = 0; s < SIMS; s++) {
    let ca = 0,
      cb = 0;
    for (let k = 1; k <= looks; k++) {
      ca += conversions(perLook, 0.1);
      cb += conversions(perLook, 0.1);
      if (
        twoProportionZTest({ n: k * perLook, conversions: ca }, { n: k * perLook, conversions: cb }, ALPHA).significant
      ) {
        fp++;
        break;
      }
    }
  }
  rows.push([
    'A/A with peeking (10 looks)',
    `${SIMS} sims, stop at first p<0.05`,
    'false positive rate',
    fmt(fp / SIMS, SIMS),
    '5% if no peeking',
  ]);
}

// 5. Multiple comparisons: 4 identical treatments vs control
{
  const n = 3000;
  const treatments = 4;
  let anyRaw = 0,
    anyBonf = 0;
  for (let s = 0; s < SIMS; s++) {
    const control = { n, conversions: conversions(n, 0.1) };
    const ps = Array.from(
      { length: treatments },
      () => twoProportionZTest(control, { n, conversions: conversions(n, 0.1) }, ALPHA).pValue,
    );
    if (ps.some((p) => p < ALPHA)) anyRaw++;
    if (ps.some((p) => p < bonferroni(ALPHA, treatments))) anyBonf++;
  }
  rows.push([
    '4 treatments vs control, uncorrected',
    `${SIMS} sims x ${n}/arm`,
    'family-wise error',
    fmt(anyRaw / SIMS, SIMS),
    'below 18.5% (shared control)',
  ]);
  rows.push([
    '4 treatments vs control, Bonferroni',
    `${SIMS} sims x ${n}/arm`,
    'family-wise error',
    fmt(anyBonf / SIMS, SIMS),
    '<= 5%',
  ]);
}

// 6. SRM: false alarms, and detection power for a 2% loss at two sample sizes
for (const n of [20_000, 200_000]) {
  const sims = n > 50_000 ? Math.max(200, SIMS / 4) : SIMS;
  let falseAlarm = 0,
    detected = 0;
  for (let s = 0; s < sims; s++) {
    let a = 0;
    for (let i = 0; i < n; i++) if (rand() < 0.5) a++;
    if (srmTest([a, n - a], [1, 1]).mismatch) falseAlarm++;
    // Same assignment, but 2% of treatment units are lost (e.g. a crash before the exposure is logged).
    const keptB = conversions(n - a, 0.98);
    if (srmTest([a, keptB], [1, 1]).mismatch) detected++;
  }
  rows.push([
    `SRM, correct 50/50 split`,
    `${sims} sims x ${n} units`,
    'false alarm rate',
    fmt(falseAlarm / sims, sims),
    '0.1% (threshold p<0.001)',
  ]);
  rows.push([
    `SRM, 2% of treatment lost`,
    `${sims} sims x ${n} units`,
    'detection rate',
    fmt(detected / sims, sims),
    'grows with n',
  ]);
}

const header = ['scenario', 'setup', 'measure', 'measured (95% MC margin)', 'target'];
const widths = header.map((h, i) => Math.max(h.length, ...rows.map((r) => r[i].length)));
const line = (r: string[]) => '| ' + r.map((c, i) => c.padEnd(widths[i])).join(' | ') + ' |';
console.log(`# Statistical honesty simulation (seed 12345${quick ? ', quick mode' : ''})`);
console.log(
  `node ${process.version}, ${os.cpus()[0]?.model ?? 'unknown cpu'}, ${((performance.now() - started) / 1000).toFixed(1)} s\n`,
);
console.log(line(header));
console.log('|' + widths.map((w) => '-'.repeat(w + 2)).join('|') + '|');
for (const r of rows) console.log(line(r));
