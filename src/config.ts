/**
 * config.ts - validated runtime configuration.
 *
 * Every setting comes from an environment variable with a sensible local default, and the whole
 * object is checked with Zod at startup. Failing fast on a bad setting is better than a confusing
 * error deep inside a request later.
 */
import { z } from 'zod';

const schema = z.object({
  PORT: z.coerce.number().int().positive().default(4000),
  DATABASE_URL: z.string().url().default('postgres://prism:prism@127.0.0.1:5433/prism'),
  REDIS_URL: z.string().default('redis://127.0.0.1:6380/0'),
  // Bootstrap credential that can create projects. Change it outside local development.
  PRISM_ROOT_KEY: z.string().min(8).default('prism-root-dev-key'),
  // How /v1/evaluate finds the config: memory (in-process, invalidated by pub/sub) -> redis -> postgres.
  CACHE_MODE: z.enum(['memory', 'redis', 'none']).default('memory'),
  // Ingestion limits and backpressure.
  MAX_EVENTS_PER_BATCH: z.coerce.number().int().positive().default(1000),
  MAX_STREAM_LENGTH: z.coerce.number().int().positive().default(200_000),
  CONSUMER_BATCH: z.coerce.number().int().positive().default(100),
  CONSUMER_MAX_DELIVERIES: z.coerce.number().int().positive().default(3),
  CONSUMER_RECLAIM_IDLE_MS: z.coerce.number().int().positive().default(5000),
  ROLLUP_INTERVAL_MS: z.coerce.number().int().positive().default(30_000),
  SCHEDULER_INTERVAL_MS: z.coerce.number().int().positive().default(5_000),
  PRISM_LOG: z.enum(['info', 'silent']).default('info'),
});

export type AppConfig = z.infer<typeof schema>;

export const config: AppConfig = schema.parse(process.env);

export function log(...args: unknown[]): void {
  if (config.PRISM_LOG !== 'silent') console.log('[prism]', ...args);
}

/**
 * Runs `task` every `intervalMs`, but never two runs at once: the next run is scheduled only after
 * the previous one finishes. (setInterval would start a new rollup while a slow one is still
 * running, and on a large experiment those runs pile up and fight over the database.)
 * Returns a stop function.
 */
export function repeatWithoutOverlap(name: string, intervalMs: number, task: () => Promise<unknown>): () => void {
  let stopped = false;
  let timer: NodeJS.Timeout;
  const run = async () => {
    try {
      await task();
    } catch (err) {
      log(`${name} error`, err);
    }
    if (!stopped) timer = setTimeout(run, intervalMs);
  };
  timer = setTimeout(run, intervalMs);
  return () => {
    stopped = true;
    clearTimeout(timer);
  };
}
