/**
 * dashboard/js/ui.js - tiny DOM helpers and formatters shared by every view.
 *
 * `h()` builds elements with textContent, never innerHTML, so flag keys, user ids and rule
 * descriptions coming from the database can never inject markup into the page.
 */

/** h('div', {class: 'card'}, child, 'text', [more]) - create an element. Falsy children are skipped. */
export function h(tag, attrs = {}, ...children) {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs ?? {})) {
    if (v === undefined || v === null || v === false) continue;
    if (k.startsWith('on') && typeof v === 'function') el.addEventListener(k.slice(2), v);
    else if (k === 'style' && typeof v === 'object') Object.assign(el.style, v);
    else el.setAttribute(k, v === true ? '' : String(v));
  }
  append(el, children);
  return el;
}

function append(el, children) {
  for (const c of children) {
    if (c === null || c === undefined || c === false) continue;
    if (Array.isArray(c)) append(el, c);
    else el.append(c instanceof Node ? c : document.createTextNode(String(c)));
  }
}

export const card = (...children) => h('div', { class: 'card' }, ...children);
export const badge = (text, kind = '') => h('span', { class: `badge ${kind}` }, text);
export const alertBox = (text, kind = 'info') => h('div', { class: `alert ${kind}` }, text);
export const muted = (text) => h('span', { class: 'muted' }, text);

/** Simple table: columns = [{label, cell(row) -> node|string}], optional onRow(row, tr). */
export function table(columns, rows, { onRow, empty = 'Nothing here yet.' } = {}) {
  if (!rows.length) return h('p', { class: 'muted' }, empty);
  const head = h(
    'tr',
    {},
    columns.map((c) => h('th', {}, c.label)),
  );
  const body = rows.map((row) => {
    const tr = h(
      'tr',
      {},
      columns.map((c) => h('td', {}, c.cell(row))),
    );
    if (onRow) {
      tr.classList.add('clickable');
      tr.addEventListener('click', () => onRow(row, tr));
    }
    return tr;
  });
  return h('table', {}, h('thead', {}, head), h('tbody', {}, body));
}

const PALETTE = ['--v1', '--v2', '--v3', '--v4', '--v5'];
/** Stable color per variation key within one flag (index in its variations list). */
export function colorFor(index) {
  return `var(${PALETTE[index % PALETTE.length]})`;
}

/** Stacked bar of weights in basis points: parts = [{label, weight, color}]. */
export function weightBar(parts) {
  const bar = h(
    'div',
    { class: 'bar' },
    parts.map((p) =>
      h('div', {
        title: `${p.label}: ${pct(p.weight / 10000)}`,
        style: { width: `${p.weight / 100}%`, background: p.color },
      }),
    ),
  );
  const legend = h(
    'div',
    { class: 'legend' },
    parts.map((p) =>
      h('span', {}, h('span', { class: 'dot', style: { background: p.color } }), `${p.label} ${pct(p.weight / 10000)}`),
    ),
  );
  return h('div', {}, bar, legend);
}

export function progress(fraction) {
  const w = Math.max(0, Math.min(1, fraction)) * 100;
  return h('div', { class: 'progress' }, h('div', { style: { width: `${w}%` } }));
}

export function pct(x, digits = 1) {
  if (x === null || x === undefined || Number.isNaN(x)) return '-';
  return `${(x * 100).toFixed(digits).replace(/\.0+$/, '')}%`;
}

export function num(x, digits = 2) {
  if (x === null || x === undefined || Number.isNaN(x)) return '-';
  if (Number.isInteger(x)) return x.toLocaleString();
  return x.toFixed(digits);
}

export function pValue(p) {
  if (p === null || p === undefined) return '-';
  return p < 0.0001 ? p.toExponential(1) : p.toFixed(4);
}

export function when(iso) {
  if (!iso) return '-';
  const d = new Date(iso);
  const s = Math.round((Date.now() - d.getTime()) / 1000);
  const ago =
    s < 60
      ? `${s}s ago`
      : s < 3600
        ? `${Math.round(s / 60)}m ago`
        : s < 86400
          ? `${Math.round(s / 3600)}h ago`
          : `${Math.round(s / 86400)}d ago`;
  return h('span', { title: d.toLocaleString() }, ago);
}

/** Renders a placeholder, runs the async builder, then swaps in its result or an error box. */
export async function load(container, build) {
  container.replaceChildren(h('p', { class: 'muted' }, 'Loading…'));
  try {
    const node = await build();
    container.replaceChildren(...(Array.isArray(node) ? node : [node]));
  } catch (err) {
    container.replaceChildren(alertBox(`Could not load: ${err.message}`, 'bad'));
  }
}

/** One-line human description of a condition tree. */
export function describeCondition(c) {
  if (!c) return 'everyone';
  if ('all' in c) return c.all.map(describeCondition).join(' AND ') || 'everyone';
  if ('any' in c) return `(${c.any.map(describeCondition).join(' OR ')})`;
  const not = c.negate ? 'NOT ' : '';
  if ('segment' in c) return `${not}in segment "${c.segment}"`;
  return `${not}${c.attribute} ${c.op} ${c.values.map((v) => JSON.stringify(v)).join(', ')}`;
}
