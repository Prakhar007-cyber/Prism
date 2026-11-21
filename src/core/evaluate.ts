/**
 * core/evaluate.ts - the reference evaluation engine.
 *
 * evaluate(compiledConfig, flagKey, context) is a PURE function: no I/O, no clock, no randomness.
 * Given the same config version and context it always returns the same answer. That property is
 * what makes time-travel (`prism why`), the change simulator and the drift auditor possible.
 *
 * Evaluation order for one flag (first step that decides wins):
 *   1. flag missing             -> null, FLAG_NOT_FOUND
 *   2. kill switch on           -> offVariation, KILL_SWITCH
 *   3. flag disabled            -> offVariation, OFF
 *   4. individual override      -> that variation, OVERRIDE
 *   5. prerequisites            -> offVariation if any prerequisite flag resolves to another variation
 *   6. targeting rules, in order -> first matching rule's serve (fixed variation or rollout)
 *   7. running experiment       -> if the unit falls inside the experiment's layer range, the
 *                                  experiment's weighted variant, EXPERIMENT
 *   8. fallthrough              -> default serve (fixed or percentage rollout), FALLTHROUGH
 */
import { bucket, pickWeighted, resolveServe } from './hash';
import { matchCondition, type SegmentLookup } from './conditions';
import type { ConfigDoc, EvalContext, EvalResult, ExperimentConfig, FlagConfig, ReasonKind } from './types';

export interface Compiled {
  version: number;
  doc: ConfigDoc;
  segments: SegmentLookup;
  experimentByFlag: Record<string, ExperimentConfig>;
}

/** Pre-computes lookup structures once per config version so each evaluation is cheap. */
export function compile(doc: ConfigDoc, version: number): Compiled {
  const segments: SegmentLookup = {};
  for (const [k, s] of Object.entries(doc.segments)) {
    segments[k] = { segment: s, included: new Set(s.included), excluded: new Set(s.excluded) };
  }
  const experimentByFlag: Record<string, ExperimentConfig> = {};
  for (const e of Object.values(doc.experiments)) experimentByFlag[e.flagKey] = e;
  return { version, doc, segments, experimentByFlag };
}

/** The assignment unit for an experiment: the user key, or the org/device attribute. */
export function unitKeyFor(unit: ExperimentConfig['unit'], ctx: EvalContext): string | null {
  if (unit === 'user') return ctx.key;
  const v = ctx.attributes?.[unit];
  return typeof v === 'string' && v.length > 0 ? v : null;
}

const MAX_PREREQ_DEPTH = 10;

export function evaluate(c: Compiled, flagKey: string, ctx: EvalContext, opts: { explain?: boolean } = {}): EvalResult {
  const trail = opts.explain ? [`config version ${c.version}, flag "${flagKey}", context key "${ctx.key}"`] : undefined;
  return evalFlag(c, flagKey, ctx, trail, 0);
}

export function evaluateAll(c: Compiled, ctx: EvalContext): Record<string, EvalResult> {
  const out: Record<string, EvalResult> = {};
  for (const key of Object.keys(c.doc.flags)) out[key] = evalFlag(c, key, ctx, undefined, 0);
  return out;
}

function result(
  flag: FlagConfig,
  variation: string,
  kind: ReasonKind,
  trail: string[] | undefined,
  extra: Partial<EvalResult> = {},
): EvalResult {
  const value = flag.variations.find((v) => v.key === variation)?.value ?? null;
  trail?.push(`=> ${kind}: variation "${variation}" (value ${JSON.stringify(value)})`);
  return { flagKey: flag.key, variation, value, reason: { kind, ...extra.reason }, ...extra, trail };
}

function evalFlag(
  c: Compiled,
  flagKey: string,
  ctx: EvalContext,
  trail: string[] | undefined,
  depth: number,
): EvalResult {
  const flag = c.doc.flags[flagKey];
  if (!flag) {
    trail?.push(`=> flag "${flagKey}" does not exist in version ${c.version}`);
    return { flagKey, variation: null, value: null, reason: { kind: 'FLAG_NOT_FOUND' }, trail };
  }
  if (flag.killSwitch) return result(flag, flag.offVariation, 'KILL_SWITCH', trail);
  if (!flag.enabled) return result(flag, flag.offVariation, 'OFF', trail);

  const override = flag.overrides[ctx.key];
  if (override !== undefined) return result(flag, override, 'OVERRIDE', trail);

  // Prerequisites. Cycles are rejected when a config is published (core/graph.ts); the depth
  // limit here is only a second line of defence.
  for (const p of flag.prerequisites) {
    const sub = depth >= MAX_PREREQ_DEPTH ? null : evalFlag(c, p.flagKey, ctx, undefined, depth + 1);
    const ok = sub !== null && sub.variation === p.variation;
    trail?.push(
      `prerequisite "${p.flagKey}" must be "${p.variation}", got "${sub?.variation ?? 'n/a'}" -> ${ok ? 'pass' : 'FAIL'}`,
    );
    if (!ok)
      return result(flag, flag.offVariation, 'PREREQUISITE_FAILED', trail, {
        reason: { kind: 'PREREQUISITE_FAILED', prerequisite: p.flagKey },
      });
  }
  if (flag.prerequisites.length === 0) trail?.push('no prerequisites');

  for (let i = 0; i < flag.rules.length; i++) {
    const rule = flag.rules[i];
    trail?.push(`rule #${i + 1} "${rule.id}"${rule.description ? ` (${rule.description})` : ''}:`);
    if (matchCondition(rule.condition, ctx, c.segments, trail)) {
      const served = resolveServe(rule.serve, flag.key, flag.salt, ctx.key);
      if (served.bucket !== undefined) trail?.push(`rollout bucket ${served.bucket} of 10000`);
      return result(flag, served.variation, 'RULE_MATCH', trail, {
        reason: { kind: 'RULE_MATCH', ruleId: rule.id, ruleIndex: i },
        bucket: served.bucket,
      });
    }
    trail?.push(`rule #${i + 1} did not match`);
  }

  const exp = c.experimentByFlag[flag.key];
  if (exp) {
    const unitKey = unitKeyFor(exp.unit, ctx);
    if (unitKey === null) {
      trail?.push(`experiment "${exp.key}": context has no ${exp.unit} unit -> not enrolled`);
    } else {
      // Layer bucket decides WHETHER the unit is in this experiment (mutually exclusive ranges
      // per layer); a second, independent bucket decides WHICH variant.
      const lb = bucket(exp.layer.key, exp.layer.salt, unitKey);
      const inRange = lb >= exp.layer.start && lb < exp.layer.end;
      trail?.push(
        `experiment "${exp.key}": layer "${exp.layer.key}" bucket ${lb}, range [${exp.layer.start}, ${exp.layer.end}) -> ${inRange ? 'enrolled' : 'not enrolled'}`,
      );
      if (inRange) {
        const vb = bucket(exp.key, exp.salt, unitKey);
        trail?.push(`experiment variant bucket ${vb} of 10000`);
        return result(flag, pickWeighted(exp.variants, vb), 'EXPERIMENT', trail, {
          bucket: vb,
          experiment: { key: exp.key, unit: exp.unit, unitKey, layerBucket: lb },
        });
      }
    }
  }

  const served = resolveServe(flag.fallthrough, flag.key, flag.salt, ctx.key);
  if (served.bucket !== undefined) trail?.push(`fallthrough rollout bucket ${served.bucket} of 10000`);
  return result(flag, served.variation, 'FALLTHROUGH', trail, { bucket: served.bucket });
}
