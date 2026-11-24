/**
 * dashboard/js/insights.js - the two "original feature" views that answer questions:
 *   - Why & timeline (feature A): which variant did user U get for flag F at time T, and why;
 *     plus every point in history where U's variant changed.
 *   - Simulate (feature B): what an unpublished draft would change for recently seen real users,
 *     before anyone publishes it.
 * Both are read-only: simulate evaluates in memory and never writes a version.
 */
import { api, env } from './api.js';
import { h, card, badge, table, alertBox, load, muted, pct, num, when } from './ui.js';

const field = (label, input) => h('label', {}, label, input);

export async function renderWhy(view, params) {
  const flags = (await api(env('/flags'))).flags.map((f) => f.key);
  const flagSel = h(
    'select',
    { name: 'flag' },
    flags.map((k) => h('option', { value: k }, k)),
  );
  if (params.get('flag')) flagSel.value = params.get('flag');
  const user = h('input', { name: 'user', value: params.get('user') ?? 'user-42', required: true });
  const at = h('input', { name: 'at', type: 'datetime-local', step: '1' });
  const out = h('div');
  const run = (e) => {
    e?.preventDefault();
    const q = new URLSearchParams({ flag: flagSel.value, user: user.value.trim() });
    if (at.value) q.set('at', new Date(at.value).toISOString());
    load(out, () => whyResult(q));
  };
  const form = h(
    'form',
    { class: 'inline', onsubmit: run },
    field('Flag', flagSel),
    field('User key', user),
    field('At time (blank = now)', at),
    h('button', { type: 'submit' }, 'Explain'),
  );
  view.replaceChildren(
    h('h2', {}, 'Why & timeline ', muted('time-travel evaluation')),
    card(form, h('p', { class: 'small muted' }, 'Re-evaluates the exact config version that was live at that moment.')),
    out,
  );
  if (flags.length) run();
}

async function whyResult(q) {
  const tq = new URLSearchParams({ flag: q.get('flag'), user: q.get('user') });
  const [why, timeline] = await Promise.all([api(env(`/why?${q}`)), api(env(`/timeline?${tq}`))]);
  const attrs = Object.entries(why.context.attributes ?? {});
  return [
    card(
      h('h3', {}, 'Result'),
      h(
        'div',
        { class: 'grid' },
        h(
          'div',
          {},
          muted('Variation'),
          h('div', { class: 'stat mono' }, `${why.variation} = ${JSON.stringify(why.value)}`),
        ),
        h(
          'div',
          {},
          muted('Reason'),
          h('div', {}, badge(why.reason.kind, 'info')),
          why.bucket !== null ? muted(`bucket ${why.bucket} / 10000`) : null,
        ),
        h(
          'div',
          {},
          muted('Config version'),
          h('div', {}, `v${why.version} by ${why.publishedBy} `, when(why.publishedAt)),
          muted(why.versionMessage ?? ''),
        ),
      ),
      h(
        'p',
        { class: 'small muted' },
        `Attributes (${why.attributesSource}): `,
        attrs.length ? attrs.map(([k, v]) => `${k}=${JSON.stringify(v)}`).join(', ') : 'none known',
      ),
      why.experiment
        ? alertBox(
            `Enrolled in experiment "${why.experiment.key}" (unit ${why.experiment.unit} = ${why.experiment.unitKey}, layer bucket ${why.experiment.layerBucket} / 10000).`,
            'info',
          )
        : null,
      h('h3', {}, 'Reason trail'),
      h('pre', { class: 'trail' }, why.trail.join('\n')),
    ),
    card(
      h('h3', {}, 'Timeline ', muted(`${timeline.versionsChecked} versions checked`)),
      table(
        [
          { label: 'Version', cell: (c) => `v${c.version}` },
          { label: 'When', cell: (c) => when(c.publishedAt) },
          { label: 'Change', cell: (c) => h('span', { class: 'mono' }, `${c.from ?? '(none)'} → ${c.to ?? '(none)'}`) },
          { label: 'Reason', cell: (c) => badge(c.reason, 'info') },
          { label: 'Published by', cell: (c) => c.publishedBy },
          { label: 'Message', cell: (c) => muted(c.message ?? '') },
        ],
        timeline.changes,
        { empty: "This user's variant never changed." },
      ),
    ),
  ];
}

