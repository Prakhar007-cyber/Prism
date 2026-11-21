// Phase 7: governance over HTTP - approval by a second person, scheduled ramps published by the
// scheduler in order, kill switch bypassing approval, and the audit trail of all of it.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { pool } from '../../src/db';
import { redis } from '../../src/redis';
import { startServer, type Running } from '../../src/server';
import { publishDueDrafts } from '../../src/governance/scheduler';
import { boolFlag } from '../helpers';

let srv: Running;
let base: string;
let admin: string;
let prodId: number;

async function call(method: string, path: string, body?: unknown, actor = 'alice') {
  const r = await fetch(base + path, {
    method,
    headers: { 'content-type': 'application/json', authorization: `Bearer ${admin}`, 'x-prism-actor': actor },
    body: body ? JSON.stringify(body) : undefined,
  });
  return { status: r.status, body: await r.json() };
}

beforeAll(async () => {
  srv = await startServer({ port: 0, workers: false });
  base = `http://127.0.0.1:${srv.port}`;
  const r = await fetch(`${base}/api/projects`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: 'Bearer prism-root-dev-key' },
    body: JSON.stringify({
      key: `gov-${Date.now()}`,
      name: 'Gov',
      environments: ['prod'],
      approvalIn: ['prod'],
    }),
  });
  const p = await r.json();
  prodId = p.environments[0].id;
  admin = p.environments[0].keys.admin;
});

afterAll(async () => {
  await srv.close();
  await pool.end();
  redis.disconnect();
});

describe('governance', () => {
  it('production changes wait for a second person', async () => {
    const put = await call('PUT', `/api/envs/${prodId}/flags/pay`, boolFlag('pay', 0));
    expect(put.status).toBe(202);
    expect(put.body.status).toBe('pending_approval');
    expect((await call('GET', `/api/envs/${prodId}/flags`)).body.flags).toEqual([]); // not served yet
    const self = await call('POST', `/api/envs/${prodId}/drafts/${put.body.draftId}/approve`, undefined, 'alice');
    expect(self.status).toBe(403);
    const ok = await call('POST', `/api/envs/${prodId}/drafts/${put.body.draftId}/approve`, undefined, 'bob');
    expect(ok.body).toEqual({ status: 'published', version: 2 });
  });

  it('a scheduled ramp is approved once per step and published in order by the scheduler', async () => {
    const now = Date.now();
    const steps = [10, 25, 50].map((percent, i) => ({
      percent,
      at: new Date(now + (i + 1) * 60_000).toISOString(),
    }));
    const ramp = await call('POST', `/api/envs/${prodId}/flags/pay/ramp`, { target: 'on', steps });
    expect(ramp.body.map((d: { status: string }) => d.status)).toEqual([
      'pending_approval',
      'pending_approval',
      'pending_approval',
    ]);
    for (const d of ramp.body) {
      const a = await call('POST', `/api/envs/${prodId}/drafts/${d.draftId}/approve`, undefined, 'bob');
      expect(a.body.status).toBe('scheduled');
    }
    expect(await publishDueDrafts(new Date(now + 30_000))).toEqual([]); // nothing due yet
    expect(await publishDueDrafts(new Date(now + 90_000))).toEqual([3]); // step 1
    expect(await publishDueDrafts(new Date(now + 10 * 60_000))).toEqual([4, 5]); // steps 2 and 3
    const flag = (await call('GET', `/api/envs/${prodId}/flags/pay`)).body;
    expect(flag.fallthrough.rollout).toEqual([
      { variation: 'on', weight: 5000 },
      { variation: 'off', weight: 5000 },
    ]);
  });

  it('kill switch bypasses approval, and everything is in the audit log', async () => {
    const k = await call('POST', `/api/envs/${prodId}/flags/pay/kill`, { on: true }, 'oncall');
    expect(k.status).toBe(200);
    const audit = (await call('GET', `/api/envs/${prodId}/audit`)).body as Array<{
      actor: string;
      action: string;
    }>;
    const seen = audit.map((a) => `${a.actor}:${a.action}`);
    expect(seen).toEqual(
      expect.arrayContaining([
        'oncall:kill_switch_on',
        'scheduler:publish',
        'bob:approve',
        'alice:request_approval',
        'bob:schedule',
        'bob:publish',
      ]),
    );
  });
});
