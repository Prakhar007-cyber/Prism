/**
 * cli/render.ts - turns API responses into readable terminal output (tables, trees, reports).
 * Pure formatting: no I/O besides returning strings.
 */

export function table(rows: Array<Record<string, unknown>>, columns?: string[]): string {
  if (rows.length === 0) return '(none)';
  const cols = columns ?? Object.keys(rows[0]);
  const cell = (v: unknown) =>
    v === null || v === undefined ? '-' : typeof v === 'object' ? JSON.stringify(v) : String(v);
  const widths = cols.map((c) => Math.min(60, Math.max(c.length, ...rows.map((r) => cell(r[c]).length))));
  const line = (vals: string[]) => vals.map((v, i) => v.slice(0, widths[i]).padEnd(widths[i])).join('  ');
  return [
    line(cols),
    line(widths.map((w) => '-'.repeat(w))),
    ...rows.map((r) => line(cols.map((c) => cell(r[c])))),
  ].join('\n');
}

const pct = (x: number) => `${(x * 100).toFixed(2)}%`;
const num = (x: number | null | undefined, d = 4) => (x === null || x === undefined ? '-' : x.toFixed(d));

/* eslint-disable @typescript-eslint/no-explicit-any -- API responses are rendered field by field */
export function renderWhy(w: any): string {
  return [
    `flag ${w.flagKey}  user ${w.userKey}  at ${w.at}`,
    `config version ${w.version} (published ${w.publishedAt} by ${w.publishedBy}${w.versionMessage ? `: "${w.versionMessage}"` : ''})`,
    `attributes: ${JSON.stringify(w.context.attributes)} [${w.attributesSource}]`,
    '',
    `RESULT: ${w.variation} = ${JSON.stringify(w.value)}   reason ${w.reason.kind}${w.reason.ruleId ? ` (rule ${w.reason.ruleId})` : ''}` +
      (w.bucket !== null ? `   bucket ${w.bucket}/10000` : ''),
    '',
    'reason trail:',
    ...w.trail.map((s: string) => `  ${s}`),
  ].join('\n');
}

export function renderTimeline(t: any): string {
  return [
    `flag ${t.flagKey}, user ${t.userKey}: ${t.changes.length} change(s) across ${t.versionsChecked} versions [attributes: ${t.attributesSource}]`,
    table(
      t.changes.map((c: any) => ({
        version: `v${c.version}`,
        at: c.publishedAt,
        by: c.publishedBy,
        change: `${c.from ?? '(none)'} -> ${c.to}`,
        reason: c.reason,
        message: c.message,
      })),
    ),
  ].join('\n');
}

export function renderSimulation(s: any): string {
  const out = [`simulated draft on top of v${s.baseVersion}: ${s.sampledUsers} sampled users, ${s.elapsedMs} ms`, ''];
  for (const f of s.flags) {
    out.push(
      `flag ${f.flagKey}${f.dependent ? ' (dependent via prerequisites)' : ''}: ${f.changed} users change variant (${pct(f.changedPct)})`,
    );
    for (const t of f.transitions)
      out.push(`    ${String(t.from).padEnd(12)} -> ${String(t.to).padEnd(12)} ${t.count}`);
  }
  if (s.segments.length) out.push('', table(s.segments));
  if (s.experiments.length) out.push('', table(s.experiments));
  out.push('', s.warnings.length ? 'WARNINGS:' : 'no warnings', ...s.warnings.map((w: string) => `  ! ${w}`));
  return out.join('\n');
}

