/**
 * features/simulate.ts - Feature B: what-if analysis of a draft BEFORE it is published.
 *
 * A draft is a change set that is never served. The simulator:
 *   1. builds the document the draft WOULD produce (current version + changes) and validates it;
 *   2. samples real recent users (latest attributes from exposure events, newest first, capped);
 *   3. evaluates every affected flag for every sampled user under BOTH documents (evaluation is
 *      pure, so this is exact for the sampled users, not an estimate of rule logic);
 *   4. reports who flips, a from->to transition matrix, per-segment effects, dependent flags hit
 *      through prerequisites, and per-experiment enrollment changes with warnings.
 *
 * "Affected flags" = flags changed by the draft + flags using a changed segment + flags whose
 * experiment changed, plus everything downstream of those in the prerequisite graph.
 *
 * The result is only as representative as the sample: users never seen by an SDK are not in it.
 */
import { pool } from '../db';
import { compile, evaluate } from '../core/evaluate';
import { matchSegment } from '../core/conditions';
import { applyChanges, dependentsOf, segmentsOfFlag } from '../core/graph';
import type { ChangeSet, ConfigDoc } from '../core/types';
import { checkDoc, getCurrent } from '../store/versions';
import { srmTest } from '../stats/tests';

export interface SimulationReport {
  baseVersion: number;
  sampledUsers: number;
  affectedFlags: string[];
  flags: Array<{ flagKey: string; changed: number; changedPct: number; dependent: boolean; transitions: Array<{ from: string | null; to: string | null; count: number }> }>;
  segments: Array<{ segment: string; membersBefore: number; membersAfter: number; flipsAmongMembers: number }>;
  experiments: Array<{ experiment: string; flagKey: string; enrolledBefore: number; enrolledAfter: number; leaving: number; joining: number; switchedVariant: number; projectedSrmP: number | null }>;
  warnings: string[];
  elapsedMs: number;
}

function affected(before: ConfigDoc, changes: ChangeSet, after: ConfigDoc, only?: string): string[] {
  const roots = new Set<string>(Object.keys(changes.flags ?? {}));
  const changedSegments = new Set(Object.keys(changes.segments ?? {}));
  for (const doc of [before, after]) {
    for (const f of Object.values(doc.flags)) if (segmentsOfFlag(f).some((s) => changedSegments.has(s))) roots.add(f.key);
  }
  for (const key of Object.keys(changes.experiments ?? {})) {
    const e = after.experiments[key] ?? before.experiments[key];
    if (e) roots.add(e.flagKey);
  }
  if (only) for (const r of [...roots]) if (r !== only) roots.delete(r);
  const all = new Set(roots);
  for (const r of roots) for (const d of [...dependentsOf(before.flags, r), ...dependentsOf(after.flags, r)]) all.add(d);
  return [...all].sort();
}

