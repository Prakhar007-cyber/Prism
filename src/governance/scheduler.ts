/**
 * governance/scheduler.ts - publishes scheduled drafts when their time arrives.
 *
 * A draft submitted with a future scheduledAt (after approval, if the environment requires it)
 * sits in status 'scheduled'. This loop polls every SCHEDULER_INTERVAL_MS and publishes due
 * drafts. Running several server processes is safe: publishDraft locks the draft row and only
 * publishes drafts still in an open state, so a draft is published exactly once.
 */
import { pool } from '../db';
import { config, log, repeatWithoutOverlap } from '../config';
import { HttpError, notFound } from '../http';
import { getCurrent } from '../store/versions';
import { createDraft, publishDraft, submitDraft } from '../store/drafts';

/**
 * Scheduled ramp: one scheduled draft per step, each setting the fallthrough to
 * [target: p%, offVariation: rest]. The target is listed first, so each step is a monotonic ramp
 * (see core/hash.ts). Each draft snapshots the flag as it is now, so an unrelated edit to the
 * same flag made mid-ramp is overwritten by the next step; the simulator shows that before it happens.
 */
export async function scheduleRamp(
  envId: number,
  flagKey: string,
  target: string,
  steps: Array<{ percent: number; at: Date }>,
  actor: string,
): Promise<Array<{ draftId: number; percent: number; at: Date; status: string }>> {
  const flag = (await getCurrent(pool, envId)).doc.flags[flagKey];
  if (!flag) throw notFound(`flag "${flagKey}"`);
  if (!flag.variations.some((v) => v.key === target))
    throw new HttpError(422, 'invalid_ramp', `no variation "${target}"`);
  if (target === flag.offVariation) throw new HttpError(422, 'invalid_ramp', 'target must differ from offVariation');
  const out = [];
  for (const step of [...steps].sort((a, b) => a.at.getTime() - b.at.getTime())) {
    const w = Math.round(step.percent * 100);
    const rollout = [
      { variation: target, weight: w },
      { variation: flag.offVariation, weight: 10000 - w },
    ];
    const draft = await createDraft(
      envId,
      { flags: { [flagKey]: { ...flag, fallthrough: { rollout } } } },
      { actor, message: `ramp ${flagKey} to ${step.percent}%`, scheduledAt: step.at },
    );
    const r = await submitDraft(draft.id, actor);
    out.push({ draftId: draft.id, percent: step.percent, at: step.at, status: r.status });
  }
  return out;
}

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
  return repeatWithoutOverlap('scheduler', config.SCHEDULER_INTERVAL_MS, () => publishDueDrafts());
}
