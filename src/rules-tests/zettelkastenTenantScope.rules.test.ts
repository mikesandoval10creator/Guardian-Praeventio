// SPDX-License-Identifier: MIT
//
// PR 0A — `tenants/{tid}/zettelkasten_nodes` rules (P0 de seguridad).
//
// El catchall `match /tenants/{tenantId}/{subcoll}/{docId}` daba lectura a
// CUALQUIER miembro del tenant. `zettelkasten_nodes` no estaba en su lista de
// exclusión y no existía matcher hermano: un miembro del proyecto A podía leer
// el post-mortem de un incidente del proyecto B del mismo tenant, con
// `workerUid`, `severity` y `rootCausePreview` (PII del trabajador).
//
// Este suite fija: (1) el guard DUAL del projectId (raíz O metadata.projectId,
// porque el post-mortem lo guarda solo en metadata), (2) que el {tenantId} de
// la ruta esté amarrado al dueño del proyecto, (3) que zettelkasten_edges y
// audit_log queden fail-closed, y (4) que el cliente no pueda escribir.
//
// Fail-closed F1 harness (real emulator; cannot be skipped).

import { afterAll, beforeAll, beforeEach, describe, it } from 'vitest';
import {
  assertFails,
  assertSucceeds,
  type RulesTestEnvironment,
} from '@firebase/rules-unit-testing';
import { doc, getDoc, setDoc, deleteDoc } from 'firebase/firestore';
import { createRulesTestEnv, verifiedToken } from './_harness';

const TID = 'tenant-zk-1';
const OTHER_TID = 'tenant-zk-2';
const P1 = 'proj-zk-1';
const P2 = 'proj-zk-2';
const MEMBER_1 = 'zk-member-1';
const MEMBER_2 = 'zk-member-2';
const OUTSIDER = 'zk-outsider-9';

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

/** Un nodo con el projectId EN LA RAÍZ (shape nuevo). */
const nodeRootPid = {
  projectId: P1,
  type: 'lesson-learned',
  title: 'Uso de arnés en altura',
};

/** Un nodo con el projectId SOLO en metadata (shape del post-mortem). */
const nodeMetaPid = {
  type: 'incident_postmortem',
  title: 'Caída de escalera',
  metadata: {
    projectId: P1,
    incidentId: 'inc-1',
    workerUid: 'worker-7',
    severity: 'grave',
    rootCausePreview: 'escalera sin fijación',
  },
};

type CtxDb = ReturnType<
  ReturnType<RulesTestEnvironment['authenticatedContext']>['firestore']
>;

function ref(db: CtxDb, path: string) {
  return doc(db as unknown as Parameters<typeof doc>[0], path);
}

function anonDb(): CtxDb {
  return requireEnv().unauthenticatedContext().firestore();
}

function authed(uid: string, tid = TID, role = 'worker'): CtxDb {
  return requireEnv()
    .authenticatedContext(uid, verifiedToken(role, 'user@example.com', { tenantId: tid }))
    .firestore();
}

beforeEach(async () => {
  const env = requireEnv();
  await env.clearFirestore();
  await env.withSecurityRulesDisabled(async (ctx) => {
    const db = ctx.firestore();
    // Los dos proyectos viven en el MISMO tenant — es el caso que filtraba.
    await setDoc(doc(db, 'projects', P1), {
      name: 'Proyecto A',
      tenantId: TID,
      members: [MEMBER_1],
      status: 'active',
      createdAt: '2026-06-01T00:00:00Z',
      createdBy: MEMBER_1,
    });
    await setDoc(doc(db, 'projects', P2), {
      name: 'Proyecto B',
      tenantId: TID,
      members: [MEMBER_2],
      status: 'active',
      createdAt: '2026-06-01T00:00:00Z',
      createdBy: MEMBER_2,
    });
    // nodo del proyecto A (raíz) y del proyecto B (solo metadata)
    await setDoc(doc(db, 'tenants', TID, 'zettelkasten_nodes', 'n-root-p1'), nodeRootPid);
    await setDoc(doc(db, 'tenants', TID, 'zettelkasten_nodes', 'n-meta-p1'), nodeMetaPid);
    await setDoc(doc(db, 'tenants', TID, 'zettelkasten_nodes', 'n-meta-p2'), {
      type: 'incident_postmortem',
      title: 'Post-mortem del proyecto B',
      metadata: {
        projectId: P2,
        incidentId: 'inc-2',
        workerUid: 'worker-8',
        severity: 'leve',
        rootCausePreview: 'root cause del proyecto B',
      },
    });
    // una arista y una entrada de audit log
    await setDoc(doc(db, 'tenants', TID, 'zettelkasten_edges', 'e-1'), {
      projectId: P1,
      fromId: 'n-root-p1',
      toId: 'n-meta-p1',
      edgeKind: 'relates_to',
    });
    await setDoc(doc(db, 'tenants', TID, 'audit_log', 'a-1'), {
      projectId: P1,
      action: 'node_created',
      at: '2026-06-01T00:00:00Z',
    });
  });
});

