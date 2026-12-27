// SPDX-License-Identifier: MIT
//
// Tests for `checkExpiredPpe` — Sprint 28 H26.
//
// Mirrors the Firestore fake pattern used by checkOverdueMaintenance.test.ts:
// minimal in-memory shape that supports collection→doc→collection→get/update,
// `where('status','==',...)` filtering, and `.add()` capturing.
//
// Phase 5 arista A3 (2026-06) — the job now also closes the loop by creating
// a corrective-action finding in `projects/{pid}/findings` with a
// DETERMINISTIC id (`epp-expiry_{assignmentId}`), so expiry → hallazgo no
// longer depends on a human remembering the push notification.

import { describe, it, expect, vi, beforeEach } from 'vitest';
import { checkExpiredPpe } from './checkExpiredPpe';

// Fase 3 (2026-12-27) — el job ahora emite `epp-replacement-due` al ZK via
// serverWriteNodes. Sin este mock los tests intentarían escribir con el
// firebase-admin real (no inicializado). El default resuelve; se sobreescribe
// por test con mockResolvedValueOnce / mockRejectedValueOnce.
const serverWriteNodesMock = vi.hoisted(() => vi.fn());
vi.mock('../services/serverZkNodeWriter.js', () => ({
  serverWriteNodes: serverWriteNodesMock,
}));

interface AssignmentSeed {
  id: string;
  data: {
    workerId?: string;
    workerName?: string;
    eppItemId?: string;
    eppItemName?: string;
    expiresAt?: string | null;
    status?: string;
    criticality?: string;
  };
}

interface FindingSeed {
  id: string;
  data: Record<string, unknown>;
}

interface ProjectSeed {
  id: string;
  assignments: AssignmentSeed[];
  /** Pre-existing findings (replay-after-crash scenarios). */
  findings?: FindingSeed[];
}

function makeFakeDb(projects: ProjectSeed[]) {
  const auditAdded: any[] = [];
  const notificationsAdded: Array<{ projectId: string; data: any }> = [];
  const assignmentUpdates: Array<{
    projectId: string;
    assignmentId: string;
    patch: any;
  }> = [];
  const findingsSet: Array<{ projectId: string; id: string; data: any }> = [];

  const db: any = {
    collection(name: string) {
      if (name === 'projects') {
        let projectLimit = projects.length;
        let projectCursor: string | null = null;
        return {
          orderBy() {
            return this;
          },
          startAfter(doc: { id: string }) {
            projectCursor = doc.id;
            return this;
          },
          limit(value: number) {
            projectLimit = value;
            return this;
          },
          get: async () => ({
            docs: projects
              .slice()
              .sort((a, b) => a.id.localeCompare(b.id))
              .filter((p) => !projectCursor || p.id > projectCursor)
              .slice(0, projectLimit)
              .map((p) => ({
              id: p.id,
              data: () => ({}),
              })),
          }),
          doc(projectId: string) {
            const proj = projects.find((p) => p.id === projectId);
            return {
              collection(sub: string) {
                if (sub === 'epp_assignments') {
                  let statusFilter: string | null = null;
                  let assignmentLimit = (proj?.assignments ?? []).length;
                  let assignmentCursor: string | null = null;
                  const builder: any = {
                    where(_field: string, _op: string, value: string) {
                      statusFilter = value;
                      return builder;
                    },
                    orderBy() {
                      return builder;
                    },
                    startAfter(doc: { id: string }) {
                      assignmentCursor = doc.id;
                      return builder;
                    },
                    limit(value: number) {
                      assignmentLimit = value;
                      return builder;
                    },
                    get: async () => {
                      const docs = (proj?.assignments ?? [])
                        .slice()
                        .sort((a, b) => a.id.localeCompare(b.id))
                        .filter((a) =>
                          statusFilter === null
                            ? true
                            : a.data.status === statusFilter,
                        )
                        .filter((a) => !assignmentCursor || a.id > assignmentCursor)
                        .slice(0, assignmentLimit)
                        .map((a) => ({
                          id: a.id,
                          data: () => a.data,
                          ref: {
                            update: vi.fn(async (patch: any) => {
                              assignmentUpdates.push({
                                projectId: proj!.id,
                                assignmentId: a.id,
                                patch,
                              });
                              Object.assign(a.data, patch);
                            }),
                          },
                        }));
                      return { docs };
                    },
                  };
                  return builder;
                }
                if (sub === 'notifications') {
                  return {
                    add: async (data: any) => {
                      notificationsAdded.push({ projectId, data });
                      return { id: 'notif_' + notificationsAdded.length };
                    },
                  };
                }
                if (sub === 'findings') {
                  return {
                    doc(findingId: string) {
                      return {
                        get: async () => {
                          const seeded = (proj?.findings ?? []).some(
                            (f) => f.id === findingId,
                          );
                          const written = findingsSet.some(
                            (f) =>
                              f.projectId === projectId && f.id === findingId,
                          );
                          return { exists: seeded || written };
                        },
                        set: async (data: any) => {
                          findingsSet.push({ projectId, id: findingId, data });
                        },
                      };
                    },
                  };
                }
                throw new Error(`unexpected sub-collection ${sub}`);
              },
            };
          },
        };
      }
      if (name === 'audit_logs') {
        return {
          add: async (data: any) => {
            auditAdded.push(data);
            return { id: 'audit_' + auditAdded.length };
          },
        };
      }
      throw new Error(`unexpected collection ${name}`);
    },
  };

  return { db, auditAdded, notificationsAdded, assignmentUpdates, findingsSet };
}

