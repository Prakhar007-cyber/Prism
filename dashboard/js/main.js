/**
 * dashboard/js/main.js - boots the dashboard: connect with a key, pick an environment, and route
 * between views using the URL hash (#flags, #experiments, #why?flag=x&user=y, ...).
 *
 * Hash routing keeps it a static site: no server-side routes beyond serving these files, and
 * every view is linkable and survives a refresh.
 */
import { api, state, restoreSession, saveSession, clearSession } from './api.js';
import { h, card, alertBox, load } from './ui.js';
import { renderFlags } from './flags.js';
import { renderExperiments } from './experiments.js';
import { renderWhy, renderSimulate } from './insights.js';
import { renderHistory, renderHealth } from './health.js';

const VIEWS = {
  flags: renderFlags,
  experiments: renderExperiments,
  why: renderWhy,
  simulate: renderSimulate,
  history: renderHistory,
  health: renderHealth,
};

const view = document.getElementById('view');
const tabs = document.getElementById('tabs');
const envBar = document.getElementById('env-bar');
const envSelect = document.getElementById('env-select');

function showConnect(message) {
  tabs.hidden = true;
  envBar.hidden = true;
  const key = h('input', {
    type: 'password',
    placeholder: 'prism_admin_… or the root key',
    autocomplete: 'off',
    required: true,
  });
  const form = h(
    'form',
    {
      onsubmit: async (e) => {
        e.preventDefault();
        state.key = key.value.trim();
        state.envId = null;
        await connect();
      },
    },
    h('label', {}, 'API key', key),
    h('div', { style: { marginTop: '12px' } }, h('button', { type: 'submit' }, 'Connect')),
  );
  view.replaceChildren(
    h(
      'div',
      { class: 'connect' },
      card(
        h('h2', {}, 'Connect to Prism'),
        message ? alertBox(message, 'bad') : null,
        h(
          'p',
          { class: 'muted small' },
          'Paste an admin key (printed by `npm run prism -- seed`, also saved in .prism-cli.json) or the root key ' +
            '(PRISM_ROOT_KEY; in local dev it defaults to prism-root-dev-key). The key stays in this browser.',
        ),
        form,
      ),
    ),
  );
  key.focus();
}

/** Loads projects/environments for the key, fills the picker, then renders the current route. */
async function connect() {
  let projects;
  try {
    projects = await api('/projects');
  } catch (err) {
    clearSession();
    showConnect(
      err.status === 401 || err.status === 403 ? 'That key was rejected.' : `Cannot reach the API: ${err.message}`,
    );
    return;
  }
  const envs = projects.flatMap((p) => p.environments.map((e) => ({ ...e, label: `${p.name} (${p.key}) / ${e.key}` })));
  if (!envs.length) {
    showConnect('This key sees no environments. Run `npm run prism -- seed` to create a demo project.');
    return;
  }
  envSelect.replaceChildren(...envs.map((e) => h('option', { value: e.id }, e.label)));
  if (!envs.some((e) => e.id === state.envId)) state.envId = envs[0].id;
  envSelect.value = String(state.envId);
  saveSession();
  tabs.hidden = false;
  envBar.hidden = false;
  if (!location.hash) location.hash = '#flags';
  else route();
}

function route() {
  if (!state.key || state.envId === null) return;
  const [name, query = ''] = location.hash.slice(1).split('?');
  const render = VIEWS[name] ?? VIEWS.flags;
  for (const a of tabs.querySelectorAll('a')) a.classList.toggle('active', a.getAttribute('href') === `#${name}`);
  load(view, async () => {
    const frame = h('div');
    await render(frame, new URLSearchParams(query));
    return frame;
  });
}

envSelect.addEventListener('change', () => {
  state.envId = Number(envSelect.value);
  saveSession();
  route();
});

document.getElementById('disconnect').addEventListener('click', () => {
  clearSession();
  history.replaceState(null, '', location.pathname);
  showConnect();
});

window.addEventListener('hashchange', route);

restoreSession();
if (state.key) connect();
else showConnect();