describe('PR 0A — tenants/{tid}/zettelkasten_nodes scope', () => {
  it('el miembro del proyecto A NO puede leer el nodo del proyecto B (mismo tenant, cross-project)', async () => {
    await assertFails(getDoc(ref(authed(MEMBER_1), `tenants/${TID}/zettelkasten_nodes/n-meta-p2`)));
  });

  it('el miembro del proyecto A SÍ lee su nodo con projectId en la raíz', async () => {
    await assertSucceeds(getDoc(ref(authed(MEMBER_1), `tenants/${TID}/zettelkasten_nodes/n-root-p1`)));
  });

  it('el miembro del proyecto A SÍ lee su nodo con projectId SOLO en metadata (guard dual)', async () => {
    await assertSucceeds(getDoc(ref(authed(MEMBER_1), `tenants/${TID}/zettelkasten_nodes/n-meta-p1`)));
  });

  it('el miembro del proyecto B SÍ lee su propio nodo', async () => {
    await assertSucceeds(getDoc(ref(authed(MEMBER_2), `tenants/${TID}/zettelkasten_nodes/n-meta-p2`)));
  });

  it('un outsider del proyecto NO puede leer un nodo ni siendo miembro del tenant', async () => {
    await assertFails(getDoc(ref(authed(OUTSIDER), `tenants/${TID}/zettelkasten_nodes/n-root-p1`)));
  });

  it('un anónimo NO puede leer un nodo', async () => {
    await assertFails(getDoc(ref(anonDb(), `tenants/${TID}/zettelkasten_nodes/n-root-p1`)));
  });

  it('un nodo bajo OTRO tenant que referencia un projectId ajeno NO es legible', async () => {
    // El miembro del proyecto A tiene el claim del tenant TID, no del OTHER_TID.
    await assertFails(
      getDoc(ref(authed(MEMBER_1, OTHER_TID), `tenants/${OTHER_TID}/zettelkasten_nodes/n-root-p1`)),
    );
  });

  it('el cliente NO puede crear, actualizar ni borrar un nodo (server-only)', async () => {
    await assertFails(
      setDoc(ref(authed(MEMBER_1), `tenants/${TID}/zettelkasten_nodes/n-new`), {
        projectId: P1,
        type: 'lesson-learned',
        title: 'forjado',
      }),
    );
    await assertFails(
      setDoc(
        ref(authed(MEMBER_1), `tenants/${TID}/zettelkasten_nodes/n-root-p1`),
        { ...nodeRootPid, title: 'editado' },
      ),
    );
    await assertFails(
      deleteDoc(ref(authed(MEMBER_1), `tenants/${TID}/zettelkasten_nodes/n-root-p1`)),
    );
  });

  it('zettelkasten_edges y audit_log son fail-closed para el cliente', async () => {
    await assertFails(getDoc(ref(authed(MEMBER_1), `tenants/${TID}/zettelkasten_edges/e-1`)));
    await assertFails(getDoc(ref(authed(MEMBER_1), `tenants/${TID}/audit_log/a-1`)));
    await assertFails(
      setDoc(ref(authed(MEMBER_1), `tenants/${TID}/zettelkasten_edges/e-new`), {
        projectId: P1,
        fromId: 'a',
        toId: 'b',
        edgeKind: 'relates_to',
      }),
    );
  });
});
