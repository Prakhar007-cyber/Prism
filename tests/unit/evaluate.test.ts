// Phase 2: bucketing, operators, segments, prerequisites, experiments, and the monotonic-ramp proof.
import { describe, expect, it } from 'vitest';
import { bucket, pickWeighted } from '../../src/core/hash';
import { applyOperator, checkRegex, semverGreater } from '../../src/core/conditions';
import { compile, evaluate } from '../../src/core/evaluate';
import { dependentsOf, findCycle, validateDoc } from '../../src/core/graph';
import type { ConfigDoc } from '../../src/core/types';
import { boolFlag } from '../helpers';

const doc = (d: Partial<ConfigDoc>): ConfigDoc => ({ flags: {}, segments: {}, experiments: {}, ...d });

describe('bucketing', () => {
  it('matches the documented test vectors (docs/BUCKETING.md)', () => {
    expect(bucket('checkout-v2', 'checkout-v2', 'user-1')).toBe(BUCKET_VECTORS[0]);
    expect(bucket('checkout-v2', 'checkout-v2', 'user-2')).toBe(BUCKET_VECTORS[1]);
    expect(bucket('new-nav', 's1', 'alice')).toBe(BUCKET_VECTORS[2]);
  });

  it('is deterministic and roughly uniform', () => {
    const counts = new Array(10).fill(0);
    for (let i = 0; i < 100_000; i++) counts[Math.floor(bucket('f', 's', `u${i}`) / 1000)]++;
    for (const c of counts) expect(Math.abs(c - 10_000)).toBeLessThan(500);
    expect(bucket('f', 's', 'u1')).toBe(bucket('f', 's', 'u1'));
  });

  it('maps buckets to weighted ranges in list order', () => {
    const w = [
      { variation: 'a', weight: 2500 },
      { variation: 'b', weight: 7500 },
    ];
    expect(pickWeighted(w, 0)).toBe('a');
    expect(pickWeighted(w, 2499)).toBe('a');
    expect(pickWeighted(w, 2500)).toBe('b');
    expect(pickWeighted(w, 9999)).toBe('b');
  });

  it('ramps are monotonic: 10% -> 20% -> 50% only ever adds users (100,000 users)', () => {
    const steps = [10, 20, 35, 50, 100];
    let previouslyOn = new Set<string>();
    for (const pct of steps) {
      const c = compile(doc({ flags: { f: boolFlag('f', pct) } }), 1);
      const on = new Set<string>();
      for (let i = 0; i < 100_000; i++) {
        const key = `user-${i}`;
        if (evaluate(c, 'f', { key }).variation === 'on') on.add(key);
      }
      for (const u of previouslyOn) expect(on.has(u)).toBe(true); // nobody who had it loses it
      expect(Math.abs(on.size / 1000 - pct)).toBeLessThan(1); // within 1 percentage point
      previouslyOn = on;
    }
  });
});

describe('operators', () => {
  it('compares strictly by type', () => {
    expect(applyOperator('eq', 'IN', ['IN'])).toBe(true);
    expect(applyOperator('eq', 1, ['1'])).toBe(false);
    expect(applyOperator('eq', true, [1])).toBe(false);
    expect(applyOperator('in', 'US', ['IN', 'US'])).toBe(true);
    expect(applyOperator('neq', 'US', ['IN'])).toBe(true);
    expect(applyOperator('contains', 'alice@acme.com', ['@acme'])).toBe(true);
    expect(applyOperator('startsWith', 'beta-7', ['beta'])).toBe(true);
    expect(applyOperator('gt', 10, [5])).toBe(true);
    expect(applyOperator('gt', '10', [5])).toBe(false);
    expect(applyOperator('lt', 3, [5])).toBe(true);
  });

  it('semver ordering including prerelease', () => {
    expect(semverGreater('2.1.0', '2.0.9')).toBe(true);
    expect(semverGreater('2.0.0', '2.0.0')).toBe(false);
    expect(semverGreater('1.10.0', '1.9.0')).toBe(true);
    expect(semverGreater('1.0.0', '1.0.0-beta')).toBe(true);
    expect(semverGreater('1.0.0-beta', '1.0.0')).toBe(false);
    expect(semverGreater('garbage', '1.0.0')).toBe(false);
  });

  it('regex is capped and rejects nested quantifiers', () => {
    expect(applyOperator('regex', 'user@acme.com', ['@acme\\.com$'])).toBe(true);
    expect(checkRegex('(a+)+$')).toMatch(/nested/);
    expect(checkRegex('x'.repeat(300))).toMatch(/longer/);
    expect(applyOperator('regex', 'a'.repeat(2000), ['a'])).toBe(false); // input too long
  });
});

