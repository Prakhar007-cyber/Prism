/**
 * core/graph.ts - validating a config document and walking its dependency graph.
 *
 * Flags can depend on other flags (prerequisites) and on segments; experiments attach to flags.
 * Before any version is published we check referential integrity (every referenced variation,
 * flag and segment exists), regex safety, non-overlapping layer ranges, and that prerequisites
 * form a DAG. A prerequisite cycle (A needs B, B needs A) would make evaluation undefined.
 */
import { checkRegex } from './conditions';
import type { ChangeSet, Condition, ConfigDoc, FlagConfig, Serve } from './types';

/** Applies a draft's change set to a document (null = delete). Returns a new object. */
export function applyChanges(doc: ConfigDoc, changes: ChangeSet): ConfigDoc {
  const next: ConfigDoc = {
    flags: { ...doc.flags },
    segments: { ...doc.segments },
    experiments: { ...doc.experiments },
  };
  for (const section of ['flags', 'segments', 'experiments'] as const) {
    const target = next[section] as Record<string, unknown>;
    for (const [k, v] of Object.entries(changes[section] ?? {})) {
      if (v === null) delete target[k];
      else target[k] = v;
    }
  }
  return next;
}

/** Segment keys referenced anywhere inside a condition tree. */
export function segmentsIn(cond: Condition, out = new Set<string>()): Set<string> {
  if ('all' in cond) cond.all.forEach((c) => segmentsIn(c, out));
  else if ('any' in cond) cond.any.forEach((c) => segmentsIn(c, out));
  else if ('segment' in cond) out.add(cond.segment);
  return out;
}

function regexesIn(cond: Condition, out: string[] = []): string[] {
  if ('all' in cond) cond.all.forEach((c) => regexesIn(c, out));
  else if ('any' in cond) cond.any.forEach((c) => regexesIn(c, out));
  else if ('op' in cond && cond.op === 'regex') out.push(String(cond.values[0]));
  return out;
}

export function segmentsOfFlag(flag: FlagConfig): string[] {
  const out = new Set<string>();
  flag.rules.forEach((r) => segmentsIn(r.condition, out));
  return [...out].sort();
}

/** Depth-first search for a prerequisite cycle. Returns the cycle path, or null. */
export function findCycle(flags: Record<string, FlagConfig>): string[] | null {
  const state = new Map<string, 'visiting' | 'done'>();
  const stack: string[] = [];
  const visit = (key: string): string[] | null => {
    if (state.get(key) === 'done') return null;
    if (state.get(key) === 'visiting') return [...stack.slice(stack.indexOf(key)), key];
    state.set(key, 'visiting');
    stack.push(key);
    for (const p of flags[key]?.prerequisites ?? []) {
      const cycle = visit(p.flagKey);
      if (cycle) return cycle;
    }
    stack.pop();
    state.set(key, 'done');
    return null;
  };
  for (const key of Object.keys(flags)) {
    const cycle = visit(key);
    if (cycle) return cycle;
  }
  return null;
}

/** Flags that (transitively) list `flagKey` as a prerequisite: what breaks if it changes. */
export function dependentsOf(flags: Record<string, FlagConfig>, flagKey: string): string[] {
  const out = new Set<string>();
  const queue = [flagKey];
  while (queue.length) {
    const cur = queue.shift() as string;
    for (const f of Object.values(flags)) {
      if (!out.has(f.key) && f.prerequisites.some((p) => p.flagKey === cur)) {
        out.add(f.key);
        queue.push(f.key);
      }
    }
  }
  out.delete(flagKey);
  return [...out].sort();
}

function servedVariations(s: Serve): string[] {
  return 'variation' in s ? [s.variation] : s.rollout.map((w) => w.variation);
}

