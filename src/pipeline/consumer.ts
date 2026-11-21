/**
 * pipeline/consumer.ts - Redis Stream -> Postgres, with batching, dedupe, retries and a dead-letter stream.
 *
 * How it works:
 * - A consumer GROUP lets several server processes share the stream; Redis hands each entry
 *   to exactly one consumer and remembers it as "pending" until that consumer XACKs it.
 * - We read up to CONSUMER_BATCH entries at once and write them all in ONE transaction using
 *   multi-row inserts (`INSERT ... SELECT * FROM unnest($1::uuid[], $2::text[], ...)`): one round
 *   trip per column array instead of one per event.
 * - Idempotency and dedupe come from the database: events have a client-generated UUID primary
 *   key and exposures a unique (env, experiment, unit) key, both inserted ON CONFLICT DO NOTHING.
 *   Redelivering an entry after a crash therefore never double-counts.
 * - If the batch transaction fails, we retry entry by entry, so one poison entry cannot block
 *   the good ones. A failed entry stays pending. Every few seconds we XAUTOCLAIM entries pending
 *   longer than CONSUMER_RECLAIM_IDLE_MS (5 s) and retry them. After CONSUMER_MAX_DELIVERIES attempts an entry moves to the
 *   dead-letter stream (prism:events:dead) with its error. `replayDeadLetters()` sends them back.
 * - After XACK we XDEL, so XLEN equals the real backlog, which is what backpressure measures.
 */
import { randomUUID } from 'node:crypto';
import type { PoolClient } from 'pg';
import { tx } from '../db';
import { config, log } from '../config';
import { keys, newRedis, redis } from '../redis';
import { inc, observe } from '../metrics';
import type { IngestEvent } from '../routes/events';
import { auditSamples } from '../features/drift';

type Entry = [id: string, fields: string[]];
type Batch = { streamId: string; envId: number; events: IngestEvent[] };

function decode(entry: Entry): Batch {
  const f: Record<string, string> = {};
  for (let i = 0; i < entry[1].length; i += 2) f[entry[1][i]] = entry[1][i + 1];
  return { streamId: entry[0], envId: Number(f.env), events: JSON.parse(f.events) };
}

const str = (v: unknown) => (typeof v === 'string' && v.length > 0 ? v : null);

/** Writes a set of batches to Postgres inside one transaction. Exported for tests and benchmarks. */
export async function writeBatches(c: PoolClient, batches: Batch[]): Promise<number> {
  const ev = {
    id: [] as string[],
    env: [] as number[],
    type: [] as string[],
    key: [] as string[],
    user: [] as string[],
    org: [] as (string | null)[],
    device: [] as (string | null)[],
    value: [] as (number | null)[],
    ts: [] as string[],
  };
  const ex = {
    env: [] as number[],
    exp: [] as string[],
    unit: [] as string[],
    variation: [] as string[],
    flag: [] as string[],
    version: [] as (number | null)[],
    ts: [] as string[],
  };
  const contexts = new Map<string, { env: number; user: string; attrs: unknown; ts: string }>();
  const samples: Array<{ envId: number; event: Extract<IngestEvent, { type: 'eval_sample' }> }> = [];

  for (const b of batches) {
    for (const e of b.events) {
      // Only evaluation-time events carry the full context; conversions often send just the key
      // and must not wipe the attributes the change simulator samples.
      if (e.type === 'exposure' || e.type === 'eval_sample') {
        const ck = `${b.envId}\u0000${e.context.key}`;
        const prev = contexts.get(ck);
        if (!prev || prev.ts < e.ts)
          contexts.set(ck, {
            env: b.envId,
            user: e.context.key,
            attrs: e.context.attributes ?? {},
            ts: e.ts,
          });
      }
      if (e.type === 'conversion' || e.type === 'custom') {
        ev.id.push(e.id);
        ev.env.push(b.envId);
        ev.type.push(e.type);
        ev.key.push(e.key);
        ev.user.push(e.context.key);
        ev.org.push(str(e.context.attributes?.org));
        ev.device.push(str(e.context.attributes?.device));
        ev.value.push(e.value ?? null);
        ev.ts.push(e.ts);
      } else if (e.type === 'exposure' && e.experimentKey) {
        ex.env.push(b.envId);
        ex.exp.push(e.experimentKey);
        ex.unit.push(e.unitKey ?? e.context.key);
        ex.variation.push(e.variation);
        ex.flag.push(e.flagKey);
        ex.version.push(e.configVersion ?? null);
        ex.ts.push(e.ts);
      } else if (e.type === 'eval_sample') {
        samples.push({ envId: b.envId, event: e });
      }
    }
  }

  if (ev.id.length) {
    await c.query(
      `INSERT INTO events (id, env_id, type, event_key, user_key, org_key, device_key, value, ts)
       SELECT * FROM unnest($1::uuid[], $2::int[], $3::text[], $4::text[], $5::text[], $6::text[], $7::text[],
                            $8::float8[], $9::timestamptz[])
       ON CONFLICT (id) DO NOTHING`,
      [ev.id, ev.env, ev.type, ev.key, ev.user, ev.org, ev.device, ev.value, ev.ts],
    );
  }
  if (ex.env.length) {
    await c.query(
      `INSERT INTO exposures (env_id, experiment_key, unit_key, variation, flag_key, config_version, first_ts)
       SELECT * FROM unnest($1::int[], $2::text[], $3::text[], $4::text[], $5::text[], $6::int[], $7::timestamptz[])
       ON CONFLICT (env_id, experiment_key, unit_key) DO NOTHING`,
      [ex.env, ex.exp, ex.unit, ex.variation, ex.flag, ex.version, ex.ts],
    );
  }
  if (contexts.size) {
    // Deduplicated above: ON CONFLICT DO UPDATE fails if one statement touches a row twice.
    const cs = [...contexts.values()];
    await c.query(
      `INSERT INTO contexts (env_id, user_key, attributes, last_seen)
       SELECT * FROM unnest($1::int[], $2::text[], $3::jsonb[], $4::timestamptz[])
       ON CONFLICT (env_id, user_key) DO UPDATE SET attributes = EXCLUDED.attributes, last_seen = EXCLUDED.last_seen
       WHERE contexts.last_seen <= EXCLUDED.last_seen`,
      [cs.map((x) => x.env), cs.map((x) => x.user), cs.map((x) => JSON.stringify(x.attrs)), cs.map((x) => x.ts)],
    );
  }
  if (samples.length) await auditSamples(c, samples);
  return batches.reduce((n, b) => n + b.events.length, 0);
}