describe('evaluation order', () => {
  const base = boolFlag('f', 0, {
    overrides: { vip: 'on' },
    rules: [
      {
        id: 'india',
        condition: { attribute: 'country', op: 'eq', values: ['IN'] },
        serve: { variation: 'on' },
      },
      { id: 'beta', condition: { segment: 'beta' }, serve: { variation: 'on' } },
    ],
  });
  const segments = {
    beta: {
      key: 'beta',
      included: ['tester'],
      excluded: ['banned'],
      condition: { attribute: 'plan', op: 'eq' as const, values: ['pro'] },
    },
  };
  const c = compile(doc({ flags: { f: base }, segments }), 7);

  it('override, rule, segment, fallthrough', () => {
    expect(evaluate(c, 'f', { key: 'vip' }).reason.kind).toBe('OVERRIDE');
    expect(evaluate(c, 'f', { key: 'u', attributes: { country: 'IN' } }).reason).toMatchObject({
      kind: 'RULE_MATCH',
      ruleId: 'india',
    });
    expect(evaluate(c, 'f', { key: 'tester' }).reason).toMatchObject({ ruleId: 'beta' });
    expect(evaluate(c, 'f', { key: 'x', attributes: { plan: 'pro' } }).variation).toBe('on');
    expect(evaluate(c, 'f', { key: 'banned', attributes: { plan: 'pro' } }).variation).toBe('off');
    expect(evaluate(c, 'f', { key: 'nobody' }).reason.kind).toBe('FALLTHROUGH');
  });

  it('missing attributes never match, even when negated', () => {
    const f = boolFlag('g', 0, {
      rules: [
        {
          id: 'r',
          condition: { attribute: 'country', op: 'eq', values: ['IN'], negate: true },
          serve: { variation: 'on' },
        },
      ],
    });
    const cc = compile(doc({ flags: { g: f } }), 1);
    expect(evaluate(cc, 'g', { key: 'u' }).variation).toBe('off');
    expect(evaluate(cc, 'g', { key: 'u', attributes: { country: 'US' } }).variation).toBe('on');
  });

  it('AND/OR groups', () => {
    const f = boolFlag('g', 0, {
      rules: [
        {
          id: 'r',
          serve: { variation: 'on' },
          condition: {
            all: [
              { attribute: 'plan', op: 'eq', values: ['pro'] },
              {
                any: [
                  { attribute: 'country', op: 'eq', values: ['IN'] },
                  { attribute: 'age', op: 'gt', values: [30] },
                ],
              },
            ],
          },
        },
      ],
    });
    const cc = compile(doc({ flags: { g: f } }), 1);
    expect(evaluate(cc, 'g', { key: 'u', attributes: { plan: 'pro', age: 40 } }).variation).toBe('on');
    expect(evaluate(cc, 'g', { key: 'u', attributes: { plan: 'pro', age: 20 } }).variation).toBe('off');
    expect(evaluate(cc, 'g', { key: 'u', attributes: { plan: 'free', country: 'IN' } }).variation).toBe('off');
  });

  it('kill switch beats everything; disabled serves offVariation', () => {
    const k = compile(doc({ flags: { f: { ...base, killSwitch: true } }, segments }), 1);
    expect(evaluate(k, 'f', { key: 'vip' }).reason.kind).toBe('KILL_SWITCH');
    const d = compile(doc({ flags: { f: { ...base, enabled: false } }, segments }), 1);
    expect(evaluate(d, 'f', { key: 'vip' })).toMatchObject({ variation: 'off', reason: { kind: 'OFF' } });
  });

  it('explain mode produces a reason trail', () => {
    const r = evaluate(c, 'f', { key: 'u', attributes: { country: 'US', plan: 'pro' } }, { explain: true });
    expect(r.trail?.[0]).toContain('config version 7');
    expect(r.trail?.some((s) => s.includes('segment "beta" -> true'))).toBe(true);
  });
});

