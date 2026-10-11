/**
 * server.ts - process entry point: migrate, start background workers, listen for HTTP.
 *
 * Background workers in this process:
 *   - config pub/sub subscriber (cache invalidation + SSE fan-out)
 *   - event stream consumer (Redis Stream -> Postgres)
 *   - rollup job (experiment aggregates)
 *   - scheduler (scheduled rollouts)
 * For a bigger deployment the workers would run in separate processes; the code does not care,
 * because they coordinate only through Redis and Postgres.
 */
import type { Server } from 'node:http';
import { pathToFileURL } from 'node:url';
import { createApp } from './app';
import { config, log } from './config';
import { migrate, pool } from './db';
import { redis } from './redis';
import { startConfigSubscriber, stopConfigSubscriber } from './store/cache';
import { startConsumer } from './pipeline/consumer';
import { startRollups } from './pipeline/rollup';
import { startScheduler } from './governance/scheduler';

export interface Running {
  server: Server;
  port: number;
  close: () => Promise<void>;
}

export async function startServer(opts: { port?: number; workers?: boolean } = {}): Promise<Running> {
  await startConfigSubscriber();
  const stops: Array<() => Promise<void> | void> = [];
  if (opts.workers ?? true) {
    stops.push(await startConsumer());
    stops.push(startRollups());
    stops.push(startScheduler());
  }
  const app = createApp();
  const server = await new Promise<Server>((resolve) => {
    const s = app.listen(opts.port ?? config.PORT, () => resolve(s));
  });
  const address = server.address();
  const port = typeof address === 'object' && address ? address.port : (opts.port ?? config.PORT);
  return {
    server,
    port,
    close: async () => {
      for (const stop of stops) await stop();
      server.closeAllConnections();
      await new Promise<void>((r) => server.close(() => r()));
      await stopConfigSubscriber();
    },
  };
}

// Run directly (`npm run dev` / `npm start`), not when imported by tests or benchmarks.
if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  await migrate();
  const running = await startServer();
  log(`listening on http://localhost:${running.port}`);
  const shutdown = async () => {
    log('shutting down');
    await running.close();
    await pool.end();
    redis.disconnect();
    process.exit(0);
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
}
