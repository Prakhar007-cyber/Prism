/**
 * core/conditions.ts - targeting operators, segments, and AND/OR condition groups.
 *
 * Semantics (mirrored exactly by the Python evaluator, see docs/BUCKETING.md):
 * - Attribute "key" means the context key; anything else is looked up in context.attributes.
 * - A missing attribute makes the condition FALSE, even when negated. ("country != IN" should not
 *   match a user whose country we do not know.)
 * - Equality is type-strict: the string "1" does not equal the number 1, and true does not equal 1.
 * - eq/neq use values[0]; in/contains/startsWith match if ANY value matches.
 * - gt/lt only compare numbers; semverGt compares MAJOR.MINOR.PATCH[-pre] strings.
 * - regex: patterns are capped at 256 chars, inputs at 1024 chars, and nested quantifiers such
 *   as (a+)+ are rejected at validation time, which bounds the risk of catastrophic backtracking.
 */
import type { Condition, EvalContext, Segment } from './types';

export const REGEX_MAX_PATTERN = 256;
export const REGEX_MAX_INPUT = 1024;
const MAX_DEPTH = 16;

export interface CompiledSegment {
  segment: Segment;
  included: Set<string>;
  excluded: Set<string>;
}
export type SegmentLookup = Record<string, CompiledSegment>;

/** Returns an error message if the pattern is unsafe or invalid, otherwise null. */
export function checkRegex(pattern: string): string | null {
  if (pattern.length > REGEX_MAX_PATTERN) return `regex longer than ${REGEX_MAX_PATTERN} chars`;
  // A quantified group that itself contains a quantifier, e.g. (a+)+ or (\w*)*: classic ReDoS shape.
  if (/\([^)]*[+*][^)]*\)\s*[+*{]/.test(pattern)) return 'nested quantifiers are not allowed';
  try {
    new RegExp(pattern);
  } catch {
    return 'invalid regular expression';
  }
  return null;
}

const regexCache = new Map<string, RegExp | null>();
function getRegex(pattern: string): RegExp | null {
  let re = regexCache.get(pattern);
  if (re === undefined) {
    re = checkRegex(pattern) === null ? new RegExp(pattern) : null;
    if (regexCache.size > 1000) regexCache.clear();
    regexCache.set(pattern, re);
  }
  return re;
}

function sameValue(a: unknown, b: unknown): boolean {
  return typeof a === typeof b && a === b;
}

function parseSemver(v: unknown): [number, number, number, string | null] | null {
  if (typeof v !== 'string') return null;
  const m = /^v?(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?$/.exec(v);
  if (!m) return null;
  return [Number(m[1]), Number(m[2]), Number(m[3]), m[4] ?? null];
}

/** a > b by semver precedence (simplified: prerelease tags compared as plain strings). */
export function semverGreater(a: unknown, b: unknown): boolean {
  const x = parseSemver(a);
  const y = parseSemver(b);
  if (!x || !y) return false;
  for (let i = 0; i < 3; i++) if (x[i] !== y[i]) return (x[i] as number) > (y[i] as number);
  if (x[3] === y[3]) return false;
  if (x[3] === null) return true; // 1.0.0 > 1.0.0-beta
  if (y[3] === null) return false;
  return x[3] > y[3];
}

export function applyOperator(op: string, attr: unknown, values: unknown[]): boolean {
  switch (op) {
    case 'eq':
      return sameValue(attr, values[0]);
    case 'neq':
      return !sameValue(attr, values[0]);
    case 'in':
      return values.some((v) => sameValue(attr, v));
    case 'contains':
      return typeof attr === 'string' && values.some((v) => typeof v === 'string' && attr.includes(v));
    case 'startsWith':
      return typeof attr === 'string' && values.some((v) => typeof v === 'string' && attr.startsWith(v));
    case 'gt':
      return typeof attr === 'number' && typeof values[0] === 'number' && attr > values[0];
    case 'lt':
      return typeof attr === 'number' && typeof values[0] === 'number' && attr < values[0];
    case 'semverGt':
      return semverGreater(attr, values[0]);
    case 'regex': {
      if (typeof attr !== 'string' || attr.length > REGEX_MAX_INPUT || typeof values[0] !== 'string') return false;
      const re = getRegex(values[0]);
      return re !== null && re.test(attr);
    }
    default:
      return false;
  }
}

function attributeOf(ctx: EvalContext, name: string): unknown {
  if (name === 'key') return ctx.key;
  return ctx.attributes?.[name];
}

/**
 * Evaluates a condition tree. `trail` (optional) collects human-readable steps for `prism why`.
 */
export function matchCondition(
  cond: Condition,
  ctx: EvalContext,
  segments: SegmentLookup,
  trail?: string[],
  depth = 0,
): boolean {
  if (depth > MAX_DEPTH) return false;
  if ('all' in cond) return cond.all.every((c) => matchCondition(c, ctx, segments, trail, depth + 1));
  if ('any' in cond) return cond.any.some((c) => matchCondition(c, ctx, segments, trail, depth + 1));
  if ('segment' in cond) {
    const hit = matchSegment(cond.segment, ctx, segments, trail, depth + 1);
    const result = cond.negate ? !hit : hit;
    trail?.push(`  segment ${cond.negate ? 'NOT ' : ''}"${cond.segment}" -> ${result}`);
    return result;
  }
  const attr = attributeOf(ctx, cond.attribute);
  let result: boolean;
  if (attr === undefined || attr === null) result = false;
  else {
    const raw = applyOperator(cond.op, attr, cond.values);
    result = cond.negate ? !raw : raw;
  }
  trail?.push(
    `  ${cond.attribute} ${cond.negate ? 'NOT ' : ''}${cond.op} ${JSON.stringify(cond.values)} ` +
      `(actual ${JSON.stringify(attr ?? null)}) -> ${result}`,
  );
  return result;
}

export function matchSegment(
  key: string,
  ctx: EvalContext,
  segments: SegmentLookup,
  trail?: string[],
  depth = 0,
): boolean {
  const s = segments[key];
  if (!s) return false;
  if (s.excluded.has(ctx.key)) return false;
  if (s.included.has(ctx.key)) return true;
  if (!s.segment.condition) return false;
  return matchCondition(s.segment.condition, ctx, segments, trail, depth);
}
