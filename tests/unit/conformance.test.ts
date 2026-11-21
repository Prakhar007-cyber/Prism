// Feature C (offline half): the Node SDK must reproduce all 10,000 conformance vectors exactly.
// Runs through the public SDK API (bootstrap + detail), not the engine directly.
import fs from 'node:fs';
import { describe, expect, it } from 'vitest';
import { PrismClient } from '../../packages/sdk-node/src/index';

const suite = JSON.parse(fs.readFileSync('conformance/vectors.json', 'utf8'));

describe('conformance suite (Node SDK)', () => {
  it(`passes all ${suite.vectors.length} vectors`, async () => {
    expect(suite.vectors.length).toBeGreaterThanOrEqual(10_000);
    const client = new PrismClient({
      baseUrl: 'http://127.0.0.1:1',
      sdkKey: 'x',
      bootstrap: { version: 1, doc: suite.config },
      auditSampleRate: 0,
      flushIntervalMs: 3_600_000,
    });
    const failures = [];
    for (const v of suite.vectors) {
      const r = client.detail(v.flagKey, v.context);
      if (r.variation !== v.variation || (r.bucket ?? null) !== v.bucket || r.reason.kind !== v.reason)
        failures.push({ v, got: r });
    }
    expect(failures.slice(0, 3)).toEqual([]);
    client['events']['buffer'].length = 0; // nothing to send; avoid a network attempt on close
    await client.close();
  });
});
