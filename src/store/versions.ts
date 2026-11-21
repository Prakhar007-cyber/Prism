/**
 * store/versions.ts - the immutable config version store, drafts, approvals and rollback.
 *
 * Rules:
 * - A published version is never modified (also enforced by a Postgres trigger). A change,
 *   rollback or kill switch always INSERTS version N+1 holding the complete new document.
 * - Version numbers are assigned while holding a row lock on the environment, so two concurrent
 *   publishes cannot both become "version 8".
 * - A draft stores a change set (not a full document) and is applied on top of whatever is
 *   current at publish time, so drafts of unrelated flags never conflict.
 * - Drafts are never served. The simulator evaluates them side by side with the current version.
 *   Drafts, approvals and scheduling live in store/drafts.ts.
 */
import type { PoolClient } from 'pg';
import { tx, type Db } from '../db';
import { HttpError, notFound } from '../http';
import { applyChanges, validateDoc } from '../core/graph';
import { configDocSchema, type ChangeSet, type ConfigDoc } from '../core/types';
import { audit } from './audit';
import { announce } from './cache';

export interface PublishedVersion {
  version: number;
  doc: ConfigDoc;
  publishedAt: Date;
  message: string | null;
  createdBy: string;
}

const SELECT_PUBLISHED = `SELECT version, doc, published_at AS "publishedAt", message, created_by AS "createdBy"
  FROM config_versions WHERE env_id = $1 AND status = 'published'`;

export async function getCurrent(db: Db, envId: number): Promise<PublishedVersion> {
  const r = await db.query(`${SELECT_PUBLISHED} ORDER BY version DESC LIMIT 1`, [envId]);
  if (!r.rows[0]) throw notFound('published config');
  return r.rows[0];
}

export async function getVersion(db: Db, envId: number, version: number): Promise<PublishedVersion> {
  const r = await db.query(`${SELECT_PUBLISHED} AND version = $2`, [envId, version]);
  if (!r.rows[0]) throw notFound(`config version ${version}`);
  return r.rows[0];
}

/** The version that was being served at instant `at` (latest published at or before it). */
export async function getAtTime(db: Db, envId: number, at: Date): Promise<PublishedVersion> {
  const r = await db.query(`${SELECT_PUBLISHED} AND published_at <= $2 ORDER BY version DESC LIMIT 1`, [envId, at]);
  if (!r.rows[0]) throw notFound(`config published at or before ${at.toISOString()}`);
  return r.rows[0];
}

export async function listVersions(db: Db, envId: number): Promise<PublishedVersion[]> {
  const r = await db.query(`${SELECT_PUBLISHED} ORDER BY version ASC`, [envId]);
  return r.rows;
}

/** Zod-normalises and validates a document; throws 422 with every problem found. */
export function checkDoc(doc: ConfigDoc): ConfigDoc {
  const parsed = configDocSchema.safeParse(doc);
  if (!parsed.success) throw new HttpError(422, 'invalid_config', 'config document is invalid', parsed.error.issues);
  const problems = validateDoc(parsed.data);
  if (problems.length) throw new HttpError(422, 'invalid_config', problems[0], problems);
  return parsed.data;
}

export interface PublishMeta {
  actor: string;
  action: string;
  message?: string | null;
  changes?: unknown;
  sourceDraft?: number | null;
  approvedBy?: string | null;
}

/** Inserts the next version inside an open transaction. Caller must announce() after commit. */
export async function insertVersion(c: PoolClient, envId: number, doc: ConfigDoc, meta: PublishMeta): Promise<number> {
  const env = await c.query('SELECT project_id FROM environments WHERE id = $1 FOR UPDATE', [envId]);
  if (!env.rows[0]) throw notFound('environment');
  const max = await c.query(
    `SELECT COALESCE(MAX(version), 0) AS v FROM config_versions WHERE env_id = $1 AND status = 'published'`,
    [envId],
  );
  const version = Number(max.rows[0].v) + 1;
  const clean = checkDoc(doc);
  await c.query(
    `INSERT INTO config_versions (env_id, version, status, doc, changes, base_version, message, created_by,
       approved_by, source_draft, published_at)
     VALUES ($1, $2, 'published', $3, $4, $5, $6, $7, $8, $9, clock_timestamp())`,
    [
      envId,
      version,
      JSON.stringify(clean),
      JSON.stringify(meta.changes ?? null),
      version - 1,
      meta.message ?? null,
      meta.actor,
      meta.approvedBy ?? null,
      meta.sourceDraft ?? null,
    ],
  );
  await audit(c, {
    projectId: env.rows[0].project_id,
    envId,
    actor: meta.actor,
    action: meta.action,
    target: `v${version}`,
    details: {
      message: meta.message ?? null,
      changes: meta.changes ?? null,
      approvedBy: meta.approvedBy ?? null,
    },
  });
  return version;
}

async function publishWith(envId: number, build: (c: PoolClient) => Promise<{ doc: ConfigDoc; meta: PublishMeta }>) {
  const { version, doc } = await tx(async (c) => {
    const { doc, meta } = await build(c);
    return { version: await insertVersion(c, envId, doc, meta), doc };
  });
  await announce(envId, version, doc);
  return version;
}

/** Publishes a change set immediately on top of the current version. */
export function publishChanges(envId: number, changes: ChangeSet, meta: Omit<PublishMeta, 'changes'>): Promise<number> {
  return publishWith(envId, async (c) => {
    const current = await getCurrent(c, envId);
    return { doc: applyChanges(current.doc, changes), meta: { ...meta, changes } };
  });
}

/** Rollback = publish a NEW version whose document equals an old one. History is preserved. */
export function rollback(envId: number, toVersion: number, actor: string): Promise<number> {
  return publishWith(envId, async (c) => {
    const old = await getVersion(c, envId, toVersion);
    return { doc: old.doc, meta: { actor, action: 'rollback', message: `rollback to v${toVersion}` } };
  });
}

/** Creates version 1 (empty document) for a brand-new environment. */
export async function initEnvironment(c: PoolClient, envId: number, actor: string): Promise<void> {
  await insertVersion(
    c,
    envId,
    { flags: {}, segments: {}, experiments: {} },
    { actor, action: 'init', message: 'initial empty config' },
  );
}
