// Shared test helpers: unique project/environment fixtures and compact flag builders.
import { randomUUID } from 'node:crypto';
import { tx } from '../src/db';
import { initEnvironment } from '../src/store/versions';
import type { FlagConfig } from '../src/core/types';

export async function makeEnv(
  opts: { requiresApproval?: boolean } = {},
): Promise<{ projectId: number; envId: number }> {
  return tx(async (c) => {
    const key = `p-${randomUUID().slice(0, 8)}`;
    const p = await c.query('INSERT INTO projects (key, name) VALUES ($1, $1) RETURNING id', [key]);
    const e = await c.query(
      'INSERT INTO environments (project_id, key, requires_approval) VALUES ($1, $2, $3) RETURNING id',
      [p.rows[0].id, 'prod', opts.requiresApproval ?? false],
    );
    await initEnvironment(c, e.rows[0].id, 'test');
    return { projectId: p.rows[0].id, envId: e.rows[0].id };
  });
}

/** A boolean flag with an on/off percentage rollout. */
export function boolFlag(key: string, onPercent: number, extra: Partial<FlagConfig> = {}): FlagConfig {
  const on = Math.round(onPercent * 100);
  return {
    key,
    type: 'boolean',
    variations: [
      { key: 'on', value: true },
      { key: 'off', value: false },
    ],
    enabled: true,
    killSwitch: false,
    offVariation: 'off',
    salt: key,
    overrides: {},
    prerequisites: [],
    rules: [],
    fallthrough: {
      rollout: [
        { variation: 'on', weight: on },
        { variation: 'off', weight: 10000 - on },
      ],
    },
    ...extra,
  };
}

/** Polls `check` every 50 ms until it returns true, or throws after `timeoutMs`. */
export async function waitFor(check: () => Promise<boolean>, timeoutMs = 10_000): Promise<void> {
  const until = Date.now() + timeoutMs;
  while (Date.now() < until) {
    if (await check()) return;
    await new Promise((r) => setTimeout(r, 50));
  }
  throw new Error('timed out waiting for condition');
}
