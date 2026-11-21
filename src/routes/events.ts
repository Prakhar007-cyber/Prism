/**
 * routes/events.ts - POST /v1/events: the front door of the ingestion pipeline.
 *
 * Steps per request:
 *   1. authenticate (server or client key -> environment)
 *   2. reject oversized batches (413) and invalid events (400) with Zod
 *   3. backpressure: if the Redis Stream backlog is too long, return 429 + Retry-After so SDKs
 *      slow down instead of piling events into Redis until it runs out of memory
 *   4. XADD the whole batch as ONE stream entry and return 202 Accepted immediately
 * Writing to Postgres happens asynchronously in pipeline/consumer.ts, so a slow database never
 * slows down the apps sending events.
 */
import { Router } from 'express';
import { z } from 'zod';
import { envForSdk, requireKey } from '../auth';
import { HttpError, parse } from '../http';
import { config } from '../config';
import { keys, redis } from '../redis';
import { contextSchema } from '../core/types';
import { inc } from '../metrics';

const common = { id: z.string().uuid(), ts: z.string().datetime({ offset: true }), context: contextSchema };

export const eventSchema = z.discriminatedUnion('type', [
  z.object({
    ...common,
    type: z.literal('exposure'),
    flagKey: z.string().min(1),
    variation: z.string().min(1),
    configVersion: z.number().int().nullable().optional(),
    experimentKey: z.string().nullable().optional(),
    unitKey: z.string().nullable().optional(),
  }),
  z.object({
    ...common,
    type: z.literal('conversion'),
    key: z.string().min(1).max(128),
    value: z.number().finite().nullable().optional(),
  }),
  z.object({
    ...common,
    type: z.literal('custom'),
    key: z.string().min(1).max(128),
    value: z.number().finite().nullable().optional(),
  }),
  z.object({
    ...common,
    type: z.literal('eval_sample'),
    flagKey: z.string().min(1),
    configVersion: z.number().int(),
    variation: z.string().nullable(),
    bucket: z.number().int().nullable().optional(),
    sdk: z.string().max(64),
  }),
]);
export type IngestEvent = z.infer<typeof eventSchema>;

export const eventsRouter = Router();

eventsRouter.post('/v1/events', requireKey('server', 'client'), async (req, res) => {
  const envId = envForSdk(req, res);
  const raw = req.body?.events;
  if (!Array.isArray(raw)) throw new HttpError(400, 'validation_error', 'body must be {"events": [...]}');
  if (raw.length > config.MAX_EVENTS_PER_BATCH) {
    throw new HttpError(413, 'batch_too_large', `at most ${config.MAX_EVENTS_PER_BATCH} events per request`);
  }
  const events = parse(z.array(eventSchema), raw);
  if (events.length === 0) {
    res.status(202).json({ accepted: 0 });
    return;
  }

  const backlog = await redis.xlen(keys.events);
  if (backlog >= config.MAX_STREAM_LENGTH) {
    inc('events_rejected_backpressure_total', events.length);
    throw new HttpError(
      429,
      'backpressure',
      'ingestion backlog is full, retry later',
      { backlog },
      { 'Retry-After': '2' },
    );
  }

  await redis.xadd(keys.events, '*', 'env', String(envId), 'events', JSON.stringify(events), 'at', String(Date.now()));
  inc('events_accepted_total', events.length);
  res.status(202).json({ accepted: events.length });
});
