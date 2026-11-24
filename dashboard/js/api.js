/**
 * dashboard/js/api.js - the dashboard's only way to talk to Prism: authenticated JSON calls.
 *
 * The key lives in memory plus localStorage (so a refresh does not log you out). Storage can be
 * blocked (private window, strict settings), so every access is wrapped and the page still works.
 */
const KEY_STORE = 'prism.dashboard.key';
const ENV_STORE = 'prism.dashboard.env';

/** Shared, mutable session state: the API key and the selected environment. */
export const state = { key: null, envId: null };

function readStore(name) {
  try {
    return localStorage.getItem(name);
  } catch {
    return null;
  }
}

function writeStore(name, value) {
  try {
    if (value === null) localStorage.removeItem(name);
    else localStorage.setItem(name, value);
  } catch {
    /* storage unavailable: the session just won't survive a refresh */
  }
}

export function restoreSession() {
  state.key = readStore(KEY_STORE);
  const env = Number(readStore(ENV_STORE));
  state.envId = Number.isInteger(env) && env > 0 ? env : null;
}

export function saveSession() {
  writeStore(KEY_STORE, state.key);
  writeStore(ENV_STORE, state.envId === null ? null : String(state.envId));
}

export function clearSession() {
  state.key = null;
  state.envId = null;
  saveSession();
}

/** Calls /api<path>. Throws an Error carrying the server's error message on non-2xx responses. */
export async function api(path, { method = 'GET', body } = {}) {
  const headers = { authorization: `Bearer ${state.key}`, 'x-prism-actor': 'dashboard' };
  if (body !== undefined) headers['content-type'] = 'application/json';
  const res = await fetch(`/api${path}`, {
    method,
    headers,
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await res.text();
  let data = null;
  try {
    data = text ? JSON.parse(text) : null;
  } catch {
    data = { error: { message: text } };
  }
  if (!res.ok) {
    const err = new Error(data?.error?.message ?? `HTTP ${res.status}`);
    err.status = res.status;
    throw err;
  }
  return data;
}

/** Path under the currently selected environment, e.g. env('/flags') -> /envs/3/flags. */
export function env(path) {
  return `/envs/${state.envId}${path}`;
}

/** Server liveness (not under /api, no key needed). */
export async function health() {
  const res = await fetch('/health');
  return res.json();
}
