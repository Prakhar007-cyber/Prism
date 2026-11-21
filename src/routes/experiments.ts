/**
 * routes/experiments.ts - layers, metrics, experiments (create/start/stop/results) and the power helper.
 *
 * Starting an experiment allocates a contiguous range of layer buckets (its traffic allocation)
 * that no other running experiment in the same layer uses, and publishes the experiment into a
 * new config version. Because SDKs evaluate experiments from the config, starting and stopping
 * are versioned and time-travel-able like any other change.
 * An experiment without an explicit layer gets a private implicit layer "exp:<key>".
 */
import { randomBytes } from 'node:crypto';
import { Router } from 'express';
import { z } from 'zod';
import { pool } from '../db';
import { authOf, envForAdmin, requireKey } from '../auth';
import { HttpError, notFound, param, parse } from '../http';
import { weightedSchema, type ExperimentConfig } from '../core/types';
import { getCurrent, publishChanges } from '../store/versions';
import { audit } from '../store/audit';
import { rollupExperiment } from '../pipeline/rollup';
import { buildReport } from '../stats/results';
import { planExperiment } from '../stats/power';

export const experimentsRouter = Router();
const admin = requireKey('admin');
const keySchema = z.string().regex(/^[A-Za-z0-9_.:-]{1,128}$/);

experimentsRouter.post('/envs/:envId/layers', admin, async (req, res) => {
  const { envId } = await envForAdmin(res, param(req, 'envId'));
  const body = parse(z.object({ key: keySchema, description: z.string().optional() }), req.body);
  await pool.query('INSERT INTO layers (env_id, key, salt, description) VALUES ($1, $2, $3, $4)', [
    envId,
    body.key,
    randomBytes(6).toString('hex'),
    body.description ?? null,
  ]);
  res.status(201).json(body);
});

experimentsRouter.get('/envs/:envId/layers', admin, async (req, res) => {
  const { envId } = await envForAdmin(res, param(req, 'envId'));
  res.json(
    (await pool.query('SELECT key, salt, description FROM layers WHERE env_id = $1 ORDER BY key', [envId])).rows,
  );
});

experimentsRouter.post('/envs/:envId/metrics', admin, async (req, res) => {
  const { envId } = await envForAdmin(res, param(req, 'envId'));
  const body = parse(
    z.object({
      key: keySchema,
      type: z.enum(['conversion', 'count', 'mean']),
      eventKey: z.string().min(1),
      description: z.string().optional(),
    }),
    req.body,
  );
  await pool.query('INSERT INTO metrics (env_id, key, type, event_key, description) VALUES ($1, $2, $3, $4, $5)', [
    envId,
    body.key,
    body.type,
    body.eventKey,
    body.description ?? null,
  ]);
  res.status(201).json(body);
});

experimentsRouter.get('/envs/:envId/metrics', admin, async (req, res) => {
  const { envId } = await envForAdmin(res, param(req, 'envId'));
  res.json(
    (
      await pool.query(
        'SELECT key, type, event_key AS "eventKey", description FROM metrics WHERE env_id = $1 ORDER BY key',
        [envId],
      )
    ).rows,
  );
});

const createBody = z.object({
  key: keySchema,
  flagKey: keySchema,
  layer: keySchema.optional(),
  unit: z.enum(['user', 'org', 'device']).default('user'),
  variants: weightedSchema,
  allocationPercent: z.number().gt(0).max(100).default(100),
  primaryMetric: keySchema,
  secondaryMetrics: z.array(keySchema).default([]),
  mde: z.number().gt(0).max(10).default(0.05),
  alpha: z.number().gt(0).lt(0.5).default(0.05),
  power: z.number().gt(0.5).lt(1).default(0.8),
  dailyTraffic: z.number().int().positive().optional(),
});

experimentsRouter.post('/envs/:envId/experiments', admin, async (req, res) => {
  const { envId, projectId } = await envForAdmin(res, param(req, 'envId'));
  const b = parse(createBody, req.body);
  const flag = (await getCurrent(pool, envId)).doc.flags[b.flagKey];
  if (!flag) throw new HttpError(422, 'invalid_experiment', `flag "${b.flagKey}" does not exist`);
  const missing = b.variants.filter((v) => !flag.variations.some((fv) => fv.key === v.variation));
  if (missing.length) throw new HttpError(422, 'invalid_experiment', `flag has no variation "${missing[0].variation}"`);
  const metricKeys = [b.primaryMetric, ...b.secondaryMetrics];
  const found = await pool.query('SELECT key FROM metrics WHERE env_id = $1 AND key = ANY($2)', [envId, metricKeys]);
  if (found.rowCount !== new Set(metricKeys).size) throw new HttpError(422, 'invalid_experiment', 'unknown metric');
  if (
    b.layer &&
    !(await pool.query('SELECT 1 FROM layers WHERE env_id = $1 AND key = $2', [envId, b.layer])).rowCount
  ) {
    throw new HttpError(422, 'invalid_experiment', `layer "${b.layer}" does not exist`);
  }
  await pool.query(
    `INSERT INTO experiments (env_id, key, flag_key, layer_key, unit, variants, allocation, primary_metric, secondary_metrics,
       mde, alpha, power, daily_traffic) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13)`,
    [
      envId,
      b.key,
      b.flagKey,
      b.layer ?? null,
      b.unit,
      JSON.stringify(b.variants),
      Math.round(b.allocationPercent * 100),
      b.primaryMetric,
      b.secondaryMetrics,
      b.mde,
      b.alpha,
      b.power,
      b.dailyTraffic ?? null,
    ],
  );
  await audit(pool, {
    projectId,
    envId,
    actor: authOf(res).actor,
    action: 'create_experiment',
    target: b.key,
    details: b,
  });
  res.status(201).json({ ...b, status: 'draft' });
});