export async function simulate(envId: number, changes: ChangeSet, opts: { flagKey?: string; sample?: number } = {}): Promise<SimulationReport> {
  const started = performance.now();
  const current = await getCurrent(pool, envId);
  const afterDoc = checkDoc(applyChanges(current.doc, changes));
  const before = compile(current.doc, current.version);
  const after = compile(afterDoc, current.version + 1);
  const flagKeys = affected(current.doc, changes, afterDoc, opts.flagKey);
  const roots = new Set(Object.keys(changes.flags ?? {}));

  const sample = Math.min(opts.sample ?? 50_000, 200_000);
  const users = (
    await pool.query('SELECT user_key, attributes FROM contexts WHERE env_id = $1 ORDER BY last_seen DESC LIMIT $2', [envId, sample])
  ).rows.map((r) => ({ key: r.user_key as string, attributes: r.attributes as Record<string, unknown> }));

  const flagStats = new Map(flagKeys.map((k) => [k, { changed: 0, matrix: new Map<string, number>() }]));
  const segKeys = new Set<string>(Object.keys(changes.segments ?? {}));
  for (const k of flagKeys) for (const doc of [current.doc, afterDoc]) if (doc.flags[k]) segmentsOfFlag(doc.flags[k]).forEach((s) => segKeys.add(s));
  const segStats = new Map([...segKeys].map((s) => [s, { before: 0, after: 0, flips: 0 }]));
  const expKeys = new Set<string>();
  for (const doc of [current.doc, afterDoc]) for (const e of Object.values(doc.experiments)) if (flagKeys.includes(e.flagKey)) expKeys.add(e.key);
  const expStats = new Map([...expKeys].map((k) => [k, { before: 0, after: 0, leaving: 0, joining: 0, switched: 0, afterCounts: new Map<string, number>() }]));

  for (const ctx of users) {
    let flipped = false;
    for (const key of flagKeys) {
      const b = evaluate(before, key, ctx);
      const a = evaluate(after, key, ctx);
      const s = flagStats.get(key)!;
      if (b.variation !== a.variation) {
        s.changed++;
        flipped = true;
        const t = `${b.variation}\u0000${a.variation}`;
        s.matrix.set(t, (s.matrix.get(t) ?? 0) + 1);
      }
      const eb = b.experiment?.key;
      const ea = a.experiment?.key;
      for (const ek of expKeys) {
        const es = expStats.get(ek)!;
        const inB = eb === ek;
        const inA = ea === ek;
        if (inB) es.before++;
        if (inA) {
          es.after++;
          es.afterCounts.set(a.variation as string, (es.afterCounts.get(a.variation as string) ?? 0) + 1);
        }
        if (inB && !inA) es.leaving++;
        if (!inB && inA) es.joining++;
        if (inB && inA && b.variation !== a.variation) es.switched++;
      }
    }
    for (const [seg, st] of segStats) {
      const inBefore = matchSegment(seg, ctx, before.segments);
      const inAfter = matchSegment(seg, ctx, after.segments);
      if (inBefore) st.before++;
      if (inAfter) st.after++;
      if ((inBefore || inAfter) && flipped) st.flips++;
    }
  }

  const n = users.length;
  const warnings: string[] = [];
  const experiments: SimulationReport['experiments'] = [];
  for (const [key, s] of expStats) {
    const cfg = afterDoc.experiments[key] ?? current.doc.experiments[key];
    const meta = (await pool.query('SELECT variants FROM experiments WHERE env_id = $1 AND key = $2', [envId, key])).rows[0];
    // Projected SRM: units already exposed (in Postgres) plus the sample's post-change enrollment,
    // tested against the weights the analysis will use (those recorded when the experiment was created).
    let projectedSrmP: number | null = null;
    if (meta && afterDoc.experiments[key]) {
      const weights: { variation: string; weight: number }[] = meta.variants;
      const existing = (await pool.query('SELECT variation, count(*)::int n FROM exposures WHERE env_id = $1 AND experiment_key = $2 GROUP BY variation', [envId, key])).rows;
      const counts = weights.map((w) => (existing.find((r) => r.variation === w.variation)?.n ?? 0) + (s.afterCounts.get(w.variation) ?? 0));
      const srm = srmTest(counts, weights.map((w) => w.weight));
      projectedSrmP = srm.pValue;
      if (srm.mismatch) warnings.push(`experiment "${key}": this change skews the variant ratio (projected SRM p = ${srm.pValue.toExponential(2)}); results would become untrustworthy`);
    }
    if (s.leaving > 0) warnings.push(`experiment "${key}": this change moves ${s.leaving} of ${n} sampled users (${pct(s.leaving, n)}) OUT of the experiment`);
    if (s.switched > 0) warnings.push(`experiment "${key}": ${s.switched} enrolled users would SWITCH variant mid-experiment (contaminates results)`);
    if (current.doc.experiments[key] && !afterDoc.experiments[key]) warnings.push(`experiment "${key}" would stop being served`);
    experiments.push({ experiment: key, flagKey: cfg.flagKey, enrolledBefore: s.before, enrolledAfter: s.after, leaving: s.leaving, joining: s.joining, switchedVariant: s.switched, projectedSrmP });
  }
  for (const [key, s] of flagStats) {
    if (!roots.has(key) && s.changed > 0) warnings.push(`dependent flag "${key}" changes for ${s.changed} users through prerequisites`);
  }
  if (n === 0) warnings.push('no users in the sample: SDKs have not sent exposure events for this environment yet');

  return {
    baseVersion: current.version,
    sampledUsers: n,
    affectedFlags: flagKeys,
    flags: [...flagStats].map(([flagKey, s]) => ({
      flagKey, changed: s.changed, changedPct: n ? s.changed / n : 0, dependent: !roots.has(flagKey),
      transitions: [...s.matrix].map(([t, count]) => {
        const [from, to] = t.split('\u0000');
        return { from: from === 'null' ? null : from, to: to === 'null' ? null : to, count };
      }).sort((a, b) => b.count - a.count),
    })),
    segments: [...segStats].map(([segment, s]) => ({ segment, membersBefore: s.before, membersAfter: s.after, flipsAmongMembers: s.flips })),
    experiments,
    warnings,
    elapsedMs: Math.round(performance.now() - started),
  };
}

const pct = (a: number, b: number) => `${b ? ((100 * a) / b).toFixed(1) : '0.0'}%`;

/** Feature B, part 2: the dependency neighbourhood of one flag, for `prism impact`. */
export async function impact(envId: number, flagKey: string) {
  const { doc, version } = await getCurrent(pool, envId);
  const flag = doc.flags[flagKey];
  if (!flag) return null;
  const upstream = (key: string, seen = new Set<string>()): Array<{ flagKey: string; requires: string; upstream: unknown[] }> =>
    (doc.flags[key]?.prerequisites ?? []).filter((p) => !seen.has(p.flagKey)).map((p) => ({
      flagKey: p.flagKey, requires: p.variation, upstream: upstream(p.flagKey, new Set([...seen, key])),
    }));
  return {
    version,
    flagKey,
    enabled: flag.enabled,
    killSwitch: flag.killSwitch,
    prerequisites: upstream(flagKey),
    dependents: dependentsOf(doc.flags, flagKey).map((k) => ({ flagKey: k, direct: doc.flags[k].prerequisites.some((p) => p.flagKey === flagKey) })),
    segments: segmentsOfFlag(flag),
    experiments: Object.values(doc.experiments).filter((e) => e.flagKey === flagKey).map((e) => ({ key: e.key, layer: e.layer.key, range: [e.layer.start, e.layer.end] })),
  };
}
