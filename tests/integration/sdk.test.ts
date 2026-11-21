// Phase 4: Node SDK - local evaluation, SSE updates, offline fallback, bootstrap, exposure dedupe,
// and event batching (flush on size / interval / shutdown, retry on 429).
import fs from 'node:fs';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { pool } from '../../src/db';
import { redis } from '../../src/redis';
import { startServer, type Running } from '../../src/server';
import { PrismClient } from '../../packages/sdk-node/src/index';
import { EventQueue } from '../../packages/sdk-node/src/events';
import { boolFlag } from '../helpers';

let srv: Running;
let base: string;
let keys: { server: string; admin: string };
let envId: number;
const snapshotPath = '.data/test-sdk-snapshot.json';

async function put(path: string, body: unknown) {
  const r = await fetch(base + path, {
    method: 'PUT',
    headers: { 'content-type': 'application/json', authorization: `Bearer ${keys.admin}` },
    body: JSON.stringify(body),
  });
  expect(r.status).toBe(200);
}

beforeAll(async () => {
  srv = await startServer({ port: 0, workers: false });
  base = `http://127.0.0.1:${srv.port}`;
  const r = await fetch(`${base}/api/projects`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: 'Bearer prism-root-dev-key' },
    body: JSON.stringify({ key: `sdk-${Date.now()}`, name: 'SDK', environments: ['dev'] }),
  });
  const p = await r.json();
  envId = p.environments[0].id;
  keys = p.environments[0].keys;
  await put(`/api/envs/${envId}/flags/checkout`, boolFlag('checkout', 50));
  fs.rmSync(snapshotPath, { force: true });
});

afterAll(async () => {
  await srv.close();
  await pool.end();
  redis.disconnect();
  fs.rmSync(snapshotPath, { force: true });
});

describe('PrismClient', () => {
  it('evaluates locally, streams updates, and persists snapshots', async () => {
    const client = new PrismClient({
      baseUrl: base,
      sdkKey: keys.server,
      snapshotPath,
      flushIntervalMs: 60_000,
    });
    const init = await client.init();
    expect(init).toEqual({ source: 'network', version: 2 });
    const before = client.variation('checkout', { key: 'user-1' }, false);
    expect(typeof before).toBe('boolean');
    expect(client.variation('missing-flag', { key: 'user-1' }, 'fallback')).toBe('fallback');

    const updated = new Promise<number>((resolve) => client.onUpdate(resolve));
    await put(`/api/envs/${envId}/flags/checkout`, boolFlag('checkout', 100));
    expect(await updated).toBe(3);
    expect(client.variation('checkout', { key: 'user-1' }, false)).toBe(true);
    expect(JSON.parse(fs.readFileSync(snapshotPath, 'utf8')).version).toBe(3);
    await client.close();
  });

  it('falls back to the last snapshot on disk when the server is unreachable', async () => {
    const offline = new PrismClient({
      baseUrl: 'http://127.0.0.1:1',
      sdkKey: 'x',
      snapshotPath,
      streaming: false,
    });
    const init = await offline.init();
    expect(init).toEqual({ source: 'disk', version: 3 });
    expect(offline.variation('checkout', { key: 'anyone' }, false)).toBe(true);
    offline['updater'].stop();
  });

  it('can be bootstrapped from a provided snapshot', () => {
    const doc = { flags: { f: boolFlag('f', 100) }, segments: {}, experiments: {} };
    const c = new PrismClient({ baseUrl: 'http://127.0.0.1:1', sdkKey: 'x', bootstrap: { version: 9, doc } });
    expect(c.version).toBe(9);
    expect(c.variation('f', { key: 'u' }, false)).toBe(true);
  });

  it('deduplicates exposures client-side', () => {
    const doc = { flags: { f: boolFlag('f', 100) }, segments: {}, experiments: {} };
    const c = new PrismClient({
      baseUrl: 'http://127.0.0.1:1',
      sdkKey: 'x',
      bootstrap: { version: 1, doc },
      auditSampleRate: 0,
    });
    for (let i = 0; i < 100; i++) c.variation('f', { key: 'same-user' }, false);
    c.variation('f', { key: 'other-user' }, false);
    expect(c.pendingEvents).toBe(2);
  });
});

describe('EventQueue', () => {
  function fakeFetch(statuses: number[]) {
    const calls: number[] = [];
    const impl = (async (_url: string, init: RequestInit) => {
      calls.push(JSON.parse(String(init.body)).events.length);
      const status = statuses.shift() ?? 202;
      return new Response(null, { status, headers: status === 429 ? { 'retry-after': '0' } : {} });
    }) as unknown as typeof fetch;
    return { impl, calls };
  }

  it('flushes when the batch is full and on close', async () => {
    const f = fakeFetch([]);
    const q = new EventQueue({
      baseUrl: 'http://x',
      sdkKey: 'k',
      flushIntervalMs: 60_000,
      maxBatch: 10,
      fetchImpl: f.impl,
    });
    for (let i = 0; i < 25; i++) q.push({ type: 'custom', key: 'e' });
    await q.flush();
    await q.close();
    expect(f.calls.reduce((a, b) => a + b, 0)).toBe(25);
    expect(Math.max(...f.calls)).toBeLessThanOrEqual(10);
  });

  it('flushes on the interval', async () => {
    const f = fakeFetch([]);
    const q = new EventQueue({
      baseUrl: 'http://x',
      sdkKey: 'k',
      flushIntervalMs: 50,
      maxBatch: 100,
      fetchImpl: f.impl,
    });
    q.push({ type: 'custom', key: 'e' });
    await new Promise((r) => setTimeout(r, 150));
    expect(f.calls).toEqual([1]);
    await q.close();
  });

  it('keeps events and retries after 429 backpressure', async () => {
    const f = fakeFetch([429]);
    const q = new EventQueue({
      baseUrl: 'http://x',
      sdkKey: 'k',
      flushIntervalMs: 60_000,
      maxBatch: 100,
      fetchImpl: f.impl,
    });
    q.push({ type: 'custom', key: 'e' });
    await q.flush();
    expect(q.pending).toBe(1);
    await q.flush();
    expect(q.pending).toBe(0);
    expect(q.sent).toBe(1);
    await q.close();
  });
});
