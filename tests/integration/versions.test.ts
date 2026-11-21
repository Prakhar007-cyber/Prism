// Phase 1: the immutable version store, rollback, drafts, and the DB-level immutability trigger.
import { afterAll, describe, expect, it } from 'vitest';
import { pool } from '../../src/db';
import { redis } from '../../src/redis';
import { getAtTime, getCurrent, listVersions, publishChanges, rollback } from '../../src/store/versions';
import { approveDraft, createDraft, submitDraft } from '../../src/store/drafts';
import { boolFlag, makeEnv } from '../helpers';

afterAll(async () => {
  await pool.end();
  redis.disconnect();
});

describe('config version store', () => {
  it('numbers versions and never edits old ones', async () => {
    const { envId } = await makeEnv();
    const v2 = await publishChanges(envId, { flags: { a: boolFlag('a', 10) } }, { actor: 't', action: 'publish' });
    const v3 = await publishChanges(envId, { flags: { a: boolFlag('a', 20) } }, { actor: 't', action: 'publish' });
    expect([v2, v3]).toEqual([2, 3]);
    const all = await listVersions(pool, envId);
    expect(all.map((v) => v.version)).toEqual([1, 2, 3]);
    expect(all[1].doc.flags.a.fallthrough).toEqual(boolFlag('a', 10).fallthrough);
  });

  it('database trigger rejects UPDATE and DELETE of published versions', async () => {
    const { envId } = await makeEnv();
    await expect(pool.query(`UPDATE config_versions SET message = 'x' WHERE env_id = $1`, [envId])).rejects.toThrow(
      /immutable/,
    );
    await expect(pool.query(`DELETE FROM config_versions WHERE env_id = $1`, [envId])).rejects.toThrow(/immutable/);
  });

  it('rollback publishes a new version equal to the old document', async () => {
    const { envId } = await makeEnv();
    await publishChanges(envId, { flags: { a: boolFlag('a', 10) } }, { actor: 't', action: 'publish' });
    await publishChanges(envId, { flags: { a: boolFlag('a', 90) } }, { actor: 't', action: 'publish' });
    const v = await rollback(envId, 2, 't');
    const cur = await getCurrent(pool, envId);
    expect(v).toBe(4);
    expect(cur.doc).toEqual((await listVersions(pool, envId))[1].doc);
  });

  it('finds the version in effect at a point in time', async () => {
    const { envId } = await makeEnv();
    await publishChanges(envId, { flags: { a: boolFlag('a', 10) } }, { actor: 't', action: 'publish' });
    const between = new Date();
    await new Promise((r) => setTimeout(r, 20));
    await publishChanges(envId, { flags: { a: boolFlag('a', 50) } }, { actor: 't', action: 'publish' });
    expect((await getAtTime(pool, envId, between)).version).toBe(2);
    expect((await getAtTime(pool, envId, new Date())).version).toBe(3);
  });

  it('rejects invalid documents and prerequisite cycles', async () => {
    const { envId } = await makeEnv();
    const a = boolFlag('a', 50, { prerequisites: [{ flagKey: 'b', variation: 'on' }] });
    const b = boolFlag('b', 50, { prerequisites: [{ flagKey: 'a', variation: 'on' }] });
    await expect(publishChanges(envId, { flags: { a, b } }, { actor: 't', action: 'publish' })).rejects.toThrow(
      /cycle/,
    );
    const bad = boolFlag('c', 50, { offVariation: 'nope' });
    await expect(publishChanges(envId, { flags: { c: bad } }, { actor: 't', action: 'publish' })).rejects.toThrow(
      /unknown variation/,
    );
  });

  it('approval flow: requester cannot self-approve; a second person publishes', async () => {
    const { envId } = await makeEnv({ requiresApproval: true });
    const d = await createDraft(envId, { flags: { a: boolFlag('a', 5) } }, { actor: 'alice' });
    expect((await submitDraft(d.id, 'alice')).status).toBe('pending_approval');
    await expect(approveDraft(d.id, 'alice')).rejects.toThrow(/someone else/);
    const r = await approveDraft(d.id, 'bob');
    expect(r).toEqual({ status: 'published', version: 2 });
  });
});
