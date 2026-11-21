/**
 * routes/insights.ts - HTTP access to the four original features.
 *
 *   GET  /api/envs/:envId/why?flag=&user=&at=&attrs=      A: time-travel evaluation with reason trail
 *   GET  /api/envs/:envId/timeline?flag=&user=&attrs=     A: every change of that user's variant
 *   POST /api/envs/:envId/simulate {draftId|changes, flag?, sample?}   B: what-if on real users
 *   GET  /api/envs/:envId/impact?flag=                    B: dependency graph around a flag
 *   GET  /api/envs/:envId/drift                           C: SDK drift audit report
 *   GET  /api/envs/:envId/interactions?alpha=&minCell=    D: experiment interaction detector
 */
import { Router } from 'express';
import { z } from 'zod';
import { pool } from '../db';
import { envForAdmin, requireKey } from '../auth';
import { HttpError, notFound, param, parse } from '../http';
import { changeSetSchema } from '../core/types';
import { getDraft } from '../store/drafts';
import { timeline, why } from '../features/timetravel';
import { simulate } from '../features/simulate';
import { impactOf } from '../core/graph';
import { getCurrent } from '../store/versions';
import { driftReport } from '../features/drift';
import { detectInteractions } from '../features/interactions';

export const insightsRouter = Router();
const admin = requireKey('admin');

const attrsParam = z
  .string()
  .optional()
  .transform((s, ctx) => {
    if (s === undefined) return undefined;
    try {
      const v = JSON.parse(s);
      if (v && typeof v === 'object' && !Array.isArray(v)) return v as Record<string, unknown>;
    } catch {
      /* fall through */
    }
    ctx.addIssue({ code: 'custom', message: 'attrs must be a JSON object' });
    return z.NEVER;
  });

insightsRouter.get('/envs/:envId/why', admin, async (req, res) => {
  const { envId } = await envForAdmin(res, param(req, 'envId'));
  const q = parse(
    z.object({
      flag: z.string().min(1),
      user: z.string().min(1),
      at: z.coerce.date().optional(),
      attrs: attrsParam,
    }),
    req.query,
  );
  res.json(await why(envId, q.flag, q.user, q.at ?? new Date(), q.attrs));
});

insightsRouter.get('/envs/:envId/timeline', admin, async (req, res) => {
  const { envId } = await envForAdmin(res, param(req, 'envId'));
  const q = parse(z.object({ flag: z.string().min(1), user: z.string().min(1), attrs: attrsParam }), req.query);
  res.json(await timeline(envId, q.flag, q.user, q.attrs));
});

insightsRouter.post('/envs/:envId/simulate', admin, async (req, res) => {
  const { envId } = await envForAdmin(res, param(req, 'envId'));
  const b = parse(
    z.object({
      draftId: z.number().int().positive().optional(),
      changes: changeSetSchema.optional(),
      flag: z.string().optional(),
      sample: z.number().int().positive().max(200_000).optional(),
    }),
    req.body,
  );
  let changes = b.changes;
  if (b.draftId) {
    const d = await getDraft(pool, b.draftId);
    if (d.envId !== envId) throw notFound('draft');
    changes = d.changes;
  }
  if (!changes) throw new HttpError(400, 'validation_error', 'provide draftId or changes');
  res.json(await simulate(envId, changes, { flagKey: b.flag, sample: b.sample }));
});

insightsRouter.get('/envs/:envId/impact', admin, async (req, res) => {
  const { envId } = await envForAdmin(res, param(req, 'envId'));
  const q = parse(z.object({ flag: z.string().min(1) }), req.query);
  const { doc, version } = await getCurrent(pool, envId);
  const r = impactOf(doc, q.flag);
  if (!r) throw notFound(`flag "${q.flag}"`);
  res.json({ version, ...r });
});

insightsRouter.get('/envs/:envId/drift', admin, async (req, res) => {
  const { envId } = await envForAdmin(res, param(req, 'envId'));
  res.json(await driftReport(envId));
});

insightsRouter.get('/envs/:envId/interactions', admin, async (req, res) => {
  const { envId } = await envForAdmin(res, param(req, 'envId'));
  const q = parse(
    z.object({
      alpha: z.coerce.number().gt(0).lt(0.5).optional(),
      minCell: z.coerce.number().int().positive().optional(),
    }),
    req.query,
  );
  res.json(await detectInteractions(envId, q));
});
