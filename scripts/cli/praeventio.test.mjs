import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  isAllowedDevProject,
  assertNonProductionProject,
  cmdSeedTenant,
  cmdFlushCache,
  cmdSimulateEmergency,
  cmdGrantTier,
} from './praeventio.mjs';

function makeFakeDb() {
  const writes = [];
  const deletes = [];
  const audits = [];
  const cacheDocs = [
    { id: 'c1', ref: { path: 'ai_cache/c1' } },
    { id: 'c2', ref: { path: 'ai_cache/c2' } },
  ];

  const db = {
    collection(name) {
      if (name === 'audit_logs') {
        return {
          async add(data) {
            audits.push(data);
            return { id: `audit-${audits.length}` };
          },
        };
      }
      if (name.endsWith('_cache')) {
        return {
          limit() {
            return {
              async get() {
                return { empty: cacheDocs.length === 0, size: cacheDocs.length, docs: cacheDocs };
              },
            };
          },
        };
      }
      return {
        doc(id) {
          return {
            async set(data, opts) {
              writes.push({ path: `${name}/${id}`, data, opts });
            },
            collection(sub) {
              return {
                doc(subId) {
                  return {
                    async set(data, opts) {
                      writes.push({ path: `${name}/${id}/${sub}/${subId}`, data, opts });
                    },
                  };
                },
              };
            },
          };
        },
        async add(data) {
          writes.push({ path: `${name}/<auto>`, data });
          return { id: `auto-${writes.length}` };
        },
      };
    },
    batch() {
      const ops = [];
      return {
        set(ref, data, opts) {
          ops.push(() => writes.push({ path: ref?.path ?? 'batch-set', data, opts }));
        },
        delete(ref) {
          ops.push(() => deletes.push(ref?.path ?? 'batch-delete'));
        },
        async commit() {
          for (const op of ops) op();
        },
      };
    },
  };

  const fakeAdmin = {
    firestore: Object.assign(() => db, {
      FieldValue: { serverTimestamp: () => 'SERVER_TS' },
    }),
  };

  return { fakeAdmin, writes, deletes, audits };
}

function makeDeps(fakeAdmin, env = { GOOGLE_CLOUD_PROJECT: 'praeventio-dev' }) {
  const logs = [];
  const errors = [];
  return {
    deps: {
      loadAdmin: async () => fakeAdmin,
      env,
      log: (...a) => logs.push(a.join(' ')),
      error: (...a) => errors.push(a.join(' ')),
    },
    logs,
    errors,
  };
}