describe('checkExpiredPpe', () => {
  const NOW = new Date('2026-05-05T12:00:00Z');

  it('returns zeros when no projects exist', async () => {
    const { db } = makeFakeDb([]);
    const result = await checkExpiredPpe({
      getDb: () => db as any,
      getMessaging: () => ({} as any),
      now: () => NOW,
    });
    expect(result).toEqual({
      scanned: 0,
      expired: 0,
      notified: 0,
      findingsCreated: 0,
    });
  });

  it('flips an expired active assignment to expired and emits audit + notification', async () => {
    const { db, auditAdded, notificationsAdded, assignmentUpdates } =
      makeFakeDb([
        {
          id: 'p1',
          assignments: [
            {
              id: 'a1',
              data: {
                workerId: 'w1',
                workerName: 'Alice',
                eppItemId: 'casco',
                eppItemName: 'Casco',
                expiresAt: '2026-04-01T00:00:00Z',
                status: 'active',
              },
            },
          ],
        },
      ]);

    const notify = vi.fn(async () => ({
      notified: 2,
      failed: 0,
      supervisorEmails: ['sup@x.com'],
    }));

    const result = await checkExpiredPpe({
      getDb: () => db as any,
      getMessaging: () => ({} as any),
      notifySupervisors: notify,
      now: () => NOW,
    });

    expect(result).toEqual({
      scanned: 1,
      expired: 1,
      notified: 2,
      findingsCreated: 1,
    });
    expect(assignmentUpdates).toHaveLength(1);
    expect(assignmentUpdates[0].patch.status).toBe('expired');

    expect(auditAdded).toHaveLength(1);
    expect(auditAdded[0]).toMatchObject({
      action: 'ppe.expired',
      module: 'epp',
      projectId: 'p1',
    });

    expect(notificationsAdded).toHaveLength(1);
    expect(notificationsAdded[0]).toMatchObject({
      projectId: 'p1',
      data: { kind: 'ppe.expired', read: false },
    });

    expect(notify).toHaveBeenCalledTimes(1);
    const firstCallArg = (notify.mock.calls as any[])[0]?.[0] as
      | { projectId: string }
      | undefined;
    expect(firstCallArg?.projectId).toBe('p1');
  });

  // ── Phase 5 arista A3: expiry → finding ────────────────────────────────

  it('creates a deterministic open finding for the expired assignment', async () => {
    const { db, findingsSet, auditAdded } = makeFakeDb([
      {
        id: 'p1',
        assignments: [
          {
            id: 'a1',
            data: {
              workerId: 'w1',
              workerName: 'Alice',
              eppItemId: 'casco',
              eppItemName: 'Casco',
              expiresAt: '2026-04-01T00:00:00Z',
              status: 'active',
            },
          },
        ],
      },
    ]);

    const result = await checkExpiredPpe({
      getDb: () => db as any,
      getMessaging: () => ({} as any),
      now: () => NOW,
    });

    expect(result.findingsCreated).toBe(1);
    expect(findingsSet).toHaveLength(1);
    expect(findingsSet[0].projectId).toBe('p1');
    expect(findingsSet[0].id).toBe('epp-expiry_a1');
    expect(findingsSet[0].data).toMatchObject({
      type: 'Condición Subestándar',
      status: 'Abierto',
      priority: 'Alta',
      projectId: 'p1',
      reportedBy: 'sistema',
      assignmentId: 'a1',
      workerId: 'w1',
      eppItemId: 'casco',
      source: 'epp_expiry',
    });
    // es-CL copy: title + description carry item / worker / DD-MM-YYYY date.
    expect(findingsSet[0].data.title).toContain('Casco');
    expect(findingsSet[0].data.description).toContain('Casco');
    expect(findingsSet[0].data.description).toContain('Alice');
    expect(findingsSet[0].data.description).toContain('01-04-2026');
    expect(findingsSet[0].data.createdAt).toBeInstanceOf(Date);
    // Audit row links the finding so the compliance trail is queryable.
    expect(auditAdded[0].details).toMatchObject({
      findingId: 'epp-expiry_a1',
      findingCreated: true,
    });
  });

  it('honors the assignment criticality for the finding priority', async () => {
    const { db, findingsSet } = makeFakeDb([
      {
        id: 'p1',
        assignments: [
          {
            id: 'a1',
            data: {
              workerId: 'w1',
              workerName: 'Alice',
              eppItemName: 'Arnés',
              expiresAt: '2026-04-01T00:00:00Z',
              status: 'active',
              criticality: 'Crítica',
            },
          },
        ],
      },
    ]);

    await checkExpiredPpe({
      getDb: () => db as any,
      getMessaging: () => ({} as any),
      now: () => NOW,
    });

    expect(findingsSet).toHaveLength(1);
    expect(findingsSet[0].data.priority).toBe('Crítica');
  });

  it('does not duplicate the finding on a crash-replay (finding exists, assignment still active)', async () => {
    const { db, findingsSet, assignmentUpdates, auditAdded } = makeFakeDb([
      {
        id: 'p1',
        assignments: [
          {
            id: 'a1',
            data: {
              workerId: 'w1',
              workerName: 'Alice',
              eppItemName: 'Casco',
              expiresAt: '2026-04-01T00:00:00Z',
              status: 'active',
            },
          },
        ],
        findings: [{ id: 'epp-expiry_a1', data: { status: 'Cerrado' } }],
      },
    ]);

    const result = await checkExpiredPpe({
      getDb: () => db as any,
      getMessaging: () => ({} as any),
      now: () => NOW,
    });

    // No second finding (and the pre-existing one is NOT clobbered) …
    expect(result.findingsCreated).toBe(0);
    expect(findingsSet).toHaveLength(0);
    // … but the assignment is still reaped + audited.
    expect(assignmentUpdates).toHaveLength(1);
    expect(auditAdded).toHaveLength(1);
    expect(auditAdded[0].details).toMatchObject({ findingCreated: false });
  });

  it('a second run does not duplicate findings (status flip is the gate)', async () => {
    const { db, findingsSet, auditAdded } = makeFakeDb([
      {
        id: 'p1',
        assignments: [
          {
            id: 'a1',
            data: {
              workerId: 'w1',
              workerName: 'Alice',
              eppItemName: 'Casco',
              expiresAt: '2026-04-01T00:00:00Z',
              status: 'active',
            },
          },
        ],
      },
    ]);

    const opts = {
      getDb: () => db as any,
      getMessaging: () => ({} as any),
      now: () => NOW,
    };
    const first = await checkExpiredPpe(opts);
    const second = await checkExpiredPpe(opts);

    expect(first.findingsCreated).toBe(1);
    expect(second).toEqual({
      scanned: 0,
      expired: 0,
      notified: 0,
      findingsCreated: 0,
    });
    expect(findingsSet).toHaveLength(1);
    expect(auditAdded).toHaveLength(1);
  });

  it('skips assignments whose expiresAt is still in the future', async () => {
    const { db, auditAdded, assignmentUpdates, findingsSet } = makeFakeDb([
      {
        id: 'p1',
        assignments: [
          {
            id: 'a-future',
            data: {
              workerId: 'w1',
              eppItemName: 'Casco',
              expiresAt: '2027-01-01T00:00:00Z',
              status: 'active',
            },
          },
        ],
      },
    ]);

    const result = await checkExpiredPpe({
      getDb: () => db as any,
      getMessaging: () => ({} as any),
      now: () => NOW,
    });

    expect(result).toEqual({
      scanned: 1,
      expired: 0,
      notified: 0,
      findingsCreated: 0,
    });
    expect(assignmentUpdates).toHaveLength(0);
    expect(auditAdded).toHaveLength(0);
    expect(findingsSet).toHaveLength(0);
  });

  it('ignores active assignments missing expiresAt entirely', async () => {
    const { db, auditAdded, assignmentUpdates, findingsSet } = makeFakeDb([
      {
        id: 'p1',
        assignments: [
          {
            id: 'a-noexp',
            data: {
              workerId: 'w1',
              eppItemName: 'Guantes',
              expiresAt: null,
              status: 'active',
            },
          },
        ],
      },
    ]);

    const result = await checkExpiredPpe({
      getDb: () => db as any,
      getMessaging: () => ({} as any),
      now: () => NOW,
    });

    expect(result).toEqual({
      scanned: 1,
      expired: 0,
      notified: 0,
      findingsCreated: 0,
    });
    expect(assignmentUpdates).toHaveLength(0);
    expect(auditAdded).toHaveLength(0);
    expect(findingsSet).toHaveLength(0);
  });

  it('does not abort the scan when supervisor notification throws', async () => {
    const { db, auditAdded, assignmentUpdates } = makeFakeDb([
      {
        id: 'p1',
        assignments: [
          {
            id: 'a1',
            data: {
              workerId: 'w1',
              eppItemName: 'Casco',
              expiresAt: '2026-04-01T00:00:00Z',
              status: 'active',
            },
          },
          {
            id: 'a2',
            data: {
              workerId: 'w2',
              eppItemName: 'Guantes',
              expiresAt: '2026-04-02T00:00:00Z',
              status: 'active',
            },
          },
        ],
      },
    ]);

    const notify = vi.fn(async () => {
      throw new Error('FCM down');
    });

    const result = await checkExpiredPpe({
      getDb: () => db as any,
      getMessaging: () => ({} as any),
      notifySupervisors: notify,
      now: () => NOW,
    });

    // Both assignments still flipped + audited despite FCM error.
    expect(result.scanned).toBe(2);
    expect(result.expired).toBe(2);
    expect(result.notified).toBe(0);
    expect(result.findingsCreated).toBe(2);
    expect(assignmentUpdates).toHaveLength(2);
    expect(auditAdded).toHaveLength(2);
  });

  it('paginates beyond 100 projects without skipping expirations', async () => {
    const projects = Array.from({ length: 101 }, (_, i) => ({
      id: `project-${String(i).padStart(3, '0')}`,
      assignments: [{
        id: `assignment-${String(i).padStart(3, '0')}`,
        data: {
          workerId: `worker-${i}`,
          eppItemName: 'Casco',
          expiresAt: '2026-04-01T00:00:00Z',
          status: 'active',
        },
      }],
    }));
    const { db, assignmentUpdates, findingsSet } = makeFakeDb(projects);

    const result = await checkExpiredPpe({
      getDb: () => db as any,
      getMessaging: () => ({} as any),
      now: () => NOW,
      projectLimit: 100,
    });

    expect(result.scanned).toBe(101);
    expect(result.expired).toBe(101);
    expect(assignmentUpdates).toHaveLength(101);
    expect(findingsSet).toHaveLength(101);
  });

  it('paginates beyond 200 assignments in one project without duplicate processing', async () => {
    const assignments = Array.from({ length: 201 }, (_, i) => ({
      id: `assignment-${String(i).padStart(3, '0')}`,
      data: {
        workerId: `worker-${i}`,
        eppItemName: 'Guantes',
        expiresAt: '2026-04-01T00:00:00Z',
        status: 'active',
      },
    }));
    const { db, assignmentUpdates, findingsSet } = makeFakeDb([
      { id: 'project-001', assignments },
    ]);

    const result = await checkExpiredPpe({
      getDb: () => db as any,
      getMessaging: () => ({} as any),
      now: () => NOW,
      assignmentLimit: 200,
    });

    expect(result.scanned).toBe(201);
    expect(result.expired).toBe(201);
    expect(new Set(assignmentUpdates.map((u) => u.assignmentId)).size).toBe(201);
    expect(findingsSet).toHaveLength(201);
  });
});

