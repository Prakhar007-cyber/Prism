/**
 * routes/admin.ts - projects, environments, API keys and the audit log.
 *
 * Creating an environment also creates config version 1 (empty) and one key of each kind.
 * Plaintext keys are returned exactly once, in the creation response.
 */
import { Router } from 'express';
import { z } from 'zod';
import { pool, tx } from '../db';
import { authOf, createApiKey, envForAdmin, requireKey, type KeyKind } from '../auth';
import { HttpError, notFound, param, parse } from '../http';
import { initEnvironment } from '../store/versions';
import { audit, listAudit } from '../store/audit';
import type { PoolClient } from 'pg';

export const adminRouter = Router();
const admin = requireKey('admin');
const slug = z.string().regex(/^[a-z0-9][a-z0-9-]{0,62}$/);

async function createEnv(c: PoolClient, projectId: number, key: string, requiresApproval: boolean, actor: string) {
  const e = await c.query(
    'INSERT INTO environments (project_id, key, requires_approval) VALUES ($1, $2, $3) RETURNING id',
    [projectId, key, requiresApproval],
  );
  const envId: number = e.rows[0].id;
  await initEnvironment(c, envId, actor);
  const keys: Record<KeyKind, string> = {
    server: await createApiKey(c, envId, 'server', `${key}-server`),
    client: await createApiKey(c, envId, 'client', `${key}-client`),
    admin: await createApiKey(c, envId, 'admin', `${key}-admin`),
  };
  await audit(c, { projectId, envId, actor, action: 'create_environment', target: key });
  return { id: envId, key, requiresApproval, keys };
}

adminRouter.post('/projects', admin, async (req, res) => {
  const auth = authOf(res);
  if (!auth.root) throw new HttpError(403, 'forbidden', 'only the root key can create projects');
  const body = parse(
    z.object({
      key: slug,
      name: z.string().min(1).max(200),
      environments: z.array(slug).min(1).default(['dev', 'staging', 'prod']),
      approvalIn: z.array(slug).default(['prod']),
    }),
    req.body,
  );
  const result = await tx(async (c) => {
    const exists = await c.query('SELECT 1 FROM projects WHERE key = $1', [body.key]);
    if (exists.rowCount) throw new HttpError(409, 'conflict', `project "${body.key}" exists`);
    const p = await c.query('INSERT INTO projects (key, name) VALUES ($1, $2) RETURNING id', [body.key, body.name]);
    const projectId: number = p.rows[0].id;
    await audit(c, { projectId, actor: auth.actor, action: 'create_project', target: body.key });
    const environments = [];
    for (const env of body.environments) {
      environments.push(await createEnv(c, projectId, env, body.approvalIn.includes(env), auth.actor));
    }
    return { id: projectId, key: body.key, name: body.name, environments };
  });
  res.status(201).json(result);
});

adminRouter.get('/projects', admin, async (_req, res) => {
  const auth = authOf(res);
  const r = await pool.query(
    `SELECT p.id, p.key, p.name,
       COALESCE(json_agg(json_build_object('id', e.id, 'key', e.key, 'requiresApproval', e.requires_approval)
         ORDER BY e.id) FILTER (WHERE e.id IS NOT NULL), '[]') AS environments
     FROM projects p LEFT JOIN environments e ON e.project_id = p.id
     WHERE $1::int IS NULL OR p.id = $1 GROUP BY p.id ORDER BY p.id`,
    [auth.root ? null : auth.projectId],
  );
  res.json(r.rows);
});

adminRouter.post('/projects/:projectKey/environments', admin, async (req, res) => {
  const auth = authOf(res);
  const body = parse(z.object({ key: slug, requiresApproval: z.boolean().default(false) }), req.body);
  const p = await pool.query('SELECT id FROM projects WHERE key = $1', [param(req, 'projectKey')]);
  if (!p.rows[0]) throw notFound('project');
  if (!auth.root && auth.projectId !== p.rows[0].id)
    throw new HttpError(403, 'forbidden', 'key belongs to another project');
  const env = await tx((c) => createEnv(c, p.rows[0].id, body.key, body.requiresApproval, auth.actor));
  res.status(201).json(env);
});

adminRouter.patch('/envs/:envId', admin, async (req, res) => {
  const { envId, projectId } = await envForAdmin(res, param(req, 'envId'));
  const body = parse(z.object({ requiresApproval: z.boolean() }), req.body);
  await pool.query('UPDATE environments SET requires_approval = $2 WHERE id = $1', [envId, body.requiresApproval]);
  await audit(pool, {
    projectId,
    envId,
    actor: authOf(res).actor,
    action: 'update_environment',
    details: body,
  });
  res.json({ id: envId, ...body });
});

adminRouter.post('/envs/:envId/keys', admin, async (req, res) => {
  const { envId, projectId } = await envForAdmin(res, param(req, 'envId'));
  const body = parse(
    z.object({ kind: z.enum(['server', 'client', 'admin']), name: z.string().min(1).max(100) }),
    req.body,
  );
  const key = await createApiKey(pool, envId, body.kind, body.name);
  await audit(pool, {
    projectId,
    envId,
    actor: authOf(res).actor,
    action: 'create_key',
    target: body.name,
    details: { kind: body.kind },
  });
  res.status(201).json({ kind: body.kind, name: body.name, key });
});

adminRouter.get('/envs/:envId/audit', admin, async (req, res) => {
  const { envId } = await envForAdmin(res, param(req, 'envId'));
  res.json(await listAudit(pool, envId, Math.min(Number(req.query.limit ?? 100), 1000)));
});