/** ASCII dependency graph: upstream prerequisites, the flag, downstream dependents, segments, experiments. */
export function renderImpact(g: any): string {
  const out = [
    `impact of flag "${g.flagKey}" (config v${g.version}${g.killSwitch ? ', KILL SWITCH ON' : ''}${g.enabled ? '' : ', disabled'})`,
    '',
  ];
  const up = (nodes: any[], indent: string) => {
    nodes.forEach((n, i) => {
      const last = i === nodes.length - 1;
      out.push(`${indent}${last ? '└─' : '├─'} ${n.flagKey} must be "${n.requires}"`);
      up(n.upstream, indent + (last ? '   ' : '│  '));
    });
  };
  out.push('prerequisites (upstream):');
  if (g.prerequisites.length) up(g.prerequisites, '  ');
  else out.push('  (none)');
  out.push('', `  [ ${g.flagKey} ]`, '      │');
  out.push('dependents (downstream, break if this flag changes):');
  if (g.dependents.length)
    g.dependents.forEach((d: any, i: number) =>
      out.push(`  ${i === g.dependents.length - 1 ? '└─' : '├─'} ${d.flagKey}${d.direct ? '' : ' (transitive)'}`),
    );
  else out.push('  (none)');
  out.push('', `segments used: ${g.segments.length ? g.segments.join(', ') : '(none)'}`);
  out.push(
    `experiments: ${g.experiments.length ? g.experiments.map((e: any) => `${e.key} [layer ${e.layer}, buckets ${e.range[0]}-${e.range[1]}]`).join(', ') : '(none)'}`,
  );
  return out.join('\n');
}

export function renderResults(r: any): string {
  const out = [`experiment ${r.experiment} (${r.status}) - ${r.analysis.method} analysis`, `  ${r.analysis.note}`, ''];
  out.push(
    r.srm.warning
      ? `!!! ${r.srm.warning}`
      : `SRM check ok (p = ${num(r.srm.pValue)}; observed ${r.srm.observed.join(' / ')})`,
    '',
  );
  for (const m of r.metrics) {
    out.push(`${m.primary ? 'PRIMARY' : 'secondary'} metric ${m.key} (${m.type}): ${m.message}`);
    out.push(
      table(
        m.variants.map((v: any) => ({
          variant: v.variation,
          units: v.units,
          value: num(v.value),
          progress: v.progress === null ? '-' : pct(v.progress),
        })),
      ),
    );
    if (m.comparisons) {
      out.push(
        table(
          m.comparisons.map((c: any) => ({
            variant: `${c.variation} vs ${c.vs}`,
            diff: num(c.diff),
            ci: `[${num(c.ciLow)}, ${num(c.ciHigh)}]`,
            lift: c.relativeLift === null ? '-' : pct(c.relativeLift),
            p: num(c.pValue),
            alpha: num(c.alpha),
            verdict: c.significant ? 'SIGNIFICANT' : 'not significant',
            test: c.test,
          })),
        ),
      );
    }
    out.push('');
  }
  return out.join('\n');
}

export function renderDrift(d: any): string {
  return [
    `drift audit: ${d.status}`,
    `  samples checked ${d.checked}, mismatches ${d.mismatched} (${pct(d.mismatchRate)})`,
    '',
    d.bySdk.length ? table(d.bySdk) : '',
    d.recent.length
      ? '\nrecent incidents:\n' +
        table(
          d.recent.map((x: any) => ({
            sdk: x.sdk,
            flag: x.flagKey,
            v: x.configVersion,
            user: x.context.key,
            sdk_says: `${x.sdkVariation}/${x.sdkBucket}`,
            server_says: `${x.serverVariation}/${x.serverBucket}`,
          })),
        )
      : '',
  ].join('\n');
}

export function renderInteractions(r: any): string {
  const out = [`interaction scan: ${r.testsRun} test(s), Bonferroni-adjusted alpha ${num(r.adjustedAlpha)}`, ''];
  if (!r.results.length) out.push('no overlapping running experiments');
  for (const x of r.results) {
    out.push(
      `${x.flagged ? '!! ' : '   '}${x.measured} (${x.metric}, ${x.aTreatment}) moderated by ${x.moderator} (${x.bTreatment}), overlap ${x.overlap}`,
    );
    out.push(
      `      effect when ${x.moderator}=control ${num(x.effectWhenBControl)}, when ${x.moderator}=${x.bTreatment} ${num(x.effectWhenBTreatment)}, diff ${num(x.difference)}, z ${num(x.z, 2)}, p ${num(x.pValue)}`,
    );
    out.push(`      ${x.message}`);
  }
  return out.join('\n');
}
