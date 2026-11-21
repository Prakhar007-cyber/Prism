/**
 * routes/flags.ts - flags, segments, versions, drafts, approvals, rollback and the kill switch.
 *
 * Every write becomes a draft that is immediately submitted. In environments without approval
 * it is published at once; with requires_approval it waits for a second person. Two writes skip
 * approval on purpose, and both are audited: the kill switch and rollback. They are emergency
 * brakes, and an emergency brake that waits for a reviewer is not one.
 */
import { randomBytes } from 'node:crypto';
import { Router, type Response } from 'express';
import { z } from 'zod';
import { pool } from '../db';
import { authOf, envForAdmin, requireKey } from '../auth';
import { HttpError, notFound, param, parse } from '../http';
import { changeSetSchema, flagSchema, segmentSchema, type ChangeSet, type FlagConfig } from '../core/types';
import { getCurrent, getVersion, listVersions, publishChanges, rollback } from '../store/versions';
import { approveDraft, createDraft, getDraft, listDrafts, rejectDraft, submitDraft } from '../store/drafts';
import { scheduleRamp } from '../governance/scheduler';

export const flagsRouter = Router();
const admin = requireKey('admin');

/** Writes go through the draft pipeline so approval rules apply uniformly. */
async function change(res: Response, envId: number, changes: ChangeSet, message: string) {
  const actor = authOf(res).actor;
  const draft = await createDraft(envId, changes, { actor, message });
  const outcome = await submitDraft(draft.id, actor);
  res.status(outcome.status === 'published' ? 200 : 202).json({ draftId: draft.id, ...outcome });
}

// ------------------------------------------------------------------ flags

flagsRouter.get('/envs/:envId/flags', admin, async (req, res) => {
  const { envId } = await envForAdmin(res, param(req, 'envId'));
  const cur = await getCurrent(pool, envId);
  res.json({ version: cur.version, flags: Object.values(cur.doc.flags) });
});

flagsRouter.get('/envs/:envId/flags/:key', admin, async (req, res) => {
  const { envId } = await envForAdmin(res, param(req, 'envId'));
  const flag = (await getCurrent(pool, envId)).doc.flags[param(req, 'key')];
  if (!flag) throw notFound(`flag "${param(req, 'key')}"`);
  res.json(flag);
});

const createFlagBody = z.object({
  key: z.string().min(1).max(128),
  type: z.enum(['boolean', 'string', 'json']).default('boolean'),
  variations: z.array(z.object({ key: z.string().min(1), value: z.unknown() })).optional(),
  allEnvironments: z.boolean().default(false),
});

/** Creates a flag with safe defaults: disabled, serving the last variation (off) to everyone. */
flagsRouter.post('/envs/:envId/flags', admin, async (req, res) => {
  const { envId, projectId } = await envForAdmin(res, param(req, 'envId'));
  const body = parse(createFlagBody, req.body);
  const variations = body.variations ?? [
    { key: 'on', value: true },
    { key: 'off', value: false },
  ];
  const off = variations[variations.length - 1].key;
  const flag: FlagConfig = parse(flagSchema, {
    key: body.key,
    type: body.type,
    variations,
    enabled: false,
    killSwitch: false,
    offVariation: off,
    salt: randomBytes(4).toString('hex'),
    overrides: {},
    prerequisites: [],
    rules: [],
    fallthrough: { variation: off },
  });
  const envIds = body.allEnvironments
    ? (await pool.query('SELECT id FROM environments WHERE project_id = $1 ORDER BY id', [projectId])).rows.map(
        (r) => r.id,
      )
    : [envId];
  const results = [];
  for (const id of envIds) {
    if ((await getCurrent(pool, id)).doc.flags[body.key])
      throw new HttpError(409, 'conflict', `flag "${body.key}" exists in env ${id}`);
    const actor = authOf(res).actor;
    const draft = await createDraft(id, { flags: { [body.key]: flag } }, { actor, message: `create flag ${body.key}` });
    results.push({ envId: id, draftId: draft.id, ...(await submitDraft(draft.id, actor)) });
  }
  res.status(201).json({ flag, results });
});

flagsRouter.put('/envs/:envId/flags/:key', admin, async (req, res) => {
  const { envId } = await envForAdmin(res, param(req, 'envId'));
  const flag = parse(flagSchema, { ...req.body, key: param(req, 'key') });
  await change(res, envId, { flags: { [flag.key]: flag } }, String(req.query.message ?? `update flag ${flag.key}`));
});

flagsRouter.delete('/envs/:envId/flags/:key', admin, async (req, res) => {
  const { envId } = await envForAdmin(res, param(req, 'envId'));
  await change(res, envId, { flags: { [param(req, 'key')]: null } }, `delete flag ${param(req, 'key')}`);
});