export async function renderSimulate(view) {
  const drafts = (await api(env('/drafts'))).filter((d) => d.status === 'draft' || d.status === 'pending_approval');
  drafts.sort((a, b) => b.id - a.id);
  const out = h('div');
  const tbl = table(
    [
      { label: 'Draft', cell: (d) => `#${d.id}` },
      { label: 'Message', cell: (d) => d.message ?? muted('(none)') },
      { label: 'Changes', cell: (d) => h('span', { class: 'mono' }, changedKeys(d).join(', ') || '-') },
      { label: 'Status', cell: (d) => badge(d.status, d.status === 'pending_approval' ? 'warn' : 'info') },
      { label: 'Base', cell: (d) => `v${d.baseVersion}` },
      { label: 'By', cell: (d) => d.createdBy },
    ],
    drafts,
    {
      empty: 'No open drafts. Create one with: npm run prism -- flags draft checkout-v2 --rollout 50',
      onRow: (d) => load(out, () => simulation(d)),
    },
  );
  view.replaceChildren(
    h('h2', {}, 'Simulate ', muted('what would this draft change?')),
    card(
      tbl,
      h('p', { class: 'small muted' }, 'Click a draft to replay it against recently seen users. Nothing is published.'),
    ),
    out,
  );
}

function changedKeys(d) {
  return Object.entries(d.changes ?? {}).flatMap(([kind, m]) =>
    Object.keys(m ?? {}).map((k) => `${kind.replace(/s$/, '')}:${k}`),
  );
}

async function simulation(draft) {
  const s = await api(env('/simulate'), { method: 'POST', body: { draftId: draft.id } });
  return card(
    h('h3', {}, `Draft #${draft.id}: ${draft.message ?? ''}`),
    h(
      'p',
      { class: 'muted small' },
      `${num(s.sampledUsers)} real users replayed against v${s.baseVersion} in ${s.elapsedMs} ms.`,
    ),
    s.warnings.map((w) => alertBox(w, 'warn')),
    table(
      [
        {
          label: 'Flag',
          cell: (f) => h('span', { class: 'mono' }, f.flagKey, f.dependent ? muted(' (via prerequisite)') : null),
        },
        { label: 'Users changed', cell: (f) => `${num(f.changed)} (${pct(f.changedPct)})` },
        {
          label: 'Transitions',
          cell: (f) =>
            h(
              'div',
              {},
              f.transitions.map((t) =>
                h('div', { class: 'mono' }, `${t.from ?? '(none)'} → ${t.to ?? '(none)'}: ${num(t.count)}`),
              ),
            ),
        },
      ],
      s.flags,
      { empty: 'No user in the sample would see a different value.' },
    ),
    s.experiments.length
      ? [
          h('h3', { style: { marginTop: '16px' } }, 'Experiment effects'),
          table(
            [
              { label: 'Experiment', cell: (e) => e.experiment },
              { label: 'Enrolled', cell: (e) => `${num(e.enrolledBefore)} → ${num(e.enrolledAfter)}` },
              { label: 'Leaving / joining', cell: (e) => `${num(e.leaving)} / ${num(e.joining)}` },
              { label: 'Switched variant', cell: (e) => num(e.switchedVariant) },
              {
                label: 'Projected SRM p',
                cell: (e) => (e.projectedSrmP === null ? '-' : e.projectedSrmP.toExponential(2)),
              },
            ],
            s.experiments,
          ),
        ]
      : null,
  );
}
