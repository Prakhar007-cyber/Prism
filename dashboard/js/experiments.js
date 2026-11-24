/**
 * dashboard/js/experiments.js - Experiments view: the list, and the full results report for one
 * experiment in the same order the stats engine enforces it:
 *   1. sample ratio mismatch (SRM) check - if it fails, nothing else is trustworthy;
 *   2. peeking guard - progress toward the planned sample size, verdicts hidden until reached;
 *   3. per-metric comparisons with confidence intervals (Bonferroni-adjusted alpha).
 */
import { api, env } from './api.js';
import { h, card, badge, table, alertBox, load, muted, pct, num, pValue, when, progress, colorFor } from './ui.js';

const statusBadge = (s) => badge(s, s === 'running' ? 'good' : s === 'draft' ? 'info' : '');

export async function renderExperiments(view) {
  const list = await api(env('/experiments'));
  const report = h('div');
  let selectedRow = null;
  const open = (exp, tr) => {
    selectedRow?.classList.remove('selected');
    tr?.classList.add('selected');
    selectedRow = tr;
    load(report, () => results(exp));
  };
  const tbl = table(
    [
      { label: 'Experiment', cell: (e) => h('strong', { class: 'mono' }, e.key) },
      { label: 'Flag', cell: (e) => h('span', { class: 'mono' }, e.flag_key) },
      { label: 'Layer', cell: (e) => e.layer_key ?? muted('own layer') },
      { label: 'Traffic', cell: (e) => pct(e.allocation / 10000) },
      { label: 'Variants', cell: (e) => e.variants.map((v) => `${v.variation} ${pct(v.weight / 10000)}`).join(' / ') },
      { label: 'Primary metric', cell: (e) => e.primary_metric },
      { label: 'Status', cell: (e) => statusBadge(e.status) },
      { label: 'Started', cell: (e) => when(e.started_at) },
    ],
    list,
    { onRow: open, empty: 'No experiments in this environment.' },
  );
  view.replaceChildren(
    h('h2', {}, 'Experiments'),
    card(tbl, h('p', { class: 'muted small' }, 'Click an experiment to see its results.')),
    report,
  );
  const first = list.find((e) => e.status === 'running') ?? list[0];
  if (first) open(first, tbl.querySelectorAll('tbody tr')[list.indexOf(first)]);
}

async function results(exp) {
  const r = await api(env(`/experiments/${encodeURIComponent(exp.key)}/results`));
  const srm = r.srm;
  const srmBox = !srm
    ? alertBox('SRM check: no exposures yet.', 'info')
    : srm.mismatch
      ? alertBox(`${srm.warning ?? 'Sample ratio mismatch'} — results below are NOT trustworthy.`, 'bad')
      : alertBox(
          `SRM check passed: observed ${srm.observed.join(' / ')} units vs expected ${srm.expected.map((x) => Math.round(x)).join(' / ')} (p = ${pValue(srm.pValue)}).`,
          'good',
        );
  return card(
    h(
      'h3',
      {},
      `Results: ${r.experiment} `,
      statusBadge(r.status),
      ' ',
      r.trustworthy ? null : badge('untrustworthy', 'bad'),
    ),
    srmBox,
    h('p', { class: 'small muted' }, `Analysis: ${r.analysis.method}. ${r.analysis.note}`),
    r.metrics.map((m) => metricBlock(m)),
  );
}

function metricBlock(m) {
  const fmtValue = (v) => (m.type === 'conversion' ? pct(v, 2) : num(v));
  const variants = table(
    [
      {
        label: 'Variant',
        cell: (v) =>
          h(
            'span',
            {},
            h('span', { class: 'dot', style: { background: colorFor(m.variants.indexOf(v)) } }),
            v.variation,
          ),
      },
      { label: 'Units', cell: (v) => num(v.units) },
      { label: m.type === 'conversion' ? 'Conversion rate' : 'Mean', cell: (v) => fmtValue(v.value) },
      {
        label: `Progress to ${num(m.requiredPerVariant)} per variant`,
        cell: (v) => h('div', {}, pct(Math.min(1, v.progress), 0), progress(v.progress)),
      },
    ],
    m.variants,
  );
  const verdict = m.ready
    ? m.comparisons?.length
      ? comparisons(m)
      : muted('Only one variant has data.')
    : alertBox(`Peeking guard: ${m.message}. The verdict stays hidden until then.`, 'warn');
  return h(
    'div',
    { style: { marginTop: '18px' } },
    h('h3', {}, `${m.key} `, muted(`(${m.type}${m.primary ? ', primary' : ', secondary'})`)),
    variants,
    verdict,
  );
}

function comparisons(m) {
  const rows = m.comparisons;
  // Shared scale across rows so intervals are visually comparable; 0 is always in view.
  const lo = Math.min(0, ...rows.map((c) => c.liftCiLow ?? c.ciLow));
  const hi = Math.max(0, ...rows.map((c) => c.liftCiHigh ?? c.ciHigh));
  const span = hi - lo || 1;
  const x = (v) => `${((v - lo) / span) * 100}%`;
  const ciBar = (c) => {
    const a = c.liftCiLow ?? c.ciLow;
    const b = c.liftCiHigh ?? c.ciHigh;
    const color = !c.significant ? 'var(--muted)' : b < 0 ? 'var(--bad)' : 'var(--good)';
    return h(
      'div',
      { class: 'ci', title: `interval ${pct(a)} to ${pct(b)}` },
      h('div', { class: 'zero', style: { left: x(0) } }),
      h('div', { class: 'range', style: { left: x(a), width: `${((b - a) / span) * 100}%`, background: color } }),
    );
  };
  return table(
    [
      { label: 'Comparison', cell: (c) => `${c.variation} vs ${c.vs}` },
      { label: 'Difference', cell: (c) => (m.type === 'conversion' ? pct(c.diff, 2) : num(c.diff)) },
      { label: 'Relative lift', cell: (c) => (c.relativeLift === null ? '-' : pct(c.relativeLift)) },
      { label: 'Interval', cell: ciBar },
      { label: 'p-value', cell: (c) => `${pValue(c.pValue)} (α ${num(c.alpha, 4)})` },
      { label: 'Test', cell: (c) => muted(c.test) },
      {
        label: 'Verdict',
        cell: (c) =>
          c.significant
            ? badge(c.diff > 0 ? 'better' : 'worse', c.diff > 0 ? 'good' : 'bad')
            : badge('no clear difference'),
      },
    ],
    rows,
  );
}
