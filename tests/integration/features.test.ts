// Phase 8: original features A (time-travel), B (simulator), C (drift auditor), D (interactions).
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { pool } from '../../src/db';
import { redis } from '../../src/redis';
import { bucket } from '../../src/core/hash';
import { evaluate, type Compiled } from '../../src/core/evaluate';
import type { EvalContext } from '../../src/core/types';
import { publishChanges, rollback } from '../../src/store/versions';
import { timeline, why } from '../../src/features/timetravel';
import { simulate } from '../../src/features/simulate';
import { impactOf } from '../../src/core/graph';
import { getCurrent } from '../../src/store/versions';
import { driftReport } from '../../src/features/drift';
import { startServer, type Running } from '../../src/server';
import { PrismClient } from '../../packages/sdk-node/src/index';
import { boolFlag, makeEnv, waitFor } from '../helpers';

afterAll(async () => {
  await pool.end();
  redis.disconnect();
});

const pause = () => new Promise((r) => setTimeout(r, 15));
const publish = (envId: number, flags: Record<string, unknown>, message: string) =>
  publishChanges(envId, { flags: flags as never }, { actor: 'test', action: 'publish', message });

describe('A: time-travel evaluation', () => {
  it('answers "what did user U get at time T, and why" across a scripted history', async () => {
    const { envId } = await makeEnv();
    // A US user whose bucket is in [1000, 5000): off at 10%, on at 50%.
    let us = 0;
    while (!(
      bucket('checkout-v2', 'checkout-v2', `u_${us}`) >= 1000 && bucket('checkout-v2', 'checkout-v2', `u_${us}`) < 5000
    ))
      us++;
    const user = `u_${us}`;
    const india = {
      id: 'india',
      condition: { attribute: 'country', op: 'eq', values: ['IN'] },
      serve: { variation: 'on' },
    };
    const times: Date[] = [];
    const step = async (flag: unknown, msg: string) => {
      await publish(envId, { 'checkout-v2': flag }, msg);
      await pause();
      times.push(new Date());
      await pause();
    };
    await step(boolFlag('checkout-v2', 10, { enabled: false }), 'create'); // v2
    await step(boolFlag('checkout-v2', 10), 'enable at 10%'); // v3
    await step(boolFlag('checkout-v2', 10, { rules: [india] as never }), 'India rule'); // v4
    await step(boolFlag('checkout-v2', 50, { rules: [india] as never }), 'ramp to 50%'); // v5
    await step(boolFlag('checkout-v2', 50, { rules: [india] as never, killSwitch: true }), 'incident'); // v6
    await rollback(envId, 5, 'oncall'); // v7

    const atV4 = await why(envId, 'checkout-v2', user, times[2], { country: 'IN' });
    expect(atV4).toMatchObject({
      version: 4,
      versionMessage: 'India rule',
      variation: 'on',
      reason: { kind: 'RULE_MATCH', ruleId: 'india' },
      attributesSource: 'provided',
    });
    expect(atV4.trail.join('\n')).toMatch(/country eq \["IN"\] \(actual "IN"\) -> true/);

    const usAtV4 = await why(envId, 'checkout-v2', user, times[2], { country: 'US' });
    expect(usAtV4).toMatchObject({
      version: 4,
      variation: 'off',
      reason: { kind: 'FALLTHROUGH' },
      bucket: bucket('checkout-v2', 'checkout-v2', user),
    });
    expect((await why(envId, 'checkout-v2', user, times[4], { country: 'US' })).reason.kind).toBe('KILL_SWITCH');

    const tl = await timeline(envId, 'checkout-v2', user, { country: 'US' });
    expect(tl.changes.map((c) => [c.version, c.from, c.to])).toEqual([
      [2, null, 'off'],
      [5, 'off', 'on'],
      [6, 'on', 'off'],
      [7, 'off', 'on'],
    ]);
    expect(tl.changes[3].message).toBe('rollback to v5');
  });
});

/** Inserts sampled user contexts directly (as the consumer would from exposure events). */
async function seedContexts(envId: number, users: EvalContext[]) {
  await pool.query(
    `INSERT INTO contexts (env_id, user_key, attributes, last_seen) SELECT $1, k, a, now() FROM unnest($2::text[], $3::jsonb[]) AS t(k, a)`,
    [envId, users.map((u) => u.key), users.map((u) => JSON.stringify(u.attributes))],
  );
}

