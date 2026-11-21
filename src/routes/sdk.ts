/**
 * routes/sdk.ts - the endpoints SDKs talk to.
 *
 *   GET  /v1/config    full config snapshot {version, doc}; ETag = version, so polling clients get
 *                      a cheap 304 Not Modified when nothing changed. Server keys only, because
 *                      the snapshot contains targeting rules and user lists.
 *   GET  /v1/stream    Server-Sent Events: the current snapshot on connect, then a new snapshot
 *                      every time a version is published (driven by Redis pub/sub, see cache.ts).
 *   POST /v1/evaluate  server-side evaluation for clients that cannot evaluate locally (browsers).
 *                      Client keys are allowed: they get results, never rules.
 */
import { Router } from 'express';
import { z } from 'zod';
import { envForSdk, requireKey } from '../auth';
import { parse } from '../http';
import { configEvents, getServing, type CacheMode } from '../store/cache';
import { evaluate } from '../core/evaluate';
import { contextSchema, type EvalResult } from '../core/types';
import { inc, observe } from '../metrics';

export const sdkRouter = Router();

sdkRouter.get('/v1/config', requireKey('server'), async (req, res) => {
  const envId = envForSdk(req, res);
  const c = await getServing(envId);
  const etag = `"${envId}-${c.version}"`;
  res.setHeader('ETag', etag);
  res.setHeader('Cache-Control', 'no-cache');
  if (req.header('if-none-match') === etag) {
    res.status(304).end();
    return;
  }
  res.json({ version: c.version, doc: c.doc });
});

sdkRouter.get('/v1/stream', requireKey('server'), async (req, res) => {
  const envId = envForSdk(req, res);
  res.writeHead(200, {
    'Content-Type': 'text/event-stream',
    'Cache-Control': 'no-cache',
    Connection: 'keep-alive',
    'X-Accel-Buffering': 'no',
  });
  let lastSent = 0;
  const send = async () => {
    const c = await getServing(envId);
    if (c.version <= lastSent) return; // duplicate or out-of-order notification
    lastSent = c.version;
    res.write(`event: config\nid: ${c.version}\ndata: ${JSON.stringify({ version: c.version, doc: c.doc })}\n\n`);
  };
  const onChange = (changedEnv: number) => {
    if (changedEnv === envId) send().catch(() => res.end());
  };
  configEvents.on('changed', onChange);
  inc('sse_connections_opened_total');
  // A comment line every 15 s stops proxies and load balancers from closing an idle connection.
  const heartbeat = setInterval(() => res.write(': ping\n\n'), 15_000);
  req.on('close', () => {
    clearInterval(heartbeat);
    configEvents.off('changed', onChange);
  });
  await send();
});

const evaluateBody = z.object({
  context: contextSchema,
  flags: z.array(z.string()).max(500).optional(),
  explain: z.boolean().default(false),
});

sdkRouter.post('/v1/evaluate', requireKey('server', 'client'), async (req, res) => {
  const started = performance.now();
  const envId = envForSdk(req, res);
  const body = parse(evaluateBody, req.body);
  // Benchmarks may force a cache tier per request with ?cache=memory|redis|none.
  const mode = ['memory', 'redis', 'none'].includes(String(req.query.cache))
    ? (req.query.cache as CacheMode)
    : undefined;
  const c = await getServing(envId, mode);
  const keys = body.flags ?? Object.keys(c.doc.flags);
  const results: Record<string, EvalResult> = {};
  for (const key of keys) results[key] = evaluate(c, key, body.context, { explain: body.explain });
  inc('evaluate_requests_total');
  inc('evaluations_total', keys.length);
  observe('evaluate_handler', performance.now() - started);
  res.json({ version: c.version, results });
});
