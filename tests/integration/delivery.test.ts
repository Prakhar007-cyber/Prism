// Phase 3: config delivery over real HTTP - API keys, ETag/304, SSE push on publish, /v1/evaluate,
// and cache invalidation through Redis pub/sub.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { pool } from '../../src/db';
import { redis } from '../../src/redis';
import { startServer, type Running } from '../../src/server';
import { boolFlag } from '../helpers';

let srv: Running;
let base: string;
let keys: { server: string; client: string; admin: string };
let envId: number;

export async function api(path: string, key: string, init: RequestInit = {}) {
  const res = await fetch(base + path, {
    ...init,
    headers: { 'content-type': 'application/json', authorization: `Bearer ${key}`, ...(init.headers ?? {}) },
  });
  const text = await res.text();
  return { status: res.status, headers: res.headers, body: text ? JSON.parse(text) : null };
}

beforeAll(async () => {
  srv = await startServer({ port: 0, workers: false });
  base = `http://127.0.0.1:${srv.port}`;
  const p = await api('/api/projects', 'prism-root-dev-key', {
    method: 'POST',
    body: JSON.stringify({ key: `shop-${Date.now()}`, name: 'Shop', environments: ['dev', 'prod'] }),
  });
  expect(p.status).toBe(201);
  envId = p.body.environments[0].id;
  keys = p.body.environments[0].keys;
});

afterAll(async () => {
  await srv.close();
  await pool.end();
  redis.disconnect();
});

describe('config delivery', () => {
  it('enforces key kinds', async () => {
    expect((await api('/v1/config', keys.client)).status).toBe(403);
    expect((await api('/v1/config', 'prism_server_nope')).status).toBe(401);
    expect((await api('/api/projects', keys.server)).status).toBe(403);
  });

  it('serves the snapshot with an ETag and returns 304 when unchanged', async () => {
    const first = await api('/v1/config', keys.server);
    expect(first.status).toBe(200);
    expect(first.body.version).toBe(1);
    const etag = first.headers.get('etag') as string;
    const again = await fetch(`${base}/v1/config`, {
      headers: { authorization: `Bearer ${keys.server}`, 'if-none-match': etag },
    });
    expect(again.status).toBe(304);
  });

  it('pushes a new snapshot over SSE when a version is published, and invalidates caches', async () => {
    const res = await fetch(`${base}/v1/stream`, { headers: { authorization: `Bearer ${keys.server}` } });
    const reader = (res.body as ReadableStream<Uint8Array>).getReader();
    const versions: number[] = [];
    const decoder = new TextDecoder();
    let buf = '';
    const readUntil = async (n: number) => {
      while (versions.length < n) {
        const { value } = await reader.read();
        buf += decoder.decode(value);
        let i;
        while ((i = buf.indexOf('\n\n')) >= 0) {
          const msg = buf.slice(0, i);
          buf = buf.slice(i + 2);
          const data = msg.split('\n').find((l) => l.startsWith('data: '));
          if (data) versions.push(JSON.parse(data.slice(6)).version);
        }
      }
    };
    await readUntil(1);
    // Warm the in-memory cache, then publish through the API.
    await api('/v1/evaluate', keys.client, {
      method: 'POST',
      body: JSON.stringify({ context: { key: 'u1' } }),
    });
    const put = await api(`/api/envs/${envId}/flags/new-nav`, keys.admin, {
      method: 'PUT',
      body: JSON.stringify(boolFlag('new-nav', 100)),
    });
    expect(put.status).toBe(200);
    await readUntil(2);
    expect(versions).toEqual([1, 2]);
    await reader.cancel();

    const ev = await api('/v1/evaluate', keys.client, {
      method: 'POST',
      body: JSON.stringify({ context: { key: 'u1' } }),
    });
    expect(ev.body.version).toBe(2);
    expect(ev.body.results['new-nav']).toMatchObject({
      variation: 'on',
      value: true,
      reason: { kind: 'FALLTHROUGH' },
    });
  });

  it('kill switch and rollback publish immediately and are audited', async () => {
    const kill = await api(`/api/envs/${envId}/flags/new-nav/kill`, keys.admin, {
      method: 'POST',
      body: '{}',
    });
    expect(kill.body.killSwitch).toBe(true);
    const ev = await api('/v1/evaluate', keys.server, {
      method: 'POST',
      body: JSON.stringify({ context: { key: 'u1' } }),
    });
    expect(ev.body.results['new-nav'].reason.kind).toBe('KILL_SWITCH');
    const rb = await api(`/api/envs/${envId}/rollback`, keys.admin, {
      method: 'POST',
      body: JSON.stringify({ version: 2 }),
    });
    expect(rb.status).toBe(200);
    const audit = await api(`/api/envs/${envId}/audit`, keys.admin);
    expect(audit.body.map((a: { action: string }) => a.action)).toEqual(
      expect.arrayContaining(['kill_switch_on', 'rollback', 'publish', 'create_environment']),
    );
  });

  it('returns a consistent error shape for invalid input', async () => {
    const r = await api(`/api/envs/${envId}/flags/bad`, keys.admin, {
      method: 'PUT',
      body: JSON.stringify({ type: 'boolean' }),
    });
    expect(r.status).toBe(400);
    expect(r.body.error.code).toBe('validation_error');
  });
});
