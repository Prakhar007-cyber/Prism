/**
 * app.ts - builds the Express application: JSON parsing, routers, health/metrics, the static
 * read-only dashboard (/dashboard), and the error handler.
 *
 * Kept separate from server.ts so tests and benchmarks can mount the app on a random port
 * without starting background workers.
 */
import { fileURLToPath } from 'node:url';
import express from 'express';
import { pool } from './db';
import { redis } from './redis';
import { errorHandler } from './http';
import { renderMetrics, inc } from './metrics';
import { adminRouter } from './routes/admin';
import { flagsRouter } from './routes/flags';
import { sdkRouter } from './routes/sdk';
import { eventsRouter } from './routes/events';
import { experimentsRouter } from './routes/experiments';
import { insightsRouter } from './routes/insights';

export function createApp(): express.Express {
  const app = express();
  app.disable('x-powered-by');
  app.use((_req, _res, next) => {
    inc('http_requests_total');
    next();
  });
  // 1 MB is enough for a full events batch (1000 small events); bigger bodies get 413.
  app.use(express.json({ limit: '1mb' }));

  app.get('/health', async (_req, res) => {
    const [db, cache] = await Promise.allSettled([pool.query('SELECT 1'), redis.ping()]);
    const ok = db.status === 'fulfilled' && cache.status === 'fulfilled';
    res.status(ok ? 200 : 503).json({ status: ok ? 'ok' : 'degraded', postgres: db.status, redis: cache.status });
  });
  app.get('/metrics', async (_req, res) => {
    res.type('text/plain').send(await renderMetrics());
  });

  // Read-only dashboard: static files that call the API below with the user's own key.
  app.use('/dashboard', express.static(fileURLToPath(new URL('../dashboard', import.meta.url))));
  app.get('/', (_req, res) => res.redirect('/dashboard/'));

  app.use(sdkRouter);
  app.use(eventsRouter);
  app.use('/api', adminRouter, flagsRouter, experimentsRouter, insightsRouter);
  app.use((_req, res) => {
    res.status(404).json({ error: { code: 'not_found', message: 'no such route' } });
  });
  app.use(errorHandler);
  return app;
}
