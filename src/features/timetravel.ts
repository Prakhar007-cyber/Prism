/**
 * features/timetravel.ts - Feature A: "which variant did user U get for flag F at time T, and why?"
 *
 * This works because of two properties established elsewhere:
 *   1. config versions are immutable and timestamped (store/versions.ts + a DB trigger), so
 *      "the config at time T" is a simple lookup: the latest version published at or before T;
 *   2. evaluation is a pure function of (config version, context) (core/evaluate.ts), so
 *      re-running it today gives exactly the answer the SDK computed back then.
 *
 * Honest limit: Prism stores config history, not the history of each user's attributes. If the
 * caller does not pass --attrs, we use the user's LATEST known attributes (from exposure events)
 * and say so in the answer (`attributesSource`). A rule on an attribute that changed since time T
 * could then be explained wrongly.
 */
import { pool } from '../db';
import { compile, evaluate } from '../core/evaluate';
import type { EvalContext, EvalResult } from '../core/types';
import { getAtTime, listVersions } from '../store/versions';

type AttrSource = 'provided' | 'latest-known' | 'none';

async function resolveContext(
  envId: number,
  userKey: string,
  attrs?: Record<string, unknown>,
): Promise<{ ctx: EvalContext; source: AttrSource }> {
  if (attrs) return { ctx: { key: userKey, attributes: attrs }, source: 'provided' };
  const r = await pool.query('SELECT attributes FROM contexts WHERE env_id = $1 AND user_key = $2', [envId, userKey]);
  if (r.rows[0]) return { ctx: { key: userKey, attributes: r.rows[0].attributes }, source: 'latest-known' };
  return { ctx: { key: userKey, attributes: {} }, source: 'none' };
}

export interface WhyAnswer {
  flagKey: string;
  userKey: string;
  at: string;
  version: number;
  publishedAt: string;
  publishedBy: string;
  versionMessage: string | null;
  attributesSource: AttrSource;
  context: EvalContext;
  variation: string | null;
  value: unknown;
  reason: EvalResult['reason'];
  bucket: number | null;
  experiment: EvalResult['experiment'] | null;
  trail: string[];
}

export async function why(
  envId: number,
  flagKey: string,
  userKey: string,
  at: Date,
  attrs?: Record<string, unknown>,
): Promise<WhyAnswer> {
  const v = await getAtTime(pool, envId, at);
  const { ctx, source } = await resolveContext(envId, userKey, attrs);
  const r = evaluate(compile(v.doc, v.version), flagKey, ctx, { explain: true });
  return {
    flagKey,
    userKey,
    at: at.toISOString(),
    version: v.version,
    publishedAt: new Date(v.publishedAt).toISOString(),
    publishedBy: v.createdBy,
    versionMessage: v.message,
    attributesSource: source,
    context: ctx,
    variation: r.variation,
    value: r.value,
    reason: r.reason,
    bucket: r.bucket ?? null,
    experiment: r.experiment ?? null,
    trail: r.trail ?? [],
  };
}

export interface TimelineEntry {
  version: number;
  publishedAt: string;
  publishedBy: string;
  message: string | null;
  from: string | null;
  to: string | null;
  reason: string;
}

/**
 * Every point in history where this user's variation for the flag would have changed.
 * Re-evaluates the user against every published version in order and keeps the transitions.
 */
export async function timeline(envId: number, flagKey: string, userKey: string, attrs?: Record<string, unknown>) {
  const { ctx, source } = await resolveContext(envId, userKey, attrs);
  const versions = await listVersions(pool, envId);
  const changes: TimelineEntry[] = [];
  let prev: string | null | undefined;
  for (const v of versions) {
    const r = evaluate(compile(v.doc, v.version), flagKey, ctx);
    if (prev === undefined ? r.variation !== null : r.variation !== prev) {
      changes.push({
        version: v.version,
        publishedAt: new Date(v.publishedAt).toISOString(),
        publishedBy: v.createdBy,
        message: v.message,
        from: prev ?? null,
        to: r.variation,
        reason: r.reason.kind + (r.reason.ruleId ? ` (rule ${r.reason.ruleId})` : ''),
      });
    }
    prev = r.variation;
  }
  return { flagKey, userKey, attributesSource: source, versionsChecked: versions.length, changes };
}
