/**
 * governance/scheduler.ts - publishes scheduled drafts when their time arrives.
 *
 * A draft submitted with a future scheduledAt (after approval, if the environment requires it)
 * sits in status 'scheduled'. This loop polls every SCHEDULER_INTERVAL_MS and publishes due
 * drafts. Running several server processes is safe: publishDraft locks the draft row and only
 * publishes drafts still in an open state, so a draft is published exactly once.
 */
import { pool } from '../db';
import { config, log } from '../config';
import { publishDraft } from '../store/versions';

export async function publishDueDrafts(now = new Date()): Promise<number[]> {
  const due = await pool.query(
    `SELECT id FROM config_versions WHERE status = 'scheduled' AND scheduled_at <= $1 ORDER BY scheduled_at`,
    [now],
  );
  const versions: number[] = [];
  for (const row of due.rows) {
    try {
      versions.push(await publishDraft(row.id, 'scheduler'));
    } catch (err) {
      // Most likely another process published it first, or the change no longer validates
      // against the current config. Either way, log it and keep the loop alive.
      log(`scheduled draft ${row.id} not published:`, (err as Error).message);
    }
  }
  return versions;
}

export function startScheduler(): () => void {
  const timer = setInterval(() => {
    publishDueDrafts().catch((err) => log('scheduler error', err));
  }, config.SCHEDULER_INTERVAL_MS);
  return () => clearInterval(timer);
}