/** Kill switch: publishes immediately, bypassing approval. Body {on: boolean}. */
flagsRouter.post('/envs/:envId/flags/:key/kill', admin, async (req, res) => {
  const { envId } = await envForAdmin(res, param(req, 'envId'));
  const { on } = parse(z.object({ on: z.boolean().default(true) }), req.body ?? {});
  const flag = (await getCurrent(pool, envId)).doc.flags[param(req, 'key')];
  if (!flag) throw notFound(`flag "${param(req, 'key')}"`);
  const version = await publishChanges(
    envId,
    { flags: { [flag.key]: { ...flag, killSwitch: on } } },
    {
      actor: authOf(res).actor,
      action: on ? 'kill_switch_on' : 'kill_switch_off',
      message: `kill switch ${on ? 'ON' : 'OFF'} for ${flag.key}`,
    },
  );
  res.json({ flag: flag.key, killSwitch: on, version });
});

/** Scheduled rollout: body {target, steps: [{percent, at}]}. Each step becomes a scheduled draft. */
flagsRouter.post('/envs/:envId/flags/:key/ramp', admin, async (req, res) => {
  const { envId } = await envForAdmin(res, param(req, 'envId'));
  const body = parse(
    z.object({
      target: z.string().min(1),
      steps: z
        .array(z.object({ percent: z.number().min(0).max(100), at: z.coerce.date() }))
        .min(1)
        .max(20),
    }),
    req.body,
  );
  res.status(201).json(await scheduleRamp(envId, param(req, 'key'), body.target, body.steps, authOf(res).actor));
});

// ------------------------------------------------------------------ segments

flagsRouter.get('/envs/:envId/segments', admin, async (req, res) => {
  const { envId } = await envForAdmin(res, param(req, 'envId'));
  res.json(Object.values((await getCurrent(pool, envId)).doc.segments));
});

flagsRouter.put('/envs/:envId/segments/:key', admin, async (req, res) => {
  const { envId } = await envForAdmin(res, param(req, 'envId'));
  const seg = parse(segmentSchema, { ...req.body, key: param(req, 'key') });
  await change(res, envId, { segments: { [seg.key]: seg } }, `update segment ${seg.key}`);
});

flagsRouter.delete('/envs/:envId/segments/:key', admin, async (req, res) => {
  const { envId } = await envForAdmin(res, param(req, 'envId'));
  await change(res, envId, { segments: { [param(req, 'key')]: null } }, `delete segment ${param(req, 'key')}`);
});

// ------------------------------------------------------------------ versions and rollback

flagsRouter.get('/envs/:envId/versions', admin, async (req, res) => {
  const { envId } = await envForAdmin(res, param(req, 'envId'));
  const all = await listVersions(pool, envId);
  res.json(all.map(({ doc, ...meta }) => ({ ...meta, flags: Object.keys(doc.flags).length })));
});

flagsRouter.get('/envs/:envId/versions/:version', admin, async (req, res) => {
  const { envId } = await envForAdmin(res, param(req, 'envId'));
  res.json(await getVersion(pool, envId, Number(param(req, 'version'))));
});

flagsRouter.post('/envs/:envId/rollback', admin, async (req, res) => {
  const { envId } = await envForAdmin(res, param(req, 'envId'));
  const { version } = parse(z.object({ version: z.number().int().positive() }), req.body);
  res.json({ version: await rollback(envId, version, authOf(res).actor), rolledBackTo: version });
});

// ------------------------------------------------------------------ drafts and approvals

flagsRouter.post('/envs/:envId/drafts', admin, async (req, res) => {
  const { envId } = await envForAdmin(res, param(req, 'envId'));
  const body = parse(
    z.object({
      changes: changeSetSchema,
      message: z.string().max(500).optional(),
      scheduledAt: z.coerce.date().optional(),
    }),
    req.body,
  );
  const draft = await createDraft(envId, body.changes, {
    actor: authOf(res).actor,
    message: body.message,
    scheduledAt: body.scheduledAt,
  });
  res.status(201).json(draft);
});

flagsRouter.get('/envs/:envId/drafts', admin, async (req, res) => {
  const { envId } = await envForAdmin(res, param(req, 'envId'));
  res.json(await listDrafts(pool, envId));
});

/** Loads a draft and checks it belongs to the environment in the URL. */
async function ownedDraft(res: Response, envIdParam: string, idParam: string) {
  const { envId } = await envForAdmin(res, envIdParam);
  const d = await getDraft(pool, Number(idParam));
  if (d.envId !== envId) throw notFound('draft');
  return d;
}

flagsRouter.get('/envs/:envId/drafts/:id', admin, async (req, res) => {
  res.json(await ownedDraft(res, param(req, 'envId'), param(req, 'id')));
});

flagsRouter.post('/envs/:envId/drafts/:id/submit', admin, async (req, res) => {
  const d = await ownedDraft(res, param(req, 'envId'), param(req, 'id'));
  res.json(await submitDraft(d.id, authOf(res).actor));
});

flagsRouter.post('/envs/:envId/drafts/:id/approve', admin, async (req, res) => {
  const d = await ownedDraft(res, param(req, 'envId'), param(req, 'id'));
  res.json(await approveDraft(d.id, authOf(res).actor));
});

flagsRouter.post('/envs/:envId/drafts/:id/reject', admin, async (req, res) => {
  const d = await ownedDraft(res, param(req, 'envId'), param(req, 'id'));
  await rejectDraft(d.id, authOf(res).actor);
  res.json({ id: d.id, status: 'rejected' });
});
