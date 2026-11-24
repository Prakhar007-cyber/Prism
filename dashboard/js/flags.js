/**
 * dashboard/js/flags.js - Flags view: every flag in the current config version, its state,
 * targeting rules and fallthrough rollout, plus a detail panel with the dependency graph
 * (prerequisites, dependents, segments, experiments) from GET /impact.
 */
import { api, env } from './api.js';
import { h, card, badge, table, weightBar, colorFor, describeCondition, load, muted } from './ui.js';

export function flagStatus(flag) {
  if (flag.killSwitch) return badge('KILLED', 'bad');
  if (!flag.enabled) return badge('off', '');
  return badge('on', 'good');
}

/** Visualizes a serve clause: a single variation, or a weighted rollout as a stacked bar. */
export function serveView(flag, serve) {
  const idx = (key) => flag.variations.findIndex((v) => v.key === key);
  if ('variation' in serve) {
    return h(
      'span',
      {},
      h('span', { class: 'dot', style: { background: colorFor(idx(serve.variation)) } }),
      serve.variation,
    );
  }
  return weightBar(
    serve.rollout.map((r) => ({ label: r.variation, weight: r.weight, color: colorFor(idx(r.variation)) })),
  );
}

export async function renderFlags(view) {
  const data = await api(env('/flags'));
  const detail = h('div');
  let selectedRow = null;
  const tbl = table(
    [
      { label: 'Flag', cell: (f) => h('strong', { class: 'mono' }, f.key) },
      { label: 'Type', cell: (f) => muted(f.type) },
      { label: 'Status', cell: flagStatus },
      {
        label: 'Targeting',
        cell: (f) =>
          [
            f.rules.length ? `${f.rules.length} rule${f.rules.length > 1 ? 's' : ''}` : null,
            f.prerequisites.length
              ? `needs ${f.prerequisites.map((p) => `${p.flagKey}=${p.variation}`).join(', ')}`
              : null,
            Object.keys(f.overrides).length ? `${Object.keys(f.overrides).length} overrides` : null,
          ]
            .filter(Boolean)
            .join(' · ') || muted('none'),
      },
      { label: 'Everyone else gets', cell: (f) => serveView(f, f.fallthrough) },
    ],
    data.flags,
    {
      empty: 'No flags in this environment yet. Create one with: npm run prism -- flags create <key>',
      onRow: (flag, tr) => {
        selectedRow?.classList.remove('selected');
        tr.classList.add('selected');
        selectedRow = tr;
        load(detail, () => flagDetail(flag));
        detail.scrollIntoView({ behavior: 'smooth', block: 'start' });
      },
    },
  );
  view.replaceChildren(
    h('h2', {}, 'Flags ', muted(`config version ${data.version}`)),
    card(tbl, h('p', { class: 'muted small' }, 'Click a flag to see its rules and dependency graph.')),
    detail,
  );
}

/** Nested list of the upstream prerequisite tree: A needs B=on, which needs C=on, ... */
function prereqTree(nodes) {
  return h(
    'ul',
    {},
    nodes.map((n) =>
      h(
        'li',
        { class: 'mono' },
        `${n.flagKey} must be ${n.requires}`,
        n.upstream.length ? prereqTree(n.upstream) : null,
      ),
    ),
  );
}

async function flagDetail(flag) {
  const impact = await api(env(`/impact?flag=${encodeURIComponent(flag.key)}`));
  const rules = flag.rules.length
    ? h(
        'ol',
        {},
        flag.rules.map((r) =>
          h(
            'li',
            { style: { marginBottom: '8px' } },
            h('strong', {}, r.id),
            r.description ? muted(` - ${r.description}`) : null,
            h('div', { class: 'mono' }, `if ${describeCondition(r.condition)}`),
            h('div', {}, 'serve ', serveView(flag, r.serve)),
          ),
        ),
      )
    : muted('No targeting rules: everyone goes to the fallthrough.');

  const list = (items, fmt, empty) =>
    items.length
      ? h(
          'ul',
          {},
          items.map((i) => h('li', { class: 'mono' }, fmt(i))),
        )
      : muted(empty);

  return card(
    h('h3', {}, `Flag "${flag.key}" `, flagStatus(flag)),
    h(
      'div',
      { class: 'grid' },
      h(
        'div',
        {},
        h('h3', {}, 'Evaluation order'),
        h(
          'p',
          { class: 'small muted' },
          'kill switch → off → overrides → prerequisites → rules (first match) → experiment → fallthrough',
        ),
        h('div', {}, 'Off / killed serves: ', h('strong', { class: 'mono' }, flag.offVariation)),
        h(
          'div',
          {},
          'Variations: ',
          flag.variations.map((v, i) =>
            h(
              'span',
              { style: { marginRight: '10px' } },
              h('span', { class: 'dot', style: { background: colorFor(i) } }),
              `${v.key} = ${JSON.stringify(v.value)}`,
            ),
          ),
        ),
        h('h3', { style: { marginTop: '14px' } }, 'Rules'),
        rules,
        h('div', {}, 'Fallthrough: ', serveView(flag, flag.fallthrough)),
      ),
      h(
        'div',
        {},
        h('h3', {}, 'Dependency graph'),
        h('div', {}, h('strong', {}, 'Depends on')),
        impact.prerequisites.length ? prereqTree(impact.prerequisites) : muted('nothing'),
        h('div', {}, h('strong', {}, 'Flags that depend on it')),
        list(impact.dependents, (d) => `${d.flagKey}${d.direct ? '' : ' (indirect)'}`, 'none'),
        h('div', {}, h('strong', {}, 'Segments used')),
        list(impact.segments, (s) => s, 'none'),
        h('div', {}, h('strong', {}, 'Experiments on this flag')),
        list(impact.experiments, (e) => `${e.key} (layer ${e.layer}, buckets ${e.range[0]}-${e.range[1]})`, 'none'),
        h('p', {}, h('a', { href: `#why?flag=${encodeURIComponent(flag.key)}` }, 'Explain this flag for a user →')),
      ),
    ),
  );
}
