/**
 * store/drafts.ts - drafts (unpublished change sets) and the approval / scheduling flow.
 *
 * A draft stores a change set, not a full document, and is applied on top of whatever version is
 * current when it is finally published, so drafts touching different flags never conflict. It is
 * validated when created and again at publish time.
 *
 *   submit  -> pending_approval (env requires approval) | scheduled (future scheduledAt) | published
 *   approve -> by someone other than the author -> scheduled | published
 *   reject  -> rejected
 * Publishing inserts a NEW immutable version (store/versions.ts) and marks the draft 'applied'.
 */
import { pool, tx, type Db } from '../db';
import { HttpError, notFound } from '../http';
import { applyChanges } from '../core/graph';
import type { ChangeSet } from '../core/types';
import { audit } from './audit';
import { announce } from './cache';
import { checkDoc, getCurrent, insertVersion } from './versions';

export interface Draft {
  id: number;
  envId: number;
  status: string;
  changes: ChangeSet;
  baseVersion: number;
  message: string | null;
  createdBy: string;
  approvedBy: string | null;
  scheduledAt: Date | null;
}

const SELECT_DRAFT = `SELECT id, env_id AS "envId", status, changes, base_version AS "baseVersion", message,
  created_by AS "createdBy", approved_by AS "approvedBy", scheduled_at AS "scheduledAt" FROM config_versions`;

export async function getDraft(db: Db, id: number): Promise<Draft> {
  const r = await db.query(`${SELECT_DRAFT} WHERE id = $1 AND status <> 'published'`, [id]);
  if (!r.rows[0]) throw notFound(`draft ${id}`);
  return r.rows[0];
}

export async function listDrafts(db: Db, envId: number): Promise<Draft[]> {
  const r = await db.query(
    `${SELECT_DRAFT} WHERE env_id = $1 AND status IN ('draft','pending_approval','scheduled') ORDER BY id`,
    [envId],
  );
  return r.rows;
}

export async function createDraft(
  envId: number,
  changes: ChangeSet,
  meta: { actor: string; message?: string; scheduledAt?: Date | null },
): Promise<Draft> {
  const current = await getCurrent(pool, envId);
  checkDoc(applyChanges(current.doc, changes)); // fail early; re-checked at publish time
  const r = await pool.query(
    `INSERT INTO config_versions (env_id, status, changes, base_version, message, created_by, scheduled_at)
     VALUES ($1, 'draft', $2, $3, $4, $5, $6) RETURNING id`,
    [envId, JSON.stringify(changes), current.version, meta.message ?? null, meta.actor, meta.scheduledAt ?? null],
  );
  return getDraft(pool, r.rows[0].id);
}

async function setStatus(id: number, status: string, approvedBy?: string): Promise<void> {
  await pool.query('UPDATE config_versions SET status = $2, approved_by = COALESCE($3, approved_by) WHERE id = $1', [
    id,
    status,
    approvedBy ?? null,
  ]);
}

/** Publishes a draft now (used directly, after approval, and by the scheduler). */
export function publishDraft(id: number, actor: string): Promise<number> {
  let envId = 0;
  return tx(async (c) => {
    const d = (await c.query(`${SELECT_DRAFT} WHERE id = $1 FOR UPDATE`, [id])).rows[0] as Draft | undefined;
    if (!d || !['draft', 'pending_approval', 'scheduled'].includes(d.status)) throw notFound(`open draft ${id}`);
    envId = d.envId;
    const current = await getCurrent(c, d.envId);
    const doc = applyChanges(current.doc, d.changes);
    const version = await insertVersion(c, d.envId, doc, {
      actor,
      action: 'publish',
      message: d.message,
      changes: d.changes,
      sourceDraft: d.id,
      approvedBy: d.approvedBy,
    });
    await c.query(`UPDATE config_versions SET status = 'applied' WHERE id = $1`, [id]);
    return { version, doc };
  }).then(async ({ version, doc }) => {
    await announce(envId, version, doc);
    return version;
  });
}

/**
 * Submitting a draft: environments with requires_approval wait for a second person; drafts with
 * a future scheduledAt wait for the scheduler; otherwise the draft is published immediately.
 */
export async function submitDraft(id: number, actor: string): Promise<{ status: string; version?: number }> {
  const d = await getDraft(pool, id);
  if (d.status !== 'draft') throw new HttpError(409, 'invalid_state', `draft is ${d.status}`);
  const env = await pool.query('SELECT requires_approval FROM environments WHERE id = $1', [d.envId]);
  if (env.rows[0]?.requires_approval) {
    await setStatus(id, 'pending_approval');
    await audit(pool, { envId: d.envId, actor, action: 'request_approval', target: `draft:${id}` });
    return { status: 'pending_approval' };
  }
  return scheduleOrPublish(d, actor);
}

async function scheduleOrPublish(d: Draft, actor: string): Promise<{ status: string; version?: number }> {
  if (d.scheduledAt && new Date(d.scheduledAt).getTime() > Date.now()) {
    await setStatus(d.id, 'scheduled');
    await audit(pool, {
      envId: d.envId,
      actor,
      action: 'schedule',
      target: `draft:${d.id}`,
      details: { at: d.scheduledAt },
    });
    return { status: 'scheduled' };
  }
  return { status: 'published', version: await publishDraft(d.id, actor) };
}

export async function approveDraft(id: number, approver: string): Promise<{ status: string; version?: number }> {
  const d = await getDraft(pool, id);
  if (d.status !== 'pending_approval') throw new HttpError(409, 'invalid_state', `draft is ${d.status}`);
  if (d.createdBy === approver) throw new HttpError(403, 'self_approval', 'a change must be approved by someone else');
  await setStatus(id, 'pending_approval', approver);
  await audit(pool, { envId: d.envId, actor: approver, action: 'approve', target: `draft:${id}` });
  return scheduleOrPublish({ ...d, approvedBy: approver }, approver);
}

export async function rejectDraft(id: number, actor: string): Promise<void> {
  const d = await getDraft(pool, id);
  if (!['draft', 'pending_approval', 'scheduled'].includes(d.status))
    throw new HttpError(409, 'invalid_state', `draft is ${d.status}`);
  await setStatus(id, 'rejected');
  await audit(pool, { envId: d.envId, actor, action: 'reject', target: `draft:${id}` });
}