async function ackAndDelete(ids: string[]): Promise<void> {
  if (!ids.length) return;
  await redis.xack(keys.events, keys.consumerGroup, ...ids);
  await redis.xdel(keys.events, ...ids);
}

/** Processes entries: whole batch first; on failure, one by one. Returns ids that failed. */
async function processEntries(entries: Entry[]): Promise<string[]> {
  const started = performance.now();
  const batches = entries.map(decode);
  try {
    const n = await tx((c) => writeBatches(c, batches));
    await ackAndDelete(batches.map((b) => b.streamId));
    inc('events_written_total', n);
    observe('consumer_batch', performance.now() - started);
    return [];
  } catch {
    const failed: string[] = [];
    for (const b of batches) {
      try {
        inc('events_written_total', await tx((c) => writeBatches(c, [b])));
        await ackAndDelete([b.streamId]);
      } catch (err) {
        lastErrors.set(b.streamId, (err as Error).message);
        failed.push(b.streamId);
      }
    }
    return failed;
  }
}

const lastErrors = new Map<string, string>();

/** Retries long-pending entries; moves ones that keep failing to the dead-letter stream. */
async function reclaim(consumer: string): Promise<void> {
  const [, claimed] = (await redis.xautoclaim(
    keys.events,
    keys.consumerGroup,
    consumer,
    config.CONSUMER_RECLAIM_IDLE_MS,
    '0-0',
    'COUNT',
    config.CONSUMER_BATCH,
  )) as [string, Entry[]];
  const live = claimed.filter((e) => e && e[1]);
  const retry: Entry[] = [];
  for (const entry of live) {
    // XPENDING for one id returns [[id, consumer, idleMs, deliveryCount]].
    const info = (await redis.xpending(keys.events, keys.consumerGroup, entry[0], entry[0], 1)) as [
      string,
      string,
      number,
      number,
    ][];
    if ((info[0]?.[3] ?? 0) > config.CONSUMER_MAX_DELIVERIES) {
      await redis.xadd(
        keys.deadLetter,
        '*',
        ...entry[1],
        'error',
        lastErrors.get(entry[0]) ?? 'unknown',
        'originalId',
        entry[0],
      );
      await ackAndDelete([entry[0]]);
      lastErrors.delete(entry[0]);
      inc('events_dead_lettered_total');
      log(`moved stream entry ${entry[0]} to dead-letter stream`);
    } else retry.push(entry);
  }
  if (retry.length) await processEntries(retry);
}

/** Moves dead-letter entries back to the main stream (after fixing the cause). */
export async function replayDeadLetters(limit = 1000): Promise<number> {
  const entries = (await redis.xrange(keys.deadLetter, '-', '+', 'COUNT', limit)) as Entry[];
  for (const [id, fields] of entries) {
    const keep: string[] = [];
    for (let i = 0; i < fields.length; i += 2)
      if (!['error', 'originalId'].includes(fields[i])) keep.push(fields[i], fields[i + 1]);
    await redis.xadd(keys.events, '*', ...keep);
    await redis.xdel(keys.deadLetter, id);
  }
  return entries.length;
}

export async function ensureGroup(): Promise<void> {
  try {
    await redis.xgroup('CREATE', keys.events, keys.consumerGroup, '0', 'MKSTREAM');
  } catch (err) {
    if (!String(err).includes('BUSYGROUP')) throw err;
  }
}

/** Starts the consumer loop; returns a stop function that waits for the current batch. */
export async function startConsumer(): Promise<() => Promise<void>> {
  await ensureGroup();
  const reader = newRedis(); // XREADGROUP BLOCK holds its connection
  const name = `consumer-${process.pid}-${randomUUID().slice(0, 6)}`;
  let running = true;
  let lastReclaim = 0;
  const loop = (async () => {
    while (running) {
      try {
        const res = (await reader.xreadgroup(
          'GROUP',
          keys.consumerGroup,
          name,
          'COUNT',
          config.CONSUMER_BATCH,
          'BLOCK',
          500,
          'STREAMS',
          keys.events,
          '>',
        )) as [string, Entry[]][] | null;
        if (res?.[0]?.[1]?.length) await processEntries(res[0][1]);
        if (Date.now() - lastReclaim > config.CONSUMER_RECLAIM_IDLE_MS / 2) {
          lastReclaim = Date.now();
          await reclaim(name);
        }
      } catch (err) {
        if (running) log('consumer error', (err as Error).message);
      }
    }
  })();
  return async () => {
    running = false;
    await loop;
    reader.disconnect();
  };
}
