/**
 * scripts/gen-conformance.ts - generates the cross-language conformance suite (Feature C).
 *
 * Produces conformance/vectors.json: one config (40 random flags, 6 segments) plus 10,000
 * (flagKey, context) inputs with the reference engine's expected variation, bucket and reason.
 * Every SDK must reproduce all of them exactly (Node: tests/unit/conformance.test.ts,
 * Python: packages/sdk-python/test_conformance.py).
 *
 * A seeded PRNG (mulberry32) makes the file reproducible: same seed, same vectors.
 * The generator deliberately includes awkward cases: missing attributes, numbers sent as strings,
 * booleans vs numbers, prerelease semver, negated conditions, nested AND/OR, overrides, kill
 * switches, disabled flags and multi-way rollouts.
 * Scope matches the minimal Python evaluator: no prerequisites or experiments (those are covered
 * by the Node SDK, which shares the reference engine, and by the runtime drift auditor).
 */
import fs from 'node:fs';
import { compile, evaluate } from '../src/core/evaluate';
import type { Condition, ConfigDoc, FlagConfig, Segment, Serve } from '../src/core/types';
import { mulberry32 } from '../src/stats/math';

const rand = mulberry32(20261201);
const pick = <T>(xs: T[]): T => xs[Math.floor(rand() * xs.length)];
const int = (lo: number, hi: number) => lo + Math.floor(rand() * (hi - lo + 1));

const COUNTRIES = ['IN', 'US', 'DE', 'BR', 'JP'];
const PLANS = ['free', 'pro', 'enterprise'];
const VERSIONS = ['1.0.0', '1.2.0', '2.0.0-beta', '2.0.0', '2.1.3', 'v3.0.0'];

function randomCondition(depth: number, segments: string[]): Condition {
  const r = rand();
  if (depth < 2 && r < 0.12)
    return { all: [randomCondition(depth + 1, segments), randomCondition(depth + 1, segments)] };
  if (depth < 2 && r < 0.24)
    return { any: [randomCondition(depth + 1, segments), randomCondition(depth + 1, segments)] };
  if (segments.length > 0 && r < 0.34) return { segment: pick(segments), negate: rand() < 0.2 };
  const negate = rand() < 0.15;
  switch (int(0, 8)) {
    case 0:
      return { attribute: 'country', op: 'eq', values: [pick(COUNTRIES)], negate };
    case 1:
      return { attribute: 'country', op: 'in', values: [pick(COUNTRIES), pick(COUNTRIES)], negate };
    case 2:
      return { attribute: 'plan', op: 'neq', values: [pick(PLANS)] };
    case 3:
      return { attribute: 'email', op: 'contains', values: [pick(['@acme', '@example', 'test'])], negate };
    case 4:
      return { attribute: 'key', op: 'startsWith', values: [pick(['user-1', 'user-2', 'user-9'])] };
    case 5:
      return { attribute: 'age', op: pick(['gt', 'lt'] as const), values: [int(18, 60)] };
    case 6:
      return { attribute: 'appVersion', op: 'semverGt', values: [pick(VERSIONS)] };
    case 7:
      return { attribute: 'email', op: 'regex', values: [pick(['^[a-m]', '@acme\\.com$', '[0-9]{2}@'])] };
    default:
      return { attribute: 'beta', op: 'eq', values: [rand() < 0.5] };
  }
}

function randomServe(variations: string[]): Serve {
  if (rand() < 0.4) return { variation: pick(variations) };
  const cuts = variations.map(() => rand());
  const total = cuts.reduce((a, b) => a + b, 0);
  const weights = cuts.map((c) => Math.floor((c / total) * 10000));
  weights[0] += 10000 - weights.reduce((a, b) => a + b, 0);
  return { rollout: variations.map((v, i) => ({ variation: v, weight: weights[i] })) };
}

function buildConfig(): ConfigDoc {
  const segments: Record<string, Segment> = {};
  for (let i = 0; i < 6; i++) {
    const key = `seg-${i}`;
    segments[key] = {
      key,
      included: Array.from({ length: int(0, 5) }, () => `user-${int(0, 499)}`),
      excluded: Array.from({ length: int(0, 3) }, () => `user-${int(0, 499)}`),
      // Segment conditions never reference other segments (no segment list passed in).
      condition: rand() < 0.8 ? randomCondition(1, []) : undefined,
    };
  }

  const flags: Record<string, FlagConfig> = {};
  for (let i = 0; i < 40; i++) {
    const key = `flag-${i}`;
    const multi = rand() < 0.4;
    const variations = multi ? ['red', 'green', 'blue', 'gold'].slice(0, int(2, 4)) : ['on', 'off'];
    flags[key] = {
      key,
      type: multi ? 'string' : 'boolean',
      variations: variations.map((v) => ({ key: v, value: multi ? v : v === 'on' })),
      enabled: rand() > 0.08,
      killSwitch: rand() < 0.04,
      offVariation: variations[variations.length - 1],
      salt: Math.floor(rand() * 1e9).toString(36),
      overrides: Object.fromEntries(
        Array.from({ length: int(0, 30) }, () => [`user-${int(0, 499)}`, pick(variations)]),
      ),
      prerequisites: [],
      rules: Array.from({ length: int(0, 4) }, (_, r) => ({
        id: `r${r}`,
        condition: randomCondition(0, Object.keys(segments)),
        serve: randomServe(variations),
      })),
      fallthrough: randomServe(variations),
    };
  }
  return { flags, segments, experiments: {} };
}

function randomContext() {
  const attributes: Record<string, unknown> = {};
  if (rand() < 0.9) attributes.country = pick(COUNTRIES);
  if (rand() < 0.8) attributes.plan = pick(PLANS);
  if (rand() < 0.7)
    attributes.email = `${pick(['ann', 'bob', 'zed', 'kim'])}${int(0, 99)}@${pick(['acme.com', 'example.org'])}`;
  if (rand() < 0.7) attributes.age = rand() < 0.15 ? String(int(18, 70)) : int(18, 70); // sometimes a string on purpose
  if (rand() < 0.7) attributes.appVersion = pick([...VERSIONS, 'not-a-version']);
  if (rand() < 0.5) attributes.beta = rand() < 0.15 ? int(0, 1) : rand() < 0.5; // sometimes 0/1 instead of a boolean
  // Half the keys come from the small range used by overrides and segment lists, so those paths get exercised.
  return { key: `user-${rand() < 0.5 ? int(0, 499) : int(0, 4999)}`, attributes };
}

const doc = buildConfig();
const compiled = compile(doc, 1);
const vectors = Array.from({ length: 10_000 }, () => {
  const flagKey = `flag-${int(0, 39)}`;
  const context = randomContext();
  const r = evaluate(compiled, flagKey, context);
  return { flagKey, context, variation: r.variation, bucket: r.bucket ?? null, reason: r.reason.kind };
});

fs.mkdirSync('conformance', { recursive: true });
fs.writeFileSync(
  'conformance/vectors.json',
  JSON.stringify({
    spec: 'docs/BUCKETING.md',
    seed: 20261201,
    generatedBy: 'scripts/gen-conformance.ts',
    config: doc,
    vectors,
  }),
);
const reasons = vectors.reduce<Record<string, number>>((m, v) => ((m[v.reason] = (m[v.reason] ?? 0) + 1), m), {});
console.log(`wrote conformance/vectors.json: ${vectors.length} vectors`, reasons);
