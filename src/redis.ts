/**
 * redis.ts - Redis connections and key names.
 *
 * A Redis connection that SUBSCRIBEs cannot run other commands, and a blocking XREADGROUP holds
 * its connection, so we create separate clients for those jobs. Key names live here so the
 * whole Redis "schema" is visible in one place.
 */
import { Redis } from 'ioredis';
import { config } from './config';

export const redis = new Redis(config.REDIS_URL, { maxRetriesPerRequest: 3 });

export function newRedis(): Redis {
  return new Redis(config.REDIS_URL, { maxRetriesPerRequest: null });
}

export const keys = {
  /** Cached compiled config doc for an environment: JSON {version, doc}. */
  config: (envId: number) => `prism:config:${envId}`,
  /** Pub/sub channel announcing "environment X now serves version N". */
  configChannel: 'prism:config-changed',
  /** Ingestion stream and its dead-letter stream. */
  events: 'prism:events',
  deadLetter: 'prism:events:dead',
  consumerGroup: 'prism-ingest',
};
