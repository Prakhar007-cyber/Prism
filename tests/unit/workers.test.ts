// Regression test: background loops (rollups, scheduler) must never run two iterations at once.
// With setInterval, a slow rollup on a big experiment used to start again every interval and
// pile up concurrent queries against the database.
import { describe, expect, it } from 'vitest';
import { repeatWithoutOverlap } from '../../src/config';

describe('repeatWithoutOverlap', () => {
  it('never overlaps a slow task, and stops cleanly', async () => {
    let running = 0;
    let maxRunning = 0;
    let runs = 0;
    const stop = repeatWithoutOverlap('test', 5, async () => {
      running++;
      maxRunning = Math.max(maxRunning, running);
      await new Promise((r) => setTimeout(r, 40)); // task is 8x slower than the interval
      running--;
      runs++;
    });
    await new Promise((r) => setTimeout(r, 300));
    stop();
    const after = runs;
    await new Promise((r) => setTimeout(r, 100));
    expect(maxRunning).toBe(1);
    expect(runs).toBeGreaterThanOrEqual(3);
    expect(runs - after).toBeLessThanOrEqual(1); // at most the in-flight run completes after stop
  });

  it('keeps looping after a task throws', async () => {
    let calls = 0;
    const stop = repeatWithoutOverlap('test', 5, async () => {
      calls++;
      throw new Error('boom');
    });
    await new Promise((r) => setTimeout(r, 60));
    stop();
    expect(calls).toBeGreaterThanOrEqual(3);
  });
});
