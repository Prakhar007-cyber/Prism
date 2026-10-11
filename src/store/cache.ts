/**
 * store/cache.ts - how the server finds the config version it is serving, fast.
 *
 * Three tiers, chosen by CACHE_MODE:
 *   memory: in-process Map of compiled configs   (~microseconds)
 *   redis:  JSON {version, doc} under prism:config:<env>  (~sub-millisecond)
 *   none:   read the latest published row from Postgres every time  (baseline for benchmarks)
 *
 * Invalidation: after a publish commits, announce() overwrites the Redis key and PUBLISHes
 * "<envId>:<version>" on a pub/sub channel. Every server process subscribes; on a message it
 * drops its in-memory entry and tells local SSE connections (configEvents) to push the new config.
 *
 * Race we guard against: a request reads version 7 from Redis, then the "version 8" message
 * arrives and clears memory, then the slow request stores version 7 into memory, and the process
 * would serve stale config forever. We remember the highest version announced per environment
 * and refuse to cache anything older than it.
 */
import { EventEmitter } from 'node:events';
import type { Redis } from 'ioredis';
import { pool } from '../db';
import { keys, newRedis, redis } from '../redis';
import { config } from '../config';
import { compile, type Compiled } from '../core/evaluate';
import type { ConfigDoc } from '../core/types';
import { notFound } from '../http';

export type CacheMode = 'memory' | 'redis' | 'none';

const memory = new Map<number, Compiled>();
const latestSeen = new Map<number, number>();
const historical = new Map<string, Compiled>(); // `${env}:${version}` -> compiled (small LRU)

/** Emits ('changed', envId, version) whenever any process publishes a new version. */
export const configEvents = new EventEmitter();
configEvents.setMaxListeners(0);

let subscriber: Redis | null = null;

function noteVersion(envId: number, version: number): void {
  if (version > (latestSeen.get(envId) ?? 0)) latestSeen.set(envId, version);
}

export async function startConfigSubscriber(): Promise<void> {
  if (subscriber) return;
  subscriber = newRedis();
  await subscriber.subscribe(keys.configChannel);
  subscriber.on('message', (_channel: string, message: string) => {
    const [env, ver] = message.split(':').map(Number);
    noteVersion(env, ver);
    const cached = memory.get(env);
    if (!cached || cached.version < ver) memory.delete(env);
    configEvents.emit('changed', env, ver);
  });
}

export async function stopConfigSubscriber(): Promise<void> {
  await subscriber?.quit();
  subscriber = null;
}

/** Called after a publish transaction commits. */
export async function announce(envId: number, version: number, doc: ConfigDoc): Promise<void> {
  noteVersion(envId, version);
  memory.delete(envId);
  await redis.set(keys.config(envId), JSON.stringify({ version, doc }));
  await redis.publish(keys.configChannel, `${envId}:${version}`);
}

async function loadLatestFromDb(envId: number): Promise<{ version: number; doc: ConfigDoc }> {
  const r = await pool.query(
    `SELECT version, doc FROM config_versions WHERE env_id = $1 AND status = 'published'
     ORDER BY version DESC LIMIT 1`,
    [envId],
  );
  if (!r.rows[0]) throw notFound('published config for environment');
  return r.rows[0];
}

export async function getServing(envId: number, mode: CacheMode = config.CACHE_MODE): Promise<Compiled> {
  if (mode === 'memory') {
    const hit = memory.get(envId);
    if (hit) return hit;
  }
  let loaded: { version: number; doc: ConfigDoc };
  if (mode === 'none') {
    loaded = await loadLatestFromDb(envId);
  } else {
    const raw = await redis.get(keys.config(envId));
    if (raw) loaded = JSON.parse(raw);
    else {
      loaded = await loadLatestFromDb(envId);
      await redis.set(keys.config(envId), JSON.stringify(loaded));
    }
  }
  const compiled = compile(loaded.doc, loaded.version);
  if (mode === 'memory' && loaded.version >= (latestSeen.get(envId) ?? 0)) memory.set(envId, compiled);
  return compiled;
}

/** Compiled config for an exact historical version (time-travel, drift audits). */
export async function getCompiledVersion(envId: number, version: number): Promise<Compiled> {
  const k = `${envId}:${version}`;
  const hit = historical.get(k);
  if (hit) return hit;
  const r = await pool.query(
    `SELECT doc FROM config_versions WHERE env_id = $1 AND version = $2 AND status = 'published'`,
    [envId, version],
  );
  if (!r.rows[0]) throw notFound(`config version ${version}`);
  const compiled = compile(r.rows[0].doc, version);
  if (historical.size >= 64) historical.delete(historical.keys().next().value as string);
  historical.set(k, compiled);
  return compiled;
}

/** Test helper: forget everything cached in this process. */
export function clearLocalCaches(): void {
  memory.clear();
  latestSeen.clear();
  historical.clear();
}
