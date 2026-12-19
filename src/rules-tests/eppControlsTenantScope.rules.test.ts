// SPDX-License-Identifier: MIT
//
// P0 [Seguridad] — Cross-tenant write isolation for the project sub-collections
// `epp_items`, `epp_assignments` and `controls` (ticket
// 437aa66d-73fe-81c5-940f-fb884be2dc3c).
//
// Before this fix those three rules read
//   allow write: if isAdmin() || isSupervisor() || isProjectCreator(projectId);
// and `isSupervisor()`/`isAdmin()` are GLOBAL role predicates (token role only,
// no tenant binding), so a supervisor of tenant B could create, update or
// delete records inside any other tenant's project without being a member.
// The rule now scopes the privileged branch to the project's OWNING tenant via
// `isSupervisorOfTenant(projectTenantId(projectId))`, with the creator branch
// preserved (mirroring reconstruction_jobs / locations).
//
// Fail-closed F1 harness (real emulator; a missing emulator REJECTS beforeAll).

import { afterAll, beforeAll, beforeEach, describe, it } from 'vitest';
import {
  assertFails,
  assertSucceeds,
  type RulesTestEnvironment,
} from '@firebase/rules-unit-testing';
import { doc, setDoc, updateDoc, deleteDoc } from 'firebase/firestore';
import { createRulesTestEnv, verifiedToken } from './_harness';

const PID_A = 'proj-tenant-a';
const TENANT_A = 'tenant-a';
const TENANT_B = 'tenant-b';
const CREATOR_A = 'creator-a';
const WORKER_A = 'worker-a';
const SUP_A = 'sup-a';
const SUP_B = 'sup-b';
const MULTI_SUP_A = 'multi-sup-a';
const MULTI_SUP_B = 'multi-sup-b';

const COLLECTIONS = ['epp_items', 'epp_assignments', 'controls'] as const;

let testEnv: RulesTestEnvironment | null = null;

beforeAll(async () => {
  testEnv = await createRulesTestEnv();
});

afterAll(async () => {
  if (testEnv) await testEnv.cleanup();
});

function requireEnv(): RulesTestEnvironment {
  if (!testEnv) throw new Error('testEnv not initialized');
  return testEnv;
}

type CtxDb = ReturnType<
  ReturnType<RulesTestEnvironment['authenticatedContext']>['firestore']
>;

function subDocRef(db: CtxDb, coll: string, docId: string) {
  return doc(
    db as unknown as Parameters<typeof doc>[0],
    'projects',
    PID_A,
    coll,
    docId,
  );
}

function authed(
  uid: string,
  role: string,
  email: string,
  extraClaims: Record<string, unknown> = {},
): CtxDb {
  return requireEnv()
    .authenticatedContext(uid, verifiedToken(role, email, extraClaims))
    .firestore();
}

beforeEach(async () => {
  const env = requireEnv();
  await env.clearFirestore();
  await env.withSecurityRulesDisabled(async (ctx) => {
    const db = ctx.firestore();
    await setDoc(doc(db, 'projects', PID_A), {
      name: 'Faena Tenant A',
      members: [CREATOR_A, WORKER_A, SUP_A, MULTI_SUP_A],
      status: 'active',
      createdAt: '2026-12-01T00:00:00.000Z',
      createdBy: CREATOR_A,
      tenantId: TENANT_A,
    });
    for (const coll of COLLECTIONS) {
      await setDoc(doc(db, 'projects', PID_A, coll, 'existing-1'), {
        name: 'Seeded record',
        updatedAt: '2026-12-01T00:00:00.000Z',
      });
    }
  });
});

describe.each(COLLECTIONS)(
  'projects/{pid}/%s — tenant-scoped writes',
  (coll) => {
    it('DENIES a cross-tenant supervisor (single-tenant claim tenantId=tenant-b)', async () => {
      const supBDb = authed(SUP_B, 'supervisor', 'sup@b.test', {
        tenantId: TENANT_B,
      });
      await assertFails(
        setDoc(subDocRef(supBDb, coll, 'forged-1'), { name: 'Cross-tenant' }),
      );
      await assertFails(
        updateDoc(subDocRef(supBDb, coll, 'existing-1'), { name: 'Tampered' }),
      );
      await assertFails(deleteDoc(subDocRef(supBDb, coll, 'existing-1')));
    });

    it('DENIES a cross-tenant supervisor (multi-tenant claim tenants.tenant-b=supervisor)', async () => {
      const multiSupBDb = authed(MULTI_SUP_B, 'worker', 'multi@b.test', {
        tenants: { [TENANT_B]: 'supervisor' },
      });
      await assertFails(
        setDoc(subDocRef(multiSupBDb, coll, 'forged-2'), { name: 'Cross-tenant' }),
      );
      await assertFails(deleteDoc(subDocRef(multiSupBDb, coll, 'existing-1')));
    });

    it('ALLOWS a same-tenant supervisor (single-tenant claim tenantId=tenant-a)', async () => {
      const supADb = authed(SUP_A, 'supervisor', 'sup@a.test', {
        tenantId: TENANT_A,
      });
      await assertSucceeds(
        setDoc(subDocRef(supADb, coll, 'new-1'), { name: 'Valid A' }),
      );
      await assertSucceeds(
        updateDoc(subDocRef(supADb, coll, 'existing-1'), { name: 'Updated A' }),
      );
      await assertSucceeds(deleteDoc(subDocRef(supADb, coll, 'new-1')));
    });

    it('ALLOWS a same-tenant supervisor (multi-tenant claim tenants.tenant-a=supervisor)', async () => {
      const multiSupADb = authed(MULTI_SUP_A, 'worker', 'multi@a.test', {
        tenants: { [TENANT_A]: 'supervisor' },
      });
      await assertSucceeds(
        setDoc(subDocRef(multiSupADb, coll, 'new-multi'), { name: 'Valid Multi' }),
      );
    });

    it('ALLOWS the project creator (isProjectCreator branch preserved)', async () => {
      const creatorDb = authed(CREATOR_A, 'worker', 'creator@a.test', {
        tenantId: TENANT_A,
      });
      await assertSucceeds(
        setDoc(subDocRef(creatorDb, coll, 'creator-1'), { name: 'By Creator' }),
      );
    });

    it('DENIES a plain worker member', async () => {
      const workerDb = authed(WORKER_A, 'worker', 'worker@a.test', {
        tenantId: TENANT_A,
      });
      await assertFails(
        setDoc(subDocRef(workerDb, coll, 'worker-1'), { name: 'By Worker' }),
      );
      await assertFails(
        updateDoc(subDocRef(workerDb, coll, 'existing-1'), { name: 'By Worker' }),
      );
      await assertFails(deleteDoc(subDocRef(workerDb, coll, 'existing-1')));
    });
  },
);