describe('B: change-impact simulator', () => {
  const users: EvalContext[] = Array.from({ length: 10_000 }, (_, i) => ({
    key: `sim-${i}`,
    attributes: { country: i % 10 < 3 ? 'IN' : 'US' },
  }));

  it('counts exact flips, transitions, dependents, segments and experiment effects', async () => {
    const { envId } = await makeEnv();
    await seedContexts(envId, users);
    const seg = {
      key: 'india',
      included: [],
      excluded: [],
      condition: { attribute: 'country', op: 'eq', values: ['IN'] },
    };
    const f = boolFlag('f', 10);
    const g = boolFlag('g', 100, { prerequisites: [{ flagKey: 'f', variation: 'on' }] });
    const h = {
      ...boolFlag('h', 0),
      variations: [
        { key: 'control', value: 'a' },
        { key: 'treatment', value: 'b' },
      ],
      offVariation: 'control',
      fallthrough: { variation: 'control' },
    };
    const exp = {
      key: 'exp-h',
      flagKey: 'h',
      salt: 'xs',
      unit: 'user',
      layer: { key: 'exp:exp-h', salt: 'ls', start: 0, end: 10000 },
      variants: [
        { variation: 'control', weight: 5000 },
        { variation: 'treatment', weight: 5000 },
      ],
    };
    await publishChanges(
      envId,
      {
        flags: { f, g, h } as never,
        segments: { india: seg } as never,
        experiments: { 'exp-h': exp } as never,
      },
      { actor: 't', action: 'publish' },
    );
    await pool.query(
      `INSERT INTO experiments (env_id, key, flag_key, unit, variants, allocation, primary_metric, status) VALUES ($1, 'exp-h', 'h', 'user', $2, 10000, 'm', 'running')`,
      [envId, JSON.stringify(exp.variants)],
    );

    // Ramp 10% -> 20%: exactly the users whose bucket is in [1000, 2000) flip off -> on.
    const expected = users.filter((u) => {
      const b = bucket('f', 'f', u.key);
      return b >= 1000 && b < 2000;
    }).length;
    const ramp = await simulate(envId, { flags: { f: boolFlag('f', 20) } });
    const fr = ramp.flags.find((x) => x.flagKey === 'f')!;
    expect(ramp.sampledUsers).toBe(10_000);
    expect(fr.changed).toBe(expected);
    expect(fr.transitions).toEqual([{ from: 'off', to: 'on', count: expected }]);
    expect(ramp.flags.find((x) => x.flagKey === 'g')).toMatchObject({ changed: expected, dependent: true });
    expect(ramp.warnings.join('\n')).toMatch(/dependent flag "g"/);

    // Rule "India -> on" using the segment.
    const withRule = boolFlag('f', 10, {
      rules: [{ id: 'in', condition: { segment: 'india' }, serve: { variation: 'on' } }],
    });
    const ruleSim = await simulate(envId, { flags: { f: withRule } });
    const expectedIN = users.filter((u) => u.attributes!.country === 'IN' && bucket('f', 'f', u.key) >= 1000).length;
    expect(ruleSim.flags.find((x) => x.flagKey === 'f')!.changed).toBe(expectedIN);
    expect(ruleSim.segments).toEqual([
      { segment: 'india', membersBefore: 3000, membersAfter: 3000, flipsAmongMembers: expectedIN },
    ]);

    // A rule on h pulls India users out of the running experiment.
    const hRule = {
      ...h,
      rules: [{ id: 'in', condition: { segment: 'india' }, serve: { variation: 'control' } }],
    };
    const out = await simulate(envId, { flags: { h: hRule } });
    expect(out.experiments[0]).toMatchObject({
      experiment: 'exp-h',
      enrolledBefore: 10_000,
      enrolledAfter: 7000,
      leaving: 3000,
      switchedVariant: 0,
    });
    expect(out.warnings.join('\n')).toMatch(/moves 3000 of 10000 sampled users \(30.0%\) OUT of the experiment/);

    // Changing weights mid-flight: users switch variant and the projected ratio fails SRM.
    const skew = await simulate(envId, {
      experiments: {
        'exp-h': {
          ...exp,
          variants: [
            { variation: 'control', weight: 8000 },
            { variation: 'treatment', weight: 2000 },
          ],
        },
      } as never,
    });
    expect(skew.experiments[0].switchedVariant).toBeGreaterThan(2500);
    expect(skew.experiments[0].projectedSrmP).toBeLessThan(0.001);
    expect(skew.warnings.join('\n')).toMatch(/SRM/);

    const graph = impactOf((await getCurrent(pool, envId)).doc, 'f');
    expect(graph).toMatchObject({ flagKey: 'f', dependents: [{ flagKey: 'g', direct: true }], segments: [] });
  });
});