experimentsRouter.get('/envs/:envId/experiments', admin, async (req, res) => {
  const { envId } = await envForAdmin(res, param(req, 'envId'));
  res.json((await pool.query('SELECT * FROM experiments WHERE env_id = $1 ORDER BY created_at', [envId])).rows);
});

async function loadExperiment(envId: number, key: string) {
  const e = (await pool.query('SELECT * FROM experiments WHERE env_id = $1 AND key = $2', [envId, key])).rows[0];
  if (!e) throw notFound(`experiment "${key}"`);
  return e;
}

experimentsRouter.get('/envs/:envId/experiments/:key', admin, async (req, res) => {
  const { envId } = await envForAdmin(res, param(req, 'envId'));
  res.json(await loadExperiment(envId, param(req, 'key')));
});

/** First-fit search for a free [start, start+size) range among the layer's occupied ranges. */
export function findFreeRange(occupied: Array<{ start: number; end: number }>, size: number): number | null {
  let cursor = 0;
  for (const r of [...occupied].sort((a, b) => a.start - b.start)) {
    if (r.start - cursor >= size) return cursor;
    cursor = Math.max(cursor, r.end);
  }
  return 10000 - cursor >= size ? cursor : null;
}

experimentsRouter.post('/envs/:envId/experiments/:key/start', admin, async (req, res) => {
  const { envId } = await envForAdmin(res, param(req, 'envId'));
  const e = await loadExperiment(envId, param(req, 'key'));
  if (e.status === 'running') throw new HttpError(409, 'invalid_state', 'experiment is already running');
  const doc = (await getCurrent(pool, envId)).doc;
  let layer = { key: `exp:${e.key}`, salt: e.salt as string };
  if (e.layer_key) {
    const l = (await pool.query('SELECT key, salt FROM layers WHERE env_id = $1 AND key = $2', [envId, e.layer_key]))
      .rows[0];
    layer = { key: l.key, salt: l.salt };
  }
  const occupied = Object.values(doc.experiments)
    .filter((x) => x.layer.key === layer.key)
    .map((x) => x.layer);
  const start = findFreeRange(occupied, e.allocation);
  if (start === null)
    throw new HttpError(409, 'layer_full', `layer "${layer.key}" has no free range of ${e.allocation / 100}%`);
  const cfg: ExperimentConfig = {
    key: e.key,
    flagKey: e.flag_key,
    salt: e.salt,
    unit: e.unit,
    variants: e.variants,
    layer: { ...layer, start, end: start + e.allocation },
  };
  const version = await publishChanges(
    envId,
    { experiments: { [e.key]: cfg } },
    { actor: authOf(res).actor, action: 'start_experiment', message: `start experiment ${e.key}` },
  );
  await pool.query(
    `UPDATE experiments SET status = 'running', started_at = COALESCE(started_at, now()), stopped_at = NULL WHERE env_id = $1 AND key = $2`,
    [envId, e.key],
  );
  res.json({ key: e.key, status: 'running', version, layer: cfg.layer });
});

experimentsRouter.post('/envs/:envId/experiments/:key/stop', admin, async (req, res) => {
  const { envId } = await envForAdmin(res, param(req, 'envId'));
  const e = await loadExperiment(envId, param(req, 'key'));
  if (e.status !== 'running') throw new HttpError(409, 'invalid_state', 'experiment is not running');
  const version = await publishChanges(
    envId,
    { experiments: { [e.key]: null } },
    { actor: authOf(res).actor, action: 'stop_experiment', message: `stop experiment ${e.key}` },
  );
  await pool.query(`UPDATE experiments SET status = 'stopped', stopped_at = now() WHERE env_id = $1 AND key = $2`, [
    envId,
    e.key,
  ]);
  await rollupExperiment(envId, e.key);
  res.json({ key: e.key, status: 'stopped', version });
});

experimentsRouter.get('/envs/:envId/experiments/:key/results', admin, async (req, res) => {
  const { envId } = await envForAdmin(res, param(req, 'envId'));
  if (req.query.refresh === '1' || req.query.refresh === 'true') await rollupExperiment(envId, param(req, 'key'));
  res.json(await buildReport(envId, param(req, 'key')));
});

experimentsRouter.get('/power', admin, async (req, res) => {
  const q = parse(
    z.object({
      metric: z.enum(['conversion', 'mean']).default('conversion'),
      baseline: z.coerce.number().positive(),
      sd: z.coerce.number().positive().optional(),
      mde: z.coerce.number().positive(),
      variants: z.coerce.number().int().min(2).default(2),
      alpha: z.coerce.number().gt(0).lt(0.5).default(0.05),
      power: z.coerce.number().gt(0.5).lt(1).default(0.8),
      dailyUnits: z.coerce.number().positive().optional(),
      allocation: z.coerce.number().gt(0).max(1).default(1),
    }),
    req.query,
  );
  res.json({ input: q, ...planExperiment(q) });
});
