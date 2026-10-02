/**
 * store/audit.ts - append-only audit log of every change (who, what, when, details).
 *
 * Writes take the caller's transaction client, so an audit row is committed if and only if the
 * change it describes is committed.
 */
import type { Db } from '../db';

export interface AuditEntry {
  projectId?: number | null;
  envId?: number | null;
  actor: string;
  action: string;
  target?: string | null;
  details?: unknown;
}

export async function audit(db: Db, e: AuditEntry): Promise<void> {
  await db.query(
    `INSERT INTO audit_log (project_id, env_id, actor, action, target, details)
     VALUES ($1, $2, $3, $4, $5, $6)`,
    [e.projectId ?? null, e.envId ?? null, e.actor, e.action, e.target ?? null, JSON.stringify(e.details ?? null)],
  );
}

export async function listAudit(db: Db, envId: number, limit = 100): Promise<unknown[]> {
  const r = await db.query(
    `SELECT id, actor, action, target, details, created_at FROM audit_log
     WHERE env_id = $1 ORDER BY id DESC LIMIT $2`,
    [envId, limit],
  );
  return r.rows;
}
