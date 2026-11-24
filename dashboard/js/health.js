/**
 * dashboard/js/health.js - History and Health views.
 *   - History: every immutable config version and the audit log (who changed what, when).
 *   - Health: server/Postgres/Redis status, the SDK drift auditor (feature C) and the
 *     experiment interaction detector (feature D).
 */
import { api, env, health } from './api.js';
import { h, card, badge, table, alertBox, muted, pct, num, pValue, when } from './ui.js';

export async function renderHistory(view) {
  const [versions, audit] = await Promise.all([api(env('/versions')), api(env('/audit'))]);
  versions.sort((a, b) => b.version - a.version);
  view.replaceChildren(
    h('h2', {}, 'History'),
    card(
      h('h3', {}, 'Config versions ', muted('immutable; rollback publishes a new version')),
      table(
        [
          { label: 'Version', cell: (v) => h('strong', {}, `v${v.version}`) },
          { label: 'Published', cell: (v) => when(v.publishedAt) },
          { label: 'By', cell: (v) => v.createdBy },
          { label: 'Message', cell: (v) => v.message ?? '' },
          { label: 'Flags', cell: (v) => num(v.flags) },
        ],
        versions,
      ),
    ),
    card(
      h('h3', {}, 'Audit log'),
      table(
        [
          { label: 'When', cell: (a) => when(a.created_at) },
          { label: 'Actor', cell: (a) => a.actor },
          { label: 'Action', cell: (a) => badge(a.action, 'info') },
          { label: 'Target', cell: (a) => h('span', { class: 'mono' }, a.target ?? '') },
          { label: 'Message', cell: (a) => muted(a.details?.message ?? '') },
        ],
        audit,
      ),
    ),
  );
}

export async function renderHealth(view) {
  const [hc, drift, inter] = await Promise.all([health(), api(env('/drift')), api(env('/interactions'))]);
  const ok = (s) => badge(s === 'fulfilled' ? 'up' : 'down', s === 'fulfilled' ? 'good' : 'bad');
  view.replaceChildren(
    h(
      'div',
      {},
      h('h2', {}, 'Health'),
      h(
        'div',
        { class: 'grid' },
        card(
          h('h3', {}, 'Server'),
          h('div', {}, 'Overall ', badge(hc.status, hc.status === 'ok' ? 'good' : 'bad')),
          h('div', {}, 'Postgres ', ok(hc.postgres)),
          h('div', {}, 'Redis ', ok(hc.redis)),
          h('p', { class: 'small' }, h('a', { href: '/metrics', target: '_blank' }, 'Raw metrics (/metrics) →')),
        ),
        card(
          h('h3', {}, 'SDK drift auditor'),
          h('div', { class: 'stat' }, drift.mismatched === 0 ? 'No drift' : `${num(drift.mismatched)} mismatches`),
          muted(
            `${num(drift.checked)} sampled SDK evaluations re-checked · mismatch rate ${pct(drift.mismatchRate, 2)}`,
          ),
          h(
            'p',
            { class: 'small muted' },
            'Each sample is re-evaluated on the server at the config version the SDK used.',
          ),
        ),
      ),
      drift.recent?.length
        ? card(
            h('h3', {}, 'Recent drift incidents'),
            table(
              Object.keys(drift.recent[0]).map((k) => ({
                label: k,
                cell: (r) =>
                  h('span', { class: 'mono' }, typeof r[k] === 'object' ? JSON.stringify(r[k]) : String(r[k] ?? '')),
              })),
              drift.recent,
            ),
          )
        : null,
      card(
        h(
          'h3',
          {},
          'Experiment interactions ',
          muted(`${inter.testsRun} tests, Bonferroni α = ${num(inter.adjustedAlpha, 4)}`),
        ),
        h(
          'p',
          { class: 'small muted' },
          'For each pair of overlapping experiments: does A’s effect change depending on which arm of B a user is in?',
        ),
        table(
          [
            { label: 'Measured', cell: (r) => h('span', { class: 'mono' }, `${r.measured} (${r.metric})`) },
            { label: 'Moderator', cell: (r) => h('span', { class: 'mono' }, r.moderator) },
            { label: 'Overlap', cell: (r) => num(r.overlap) },
            { label: 'Effect when B = control', cell: (r) => pct(r.effectWhenBControl, 2) },
            { label: 'Effect when B = treatment', cell: (r) => pct(r.effectWhenBTreatment, 2) },
            { label: 'p-value', cell: (r) => pValue(r.pValue) },
            {
              label: 'Result',
              cell: (r) =>
                r.status !== 'ready'
                  ? badge('not enough data', 'warn')
                  : r.flagged
                    ? badge('interaction', 'bad')
                    : badge('none detected', 'good'),
            },
          ],
          inter.results,
          { empty: 'No overlapping running experiments.' },
        ),
        inter.results.some((r) => r.flagged)
          ? alertBox('At least one pair interacts: their results should not be read independently.', 'bad')
          : null,
      ),
    ),
  );
}