// ── Fase 3 (2026-12-27) — emisión al grafo (epp-replacement-due) ─────────────
// El job escribe el nodo al Zettelkasten tras el flip a `expired`. Best-effort:
// el assignment y el finding ya quedaron hechos, así que un fallo del grafo no
// revierte nada ni bloquea el audit.
describe('checkExpiredPpe — emisión al grafo', () => {
  const NOW = new Date('2026-05-05T12:00:00Z');

  beforeEach(() => {
    serverWriteNodesMock.mockReset();
    serverWriteNodesMock.mockResolvedValue({ ok: true, ids: ['n-1'], queued: 0 });
  });

  it('emite epp-replacement-due con el projectId y actor de sistema', async () => {
    const { db } = makeFakeDb([
      {
        id: 'p-zk',
        assignments: [
          {
            id: 'a-zk',
            data: {
              workerId: 'w1',
              workerName: 'Alice',
              eppItemId: 'casco',
              eppItemName: 'Casco',
              expiresAt: '2026-04-01T00:00:00Z',
              status: 'active',
              criticality: 'critical',
            },
          },
        ],
      },
    ]);

    const result = await checkExpiredPpe({
      getDb: () => db as any,
      getMessaging: () => ({} as any),
      now: () => NOW,
    });

    expect(result.expired).toBe(1);
    expect(serverWriteNodesMock).toHaveBeenCalledOnce();
    const [nodes, ctx, actor] = serverWriteNodesMock.mock.calls[0];
    expect(ctx).toEqual({ projectId: 'p-zk' });
    expect(actor).toEqual({ createdBy: 'system', createdByEmail: null });
    expect(nodes).toHaveLength(1);
    expect(nodes[0]).toMatchObject({
      type: 'epp-replacement-due',
      severity: 'high',
      metadata: expect.objectContaining({
        assignmentId: 'a-zk',
        workerId: 'w1',
        eppItemId: 'casco',
        eppItemName: 'Casco',
        expiresAt: '2026-04-01T00:00:00Z',
      }),
    });
    expect(nodes[0].connections).toEqual([]);
    expect(nodes[0].title).toContain('Casco');
  });

  it('si la escritura al grafo falla, el assignment igual queda expired (best-effort)', async () => {
    serverWriteNodesMock.mockRejectedValue(new Error('zk down'));
    const { db, auditAdded, findingsSet, assignmentUpdates } = makeFakeDb([
      {
        id: 'p-zk2',
        assignments: [
          {
            id: 'a-zk2',
            data: {
              workerId: 'w2',
              eppItemName: 'Guantes',
              expiresAt: '2026-04-01T00:00:00Z',
              status: 'active',
            },
          },
        ],
      },
    ]);

    const result = await checkExpiredPpe({
      getDb: () => db as any,
      getMessaging: () => ({} as any),
      now: () => NOW,
    });

    // El reapeo NO se rompe por el grafo.
    expect(result.expired).toBe(1);
    expect(assignmentUpdates).toHaveLength(1);
    expect(assignmentUpdates[0].patch.status).toBe('expired');
    expect(findingsSet).toHaveLength(1);
    expect(auditAdded).toHaveLength(1);
    expect(auditAdded[0].action).toBe('ppe.expired');
  });

  it('un assignment NO vencido no emite nada al grafo', async () => {
    const { db } = makeFakeDb([
      {
        id: 'p-zk3',
        assignments: [
          {
            id: 'a-zk3',
            data: {
              workerId: 'w3',
              eppItemName: 'Arnés',
              expiresAt: '2027-01-01T00:00:00Z',
              status: 'active',
            },
          },
        ],
      },
    ]);

    const result = await checkExpiredPpe({
      getDb: () => db as any,
      getMessaging: () => ({} as any),
      now: () => NOW,
    });

    expect(result.expired).toBe(0);
    expect(serverWriteNodesMock).not.toHaveBeenCalled();
  });
});
