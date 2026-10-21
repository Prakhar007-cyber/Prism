// Placeholder; implemented in Phase 8 (feature C).
import type { PoolClient } from 'pg';
import type { IngestEvent } from '../routes/events';

export async function auditSamples(
  _c: PoolClient,
  _samples: Array<{ envId: number; event: Extract<IngestEvent, { type: 'eval_sample' }> }>,
): Promise<void> {}
