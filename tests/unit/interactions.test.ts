// Feature D (pure part): the diff-in-diff interaction test on simulated users with a PLANTED
// interaction, with NO interaction, with too little data, and a false-positive-rate check.
import { describe, expect, it } from 'vitest';
import { interactionTest, type Cell } from '../../src/features/interactions';
import { mulberry32 } from '../../src/stats/math';

/**
 * Simulates `n` users randomized independently into A and B (50/50 each). Conversion probability:
 *   base + effectA (if A = treatment) + interaction (if A = treatment AND B = treatment)
 */
function simulateCells(n: number, effectA: number, interaction: number, seed: number) {
  const rand = mulberry32(seed);
  const cells: Record<string, Cell> = {
    aC_bC: { n: 0, sum: 0, sumSq: 0 },
    aT_bC: { n: 0, sum: 0, sumSq: 0 },
    aC_bT: { n: 0, sum: 0, sumSq: 0 },
    aT_bT: { n: 0, sum: 0, sumSq: 0 },
  };
  for (let i = 0; i < n; i++) {
    const aT = rand() < 0.5;
    const bT = rand() < 0.5;
    const p = 0.1 + (aT ? effectA : 0) + (aT && bT ? interaction : 0);
    const v = rand() < p ? 1 : 0;
    const c = cells[`a${aT ? 'T' : 'C'}_b${bT ? 'T' : 'C'}`];
    c.n++;
    c.sum += v;
    c.sumSq += v * v;
  }
  return cells;
}

describe('interaction detector', () => {
  it('flags a planted interaction: A helps when B=control (+3pp) but not when B=treatment', () => {
    const r = interactionTest(simulateCells(80_000, 0.03, -0.03, 1));
    expect(r.status).toBe('ready');
    expect(r.effectWhenBControl).toBeCloseTo(0.03, 1);
    expect(r.effectWhenBTreatment).toBeCloseTo(0.0, 1);
    expect(r.difference!).toBeLessThan(-0.015);
    expect(r.pValue!).toBeLessThan(0.001);
  });

  it('does not flag when A has the same effect in both B arms', () => {
    const r = interactionTest(simulateCells(80_000, 0.03, 0, 2));
    expect(r.status).toBe('ready');
    expect(r.pValue!).toBeGreaterThan(0.05);
  });

  it('says "not enough data" when a cell is too small', () => {
    const r = interactionTest(simulateCells(500, 0.03, -0.03, 3), 200);
    expect(r).toMatchObject({ status: 'not_enough_data', pValue: null });
  });

  it('false-positive rate under no interaction is close to alpha (300 simulated pairs)', () => {
    let hits = 0;
    for (let s = 0; s < 300; s++) if (interactionTest(simulateCells(8_000, 0.02, 0, 1000 + s)).pValue! < 0.05) hits++;
    // Expected 15 of 300 at alpha = 0.05; binomial 99.9% range is roughly 4..30.
    expect(hits).toBeGreaterThan(3);
    expect(hits).toBeLessThan(31);
  });
});