/** Returns a list of human-readable problems; empty means the document is publishable. */
export function validateDoc(doc: ConfigDoc): string[] {
  const errors: string[] = [];
  for (const flag of Object.values(doc.flags)) {
    const vars = new Set(flag.variations.map((v) => v.key));
    const need = (v: string, where: string) => {
      if (!vars.has(v)) errors.push(`flag "${flag.key}": ${where} references unknown variation "${v}"`);
    };
    if (vars.size !== flag.variations.length) errors.push(`flag "${flag.key}": duplicate variation keys`);
    need(flag.offVariation, 'offVariation');
    servedVariations(flag.fallthrough).forEach((v) => need(v, 'fallthrough'));
    Object.entries(flag.overrides).forEach(([u, v]) => need(v, `override for "${u}"`));
    for (const rule of flag.rules) {
      servedVariations(rule.serve).forEach((v) => need(v, `rule "${rule.id}"`));
      for (const s of segmentsIn(rule.condition)) {
        if (!doc.segments[s]) errors.push(`flag "${flag.key}": rule "${rule.id}" references unknown segment "${s}"`);
      }
      for (const re of regexesIn(rule.condition)) {
        const problem = checkRegex(re);
        if (problem) errors.push(`flag "${flag.key}": rule "${rule.id}": ${problem}`);
      }
    }
    for (const p of flag.prerequisites) {
      const pre = doc.flags[p.flagKey];
      if (!pre) errors.push(`flag "${flag.key}": prerequisite flag "${p.flagKey}" does not exist`);
      else if (!pre.variations.some((v) => v.key === p.variation))
        errors.push(`flag "${flag.key}": prerequisite "${p.flagKey}" has no variation "${p.variation}"`);
    }
  }
  for (const seg of Object.values(doc.segments)) {
    if (!seg.condition) continue;
    for (const re of regexesIn(seg.condition)) {
      const problem = checkRegex(re);
      if (problem) errors.push(`segment "${seg.key}": ${problem}`);
    }
  }
  const cycle = findCycle(doc.flags);
  if (cycle) errors.push(`prerequisite cycle: ${cycle.join(' -> ')}`);

  const flagsWithExp = new Set<string>();
  const exps = Object.values(doc.experiments);
  for (const e of exps) {
    const flag = doc.flags[e.flagKey];
    if (!flag) errors.push(`experiment "${e.key}": flag "${e.flagKey}" does not exist`);
    else
      e.variants.forEach((w) => {
        if (!flag.variations.some((v) => v.key === w.variation))
          errors.push(`experiment "${e.key}": unknown variation "${w.variation}"`);
      });
    if (flagsWithExp.has(e.flagKey)) errors.push(`flag "${e.flagKey}" already has a running experiment`);
    flagsWithExp.add(e.flagKey);
    if (e.layer.start >= e.layer.end) errors.push(`experiment "${e.key}": empty layer range`);
    for (const other of exps) {
      if (other.key <= e.key || other.layer.key !== e.layer.key) continue;
      if (e.layer.start < other.layer.end && other.layer.start < e.layer.end)
        errors.push(`experiments "${e.key}" and "${other.key}" overlap in layer "${e.layer.key}"`);
    }
  }
  return errors;
}

export interface PrerequisiteNode {
  flagKey: string;
  requires: string;
  upstream: PrerequisiteNode[];
}

/**
 * The dependency neighbourhood of one flag (feature B, `prism impact`): its prerequisite tree
 * (upstream), every flag that depends on it (downstream), the segments it uses, and attached
 * experiments. Returns null if the flag does not exist.
 */
export function impactOf(doc: ConfigDoc, flagKey: string) {
  const flag = doc.flags[flagKey];
  if (!flag) return null;
  const upstream = (key: string, seen: Set<string>): PrerequisiteNode[] =>
    (doc.flags[key]?.prerequisites ?? [])
      .filter((p) => !seen.has(p.flagKey))
      .map((p) => ({
        flagKey: p.flagKey,
        requires: p.variation,
        upstream: upstream(p.flagKey, new Set([...seen, key])),
      }));
  return {
    flagKey,
    enabled: flag.enabled,
    killSwitch: flag.killSwitch,
    prerequisites: upstream(flagKey, new Set()),
    dependents: dependentsOf(doc.flags, flagKey).map((k) => ({
      flagKey: k,
      direct: doc.flags[k].prerequisites.some((p) => p.flagKey === flagKey),
    })),
    segments: segmentsOfFlag(flag),
    experiments: Object.values(doc.experiments)
      .filter((e) => e.flagKey === flagKey)
      .map((e) => ({ key: e.key, layer: e.layer.key, range: [e.layer.start, e.layer.end] })),
  };
}