describe('praeventio CLI hardening (A3-a)', () => {
  it('allows explicit dev/staging projects and emulator; rejects production fail-closed', () => {
    assert.equal(isAllowedDevProject('praeventio-dev', {}), true);
    assert.equal(isAllowedDevProject('praeventio-staging', {}), true);
    assert.equal(isAllowedDevProject('guardian-praeventio', { FIRESTORE_EMULATOR_HOST: '127.0.0.1:8080' }), true);

    for (const prodId of ['guardian-praeventio', 'praeventio-prod', 'my-prod-app', 'praeventio-dev-prod', '']) {
      assert.equal(isAllowedDevProject(prodId, {}), false, `expected ${prodId} to be rejected`);
      assert.throws(() => assertNonProductionProject(prodId, {}), /Refusing to run/);
    }
  });

  it('rejects dev flush-cache, seed-tenant, and simulate-emergency on production projects', async () => {
    const { fakeAdmin, writes, deletes } = makeFakeDb();
    const { deps } = makeDeps(fakeAdmin, { GOOGLE_CLOUD_PROJECT: 'praeventio-prod' });

    await assert.rejects(() => cmdFlushCache({ _: ['dev', 'flush-cache', 'all'], flags: { confirm: 'true' } }, deps), /Refusing to run/);
    await assert.rejects(() => cmdSeedTenant({ _: ['dev', 'seed-tenant', 't1'], flags: {} }, deps), /Refusing to run/);
    await assert.rejects(() => cmdSimulateEmergency({ _: ['dev', 'simulate-emergency', 'sos'], flags: { project: 'p1' } }, deps), /Refusing to run/);
    assert.equal(writes.length, 0);
    assert.equal(deletes.length, 0);
  });

  it('blocks dev flush-cache all without --confirm (0 deletes)', async () => {
    const { fakeAdmin, deletes, audits } = makeFakeDb();
    const { deps } = makeDeps(fakeAdmin);

    await assert.rejects(() => cmdFlushCache({ _: ['dev', 'flush-cache', 'all'], flags: {} }, deps), /--confirm/);
    assert.equal(deletes.length, 0);
    assert.equal(audits.length, 0);
  });

  it('blocks admin grant-tier without --confirm (0 writes)', async () => {
    const { fakeAdmin, writes, audits } = makeFakeDb();
    const { deps } = makeDeps(fakeAdmin, { GOOGLE_CLOUD_PROJECT: 'guardian-praeventio' });

    await assert.rejects(() => cmdGrantTier({ _: ['admin', 'grant-tier', 'cust-1', 'diamond'], flags: {} }, deps), /--confirm/);
    assert.equal(writes.length, 0);
    assert.equal(audits.length, 0);
  });

  it('--dry-run performs zero writes/deletes and logs planned actions', async () => {
    const { fakeAdmin, writes, deletes, audits } = makeFakeDb();
    const { deps, logs } = makeDeps(fakeAdmin);

    await cmdFlushCache({ _: ['dev', 'flush-cache', 'ai'], flags: { 'dry-run': 'true' } }, deps);
    await cmdGrantTier({ _: ['admin', 'grant-tier', 'cust-1', 'gold'], flags: { 'dry-run': 'true' } }, deps);

    assert.equal(writes.length, 0);
    assert.equal(deletes.length, 0);
    assert.equal(audits.length, 0);
    assert.ok(logs.some((l) => l.includes('[dry-run]') && l.includes('ai_cache')));
    assert.ok(logs.some((l) => l.includes('[dry-run]') && l.includes('cust-1')));
  });

  it('dev flush-cache ai --confirm deletes cache docs AND writes audit_logs', async () => {
    const { fakeAdmin, deletes, audits } = makeFakeDb();
    const { deps } = makeDeps(fakeAdmin);

    await cmdFlushCache({ _: ['dev', 'flush-cache', 'ai'], flags: { confirm: 'true' } }, deps);
    assert.equal(deletes.length, 2);
    assert.equal(audits.length, 1);
    assert.equal(audits[0].action, 'cli.dev.flush-cache');
  });

  it('admin grant-tier cust-1 gold --confirm updates customer AND writes audit_logs', async () => {
    const { fakeAdmin, writes, audits } = makeFakeDb();
    const { deps } = makeDeps(fakeAdmin, { GOOGLE_CLOUD_PROJECT: 'praeventio-dev' });

    await cmdGrantTier({ _: ['admin', 'grant-tier', 'cust-1', 'gold'], flags: { confirm: 'true' } }, deps);
    assert.equal(writes.length, 1);
    assert.equal(writes[0].path, 'customers/cust-1');
    assert.equal(writes[0].data.tier, 'gold');
    assert.equal(audits.length, 1);
    assert.equal(audits[0].action, 'cli.admin.grant-tier');
  });

  it('dev simulate-emergency writes under projects/{projectId}/emergency_events (NOT root) AND writes audit_logs', async () => {
    const { fakeAdmin, writes, audits } = makeFakeDb();
    const { deps } = makeDeps(fakeAdmin);

    await cmdSimulateEmergency({ _: ['dev', 'simulate-emergency', 'sos'], flags: { project: 'proj-1' } }, deps);
    assert.equal(writes.length, 1);
    assert.ok(writes[0].path.startsWith('projects/proj-1/emergency_events/sim-sos-'));
    assert.equal(audits.length, 1);
    assert.equal(audits[0].action, 'cli.dev.simulate-emergency');
    assert.equal(audits[0].projectId, 'proj-1');
  });
});
