/**
 * auth.ts - API keys and request authentication.
 *
 * Key kinds (each belongs to one environment):
 *   server - backend SDKs: full config snapshot, SSE stream, evaluate, events
 *   client - browsers/mobile: only /v1/evaluate and /v1/events (never sees targeting rules)
 *   admin  - management API for the key's whole project
 * The root key (PRISM_ROOT_KEY) can do everything, including creating projects.
 *
 * Keys look like `prism_server_<32 random hex>`. Only SHA-256(key) is stored, so a database leak
 * does not leak usable keys. Lookups are cached in memory for 30 s to keep the hot path off Postgres.
 */
import { createHash, randomBytes } from 'node:crypto';
import type { NextFunction, Request, Response } from 'express';
import { config } from './config';
import { pool, type Db } from './db';
import { HttpError } from './http';

export type KeyKind = 'server' | 'client' | 'admin';

export interface Auth {
  root: boolean;
  kind: KeyKind | 'root';
  envId: number | null;
  projectId: number | null;
  /** Who is acting: X-Prism-Actor header if present, otherwise the key's name. Used in audit/approvals. */
  actor: string;
}

const hashKey = (k: string) => createHash('sha256').update(k).digest('hex');

export async function createApiKey(db: Db, envId: number, kind: KeyKind, name: string): Promise<string> {
  const key = `prism_${kind}_${randomBytes(16).toString('hex')}`;
  await db.query('INSERT INTO api_keys (env_id, kind, name, key_hash) VALUES ($1, $2, $3, $4)', [
    envId,
    kind,
    name,
    hashKey(key),
  ]);
  return key;
}

const cache = new Map<string, { at: number; auth: Omit<Auth, 'actor'> & { name: string } }>();

async function lookup(key: string) {
  const h = hashKey(key);
  const hit = cache.get(h);
  if (hit && Date.now() - hit.at < 30_000) return hit.auth;
  const r = await pool.query(
    `SELECT k.kind, k.name, k.env_id, e.project_id FROM api_keys k JOIN environments e ON e.id = k.env_id
     WHERE k.key_hash = $1`,
    [h],
  );
  if (!r.rows[0]) return null;
  const row = r.rows[0];
  const auth = { root: false, kind: row.kind, envId: row.env_id, projectId: row.project_id, name: row.name };
  cache.set(h, { at: Date.now(), auth });
  return auth;
}

/** Middleware: requires one of the given key kinds (root is always accepted). */
export function requireKey(...kinds: KeyKind[]) {
  return async (req: Request, res: Response, next: NextFunction) => {
    const header = req.header('authorization') ?? '';
    const key = header.startsWith('Bearer ') ? header.slice(7).trim() : '';
    if (!key) throw new HttpError(401, 'unauthorized', 'missing Authorization: Bearer <key>');
    const actorHeader = req.header('x-prism-actor');
    if (key === config.PRISM_ROOT_KEY) {
      res.locals.auth = {
        root: true,
        kind: 'root',
        envId: null,
        projectId: null,
        actor: actorHeader ?? 'root',
      } satisfies Auth;
      return next();
    }
    const found = await lookup(key);
    if (!found) throw new HttpError(401, 'unauthorized', 'unknown API key');
    if (!kinds.includes(found.kind))
      throw new HttpError(403, 'forbidden', `a ${found.kind} key cannot call this endpoint`);
    res.locals.auth = { ...found, actor: actorHeader ?? found.name } satisfies Auth;
    next();
  };
}

export function authOf(res: Response): Auth {
  return res.locals.auth as Auth;
}

/** For admin routes addressed by :envId: the key must belong to the same project (or be root). */
export async function envForAdmin(res: Response, envIdParam: string): Promise<{ envId: number; projectId: number }> {
  const envId = Number(envIdParam);
  const r = await pool.query('SELECT project_id FROM environments WHERE id = $1', [envId]);
  if (!r.rows[0] || !Number.isInteger(envId)) throw new HttpError(404, 'not_found', 'environment not found');
  const auth = authOf(res);
  if (!auth.root && auth.projectId !== r.rows[0].project_id)
    throw new HttpError(403, 'forbidden', 'key belongs to another project');
  return { envId, projectId: r.rows[0].project_id };
}

/** For SDK routes: the environment is implied by the key. Root must pass ?env=<id>. */
export function envForSdk(req: Request, res: Response): number {
  const auth = authOf(res);
  if (auth.envId !== null) return auth.envId;
  const env = Number(req.query.env);
  if (!Number.isInteger(env)) throw new HttpError(400, 'missing_env', 'root key requires ?env=<id>');
  return env;
}