describe('prerequisites and graph', () => {
  it('serves offVariation when a prerequisite is not met', () => {
    const parent = boolFlag('parent', 0, { overrides: { a: 'on' } });
    const child = boolFlag('child', 100, { prerequisites: [{ flagKey: 'parent', variation: 'on' }] });
    const c = compile(doc({ flags: { parent, child } }), 1);
    expect(evaluate(c, 'child', { key: 'a' }).variation).toBe('on');
    expect(evaluate(c, 'child', { key: 'b' }).reason).toMatchObject({
      kind: 'PREREQUISITE_FAILED',
      prerequisite: 'parent',
    });
  });

  it('detects cycles and computes dependents', () => {
    const a = boolFlag('a', 0, { prerequisites: [{ flagKey: 'b', variation: 'on' }] });
    const b = boolFlag('b', 0, { prerequisites: [{ flagKey: 'c', variation: 'on' }] });
    const c = boolFlag('c', 0, { prerequisites: [{ flagKey: 'a', variation: 'on' }] });
    expect(findCycle({ a, b, c })).toEqual(['a', 'b', 'c', 'a']);
    const c2 = boolFlag('c', 0);
    expect(findCycle({ a, b, c: c2 })).toBeNull();
    expect(dependentsOf({ a, b, c: c2 }, 'c')).toEqual(['a', 'b']);
  });

  it('validates layer overlap and unknown segments', () => {
    const f = boolFlag('f', 0, {
      rules: [{ id: 'r', condition: { segment: 'ghost' }, serve: { variation: 'on' } }],
    });
    const g = boolFlag('g', 0);
    const layer = { key: 'L', salt: 's' };
    const errs = validateDoc(
      doc({
        flags: { f, g },
        experiments: {
          e1: {
            key: 'e1',
            flagKey: 'f',
            salt: 'x',
            unit: 'user',
            layer: { ...layer, start: 0, end: 5000 },
            variants: [{ variation: 'on', weight: 10000 }],
          },
          e2: {
            key: 'e2',
            flagKey: 'g',
            salt: 'y',
            unit: 'user',
            layer: { ...layer, start: 4000, end: 6000 },
            variants: [{ variation: 'on', weight: 10000 }],
          },
        },
      }),
    );
    expect(errs.join('\n')).toMatch(/unknown segment "ghost"/);
    expect(errs.join('\n')).toMatch(/overlap in layer "L"/);
  });
});

describe('experiments and layers', () => {
  it('experiments in the same layer never share a user', () => {
    const f = boolFlag('f', 0);
    const g = boolFlag('g', 0);
    const layer = { key: 'checkout-layer', salt: 'L1' };
    const c = compile(
      doc({
        flags: { f, g },
        experiments: {
          e1: {
            key: 'e1',
            flagKey: 'f',
            salt: 'a',
            unit: 'user',
            layer: { ...layer, start: 0, end: 5000 },
            variants: [
              { variation: 'off', weight: 5000 },
              { variation: 'on', weight: 5000 },
            ],
          },
          e2: {
            key: 'e2',
            flagKey: 'g',
            salt: 'b',
            unit: 'user',
            layer: { ...layer, start: 5000, end: 10000 },
            variants: [
              { variation: 'off', weight: 5000 },
              { variation: 'on', weight: 5000 },
            ],
          },
        },
      }),
      1,
    );
    let both = 0,
      in1 = 0,
      in2 = 0;
    for (let i = 0; i < 20_000; i++) {
      const a = evaluate(c, 'f', { key: `u${i}` }).reason.kind === 'EXPERIMENT';
      const b = evaluate(c, 'g', { key: `u${i}` }).reason.kind === 'EXPERIMENT';
      if (a && b) both++;
      if (a) in1++;
      if (b) in2++;
    }
    expect(both).toBe(0);
    expect(in1 + in2).toBe(20_000);
  });

  it('org-unit experiments assign every user in an org the same variant', () => {
    const f = boolFlag('f', 0);
    const c = compile(
      doc({
        flags: { f },
        experiments: {
          e: {
            key: 'e',
            flagKey: 'f',
            salt: 's',
            unit: 'org',
            layer: { key: 'l', salt: 'l', start: 0, end: 10000 },
            variants: [
              { variation: 'off', weight: 5000 },
              { variation: 'on', weight: 5000 },
            ],
          },
        },
      }),
      1,
    );
    const seen = new Set(
      Array.from({ length: 50 }, (_, i) => evaluate(c, 'f', { key: `u${i}`, attributes: { org: 'acme' } }).variation),
    );
    expect(seen.size).toBe(1);
    expect(evaluate(c, 'f', { key: 'u' }).reason.kind).toBe('FALLTHROUGH'); // no org => not enrolled
  });
});

// Computed once from the reference implementation and frozen; also listed in docs/BUCKETING.md.
const BUCKET_VECTORS = [3608, 9831, 1381];