describe('C: runtime drift auditor', () => {
  let srv: Running;
  beforeAll(async () => {
    srv = await startServer({ port: 0, workers: true });
  });
  afterAll(async () => {
    await srv.close();
  });

  async function newEnvWithFlag() {
    const r = await fetch(`http://127.0.0.1:${srv.port}/api/projects`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: 'Bearer prism-root-dev-key' },
      body: JSON.stringify({
        key: `drift-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
        name: 'Drift',
        environments: ['prod'],
      }),
    });
    const env = (await r.json()).environments[0];
    await publish(env.id, { pay: boolFlag('pay', 30) }, 'pay at 30%');
    return env as { id: number; keys: { server: string } };
  }

  // A "buggy SDK build": buckets with the wrong separator, as a careless port might.
  const buggy = (c: Compiled, flagKey: string, ctx: EvalContext) => {
    const r = evaluate(c, flagKey, ctx);
    if (r.bucket === undefined) return r;
    const b = bucket(flagKey, `${c.doc.flags[flagKey].salt}|`, ctx.key);
    return { ...r, bucket: b, variation: b < 3000 ? 'on' : 'off' };
  };

  for (const mode of ['correct', 'buggy'] as const) {
    it(`${mode} SDK build -> ${mode === 'buggy' ? 'drift detected' : 'no drift'}`, async () => {
      const env = await newEnvWithFlag();
      const client = new PrismClient({
        baseUrl: `http://127.0.0.1:${srv.port}`,
        sdkKey: env.keys.server,
        streaming: false,
        auditSampleRate: 1,
        sdkName: `node-${mode}`,
        evaluator: mode === 'buggy' ? buggy : undefined,
        flushIntervalMs: 3_600_000,
      });
      await client.init();
      for (let i = 0; i < 300; i++) client.variation('pay', { key: `d-${i}` }, false);
      await client.close();
      await waitFor(async () => (await driftReport(env.id)).checked === 300);
      const report = await driftReport(env.id);
      if (mode === 'correct') expect(report).toMatchObject({ mismatched: 0, status: 'no drift detected' });
      else {
        expect(report.status).toBe('DRIFT DETECTED');
        expect(report.mismatched).toBeGreaterThan(100); // most buckets differ; variations differ often
        expect(report.bySdk[0]).toMatchObject({ sdk: 'node-buggy', flagKey: 'pay' });
        expect(report.recent[0].sdkBucket).not.toBe(report.recent[0].serverBucket);
      }
    });
  }
});

describe('D: interaction detector on real tables', () => {
  it('flags the planted pair, applies Bonferroni, and reports overlap', async () => {
    const { envId } = await makeEnv();
    await pool.query(
      `INSERT INTO metrics (env_id, key, type, event_key) VALUES ($1, 'buy', 'conversion', 'purchase')`,
      [envId],
    );
    const variants = JSON.stringify([
      { variation: 'control', weight: 5000 },
      { variation: 'treatment', weight: 5000 },
    ]);
    for (const k of ['exp-a', 'exp-b']) {
      await pool.query(
        `INSERT INTO experiments (env_id, key, flag_key, unit, variants, allocation, primary_metric, status) VALUES ($1, $2, $2, 'user', $3, 10000, 'buy', 'running')`,
        [envId, k, variants],
      );
    }
    // 20,000 shared users. Variant assignment by hash, so A and B are independent.
    // Planted: A's treatment converts at 16% when B = control, 10% when B = treatment; control 10%.
    const rand = (await import('../../src/stats/math')).mulberry32(7);
    const rows = { exp: [] as string[], unit: [] as string[], v: [] as string[] };
    const buyers: string[] = [];
    for (let i = 0; i < 20_000; i++) {
      const u = `ix-${i}`;
      const a = bucket('exp-a', 's', u) < 5000 ? 'control' : 'treatment';
      const b = bucket('exp-b', 's', u) < 5000 ? 'control' : 'treatment';
      rows.exp.push('exp-a', 'exp-b');
      rows.unit.push(u, u);
      rows.v.push(a, b);
      const p = a === 'treatment' && b === 'control' ? 0.16 : 0.1;
      if (rand() < p) buyers.push(u);
    }
    await pool.query(
      `INSERT INTO exposures (env_id, experiment_key, unit_key, variation, flag_key, first_ts)
       SELECT $1, e, u, v, e, now() - interval '1 hour' FROM unnest($2::text[], $3::text[], $4::text[]) AS t(e, u, v)`,
      [envId, rows.exp, rows.unit, rows.v],
    );
    await pool.query(
      `INSERT INTO events (id, env_id, type, event_key, user_key, value, ts) SELECT gen_random_uuid(), $1, 'conversion', 'purchase', u, 1, now() FROM unnest($2::text[]) u`,
      [envId, buyers],
    );
    // Fresh bulk load after TRUNCATE: without statistics the planner assumes ~1 row and may pick
    // nested loops that take >30 s. Autovacuum would analyze eventually; do it now, deterministically.
    await pool.query('ANALYZE exposures; ANALYZE events');
    const { detectInteractions } = await import('../../src/features/interactions');
    const report = await detectInteractions(envId);
    expect(report.testsRun).toBe(2); // A measured with B as moderator, and B with A
    expect(report.adjustedAlpha).toBeCloseTo(0.025, 6);
    const ab = report.results.find((r) => r.measured === 'exp-a')!;
    expect(ab.overlap).toBe(20_000);
    expect(ab.flagged).toBe(true);
    expect(ab.message).toMatch(/POSSIBLE INTERACTION/);
    expect(ab.effectWhenBControl!).toBeGreaterThan(0.04);
    expect(Math.abs(ab.effectWhenBTreatment!)).toBeLessThan(0.02);
  });
});
