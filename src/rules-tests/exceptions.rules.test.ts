// SPDX-License-Identifier: MIT
//
// exceptions rules — el ROL que aprueba debe ser el CLAIM del token.
//
// Path: projects/{projectId}/exceptions/{exceptionId}
//   (src/services/exceptions/exceptionStore.ts → createProjectScopedStore →
//   `projects/${projectId}/${collectionName}`; the explicit
//   `match /exceptions/{exceptionId}` block nested under
//   `match /projects/{projectId}` is the only create/update grant — the
//   generic `match /{subCollection}/{docId}` block grants READ only).
//
// Antes del 2026-11-30 la regla fijaba solo el DECLARANTE
// (`incoming().approvedByUid == request.auth.uid`): cualquier miembro del
// proyecto podía crear una excepción de seguridad declarando CUALQUIER rol
// aprobador. La página incluso lo tenía hardcodeado
// (`approvedByRole: 'supervisor'`). Ahora el rol se ata al claim del token
// (`request.auth.token.role`), que lo asigna el server
// (src/server/routes/admin.ts → setCustomUserClaims) y el cliente no puede
// forjar.
//
// F1 fail-closed harness + authenticatedContext (NEVER the Admin SDK in an
// assertion). withSecurityRulesDisabled only seeds the project membership.

import { afterAll, beforeAll, beforeEach, describe, it } from 'vitest';
import {
  assertFails,
  assertSucceeds,
  type RulesTestEnvironment,
} from '@firebase/rules-unit-testing';
import { doc, setDoc, updateDoc } from 'firebase/firestore';
import { createRulesTestEnv, verifiedToken } from './_harness';

const PID = 'proj-exc';
const WORKER = 'worker-exc-1';
const SUP = 'sup-exc-1';
const OTHER = 'other-exc-1';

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

beforeEach(async () => {
  const env = requireEnv();
  await env.clearFirestore();
  await env.withSecurityRulesDisabled(async (ctx) => {
    const db = ctx.firestore();
    await setDoc(doc(db, 'projects', PID), {
      name: 'Exceptions Test Project',
      members: [WORKER, SUP, OTHER],
      status: 'active',
      createdAt: '2026-11-30T00:00:00Z',
      createdBy: SUP,
      tenantId: 't-exc',
    });
  });
});

type CtxDb = ReturnType<
  ReturnType<RulesTestEnvironment['authenticatedContext']>['firestore']
>;
function excRef(ctxDb: CtxDb, id: string) {
  return doc(
    ctxDb as unknown as Parameters<typeof doc>[0],
    'projects',
    PID,
    'exceptions',
    id,
  );
}
function authed(uid: string, role: string) {
  return requireEnv()
    .authenticatedContext(
      uid,
      verifiedToken(role, `${uid}@example.com`, { tenantId: 't-exc' }),
    )
    .firestore();
}

const record = (
  approvedByUid: string,
  approvedByRole: string,
  over: Record<string, unknown> = {},
) => ({
  id: 'exc-1',
  projectId: PID,
  domain: 'training_gap',
  subjectRef: { kind: 'WORKER', id: OTHER },
  reason: 'Control en transicion; se mitiga con charla de inicio de turno.',
  alternativeMitigation: 'Charla de 10 minutos antes del inicio de faena.',
  approvedByUid,
  approvedByRole,
  approvedAt: '2026-11-30T12:00:00.000Z',
  durationHours: 24,
  validUntil: '2026-12-01T12:00:00.000Z',
  status: 'active',
  ...over,
});

describe('exceptions — el rol aprobador es el del token', () => {
  it('NIEGA que un miembro declare un rol que NO es el suyo', async () => {
    // El ataque que cierra este hole: un worker declarando que aprueba un
    // supervisor. Antes de la regla, esto se permitia.
    const db = authed(WORKER, 'worker');
    await assertFails(setDoc(excRef(db, 'exc-1'), record(WORKER, 'supervisor')));
  });

  it('PERMITE que un miembro declare SU propio rol', async () => {
    const db = authed(WORKER, 'worker');
    await assertSucceeds(setDoc(excRef(db, 'exc-1'), record(WORKER, 'worker')));
  });

  it('PERMITE que un supervisor declare SU rol', async () => {
    const db = authed(SUP, 'supervisor');
    await assertSucceeds(setDoc(excRef(db, 'exc-1'), record(SUP, 'supervisor')));
  });

  it('NIEGA que el rol declarado difiera del claim, en cualquier direccion', async () => {
    const db = authed(SUP, 'supervisor');
    await assertFails(setDoc(excRef(db, 'exc-1'), record(SUP, 'worker')));
  });

  it('NIEGA si el declarante no es quien escribe', async () => {
    const db = authed(WORKER, 'worker');
    await assertFails(setDoc(excRef(db, 'exc-1'), record(OTHER, 'worker')));
  });

  it('NIEGA cambiar el rol aprobador en un update', async () => {
    const db = authed(SUP, 'supervisor');
    await assertSucceeds(setDoc(excRef(db, 'exc-1'), record(SUP, 'supervisor')));
    await assertFails(updateDoc(excRef(db, 'exc-1'), { approvedByRole: 'admin' }));
  });

  it('PERMITE un update que conserva el rol y el declarante', async () => {
    const db = authed(SUP, 'supervisor');
    await assertSucceeds(setDoc(excRef(db, 'exc-1'), record(SUP, 'supervisor')));
    await assertSucceeds(updateDoc(excRef(db, 'exc-1'), { status: 'revoked' }));
  });

  it('NIEGA a un NO-miembro del proyecto', async () => {
    const db = authed('outsider-exc-1', 'worker');
    await assertFails(setDoc(excRef(db, 'exc-1'), record('outsider-exc-1', 'worker')));
  });
});
