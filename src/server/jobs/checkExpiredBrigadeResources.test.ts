// SPDX-License-Identifier: MIT
//
// Tests for `checkExpiredBrigadeResources` — Phase 5 arista A3 (2026-06).
//
// Brigade resources (extintores / DEA / botiquines / …) live in
// `tenants/{tid}/projects/{pid}/emergency_brigade` (docType='resource',
// see routes/emergencyBrigade.ts) and carry an ISO `nextExpirationAt`.
// Before this job nothing reaped them: an expired extinguisher only ever
// surfaced if a human opened the readiness report. The job closes the
// loop the same way checkExpiredPpe does: idempotency marker on the
// resource, deterministic finding in `projects/{pid}/findings`, audit
// row, in-app notification, best-effort supervisor push.

import { describe, it, expect, vi, beforeEach } from 'vitest';
import { checkExpiredBrigadeResources } from './checkExpiredBrigadeResources';

// Fase 3 (2026-12-27) — el job ahora emite `brigade-resource-expired` al ZK via
// serverWriteNodes. Sin este mock los tests intentarian escribir con el
// firebase-admin real (no inicializado).
const serverWriteNodesMock = vi.hoisted(() => vi.fn());
vi.mock('../services/serverZkNodeWriter.js', () => ({
  serverWriteNodes: serverWriteNodesMock,
}));

interface ResourceSeed {
  id: string;
  data: {
    docType?: string;
    kind?: string;
    location?: string;
    nextExpirationAt?: string | null;
    operational?: boolean;
    expiryFindingAt?: string;
  };
}

interface FindingSeed {
  id: string;
  data: Record<string, unknown>;
}

interface ProjectSeed {
  id: string;
  /** tenantId stored on the project doc; absent → job falls back to projectId. */
  tenantId?: string;
  resources: ResourceSeed[];
  findings?: FindingSeed[];
  /** Pre-existing escalation markers (claim/delivery replay scenarios). */
  markers?: Array<{ id: string; data: Record<string, unknown> }>;
}

function makeFakeDb(projects: ProjectSeed[]) {
  const auditAdded: any[] = [];
  const notificationsAdded: Array<{ projectId: string; id?: string; data: any }> = [];
  const resourceUpdates: Array<{
    projectId: string;
    resourceId: string;
    patch: any;
  }> = [];
  const findingsSet: Array<{ projectId: string; id: string; data: any }> = [];
  const brigadePathsQueried: string[] = [];
  const markers = new Map<string, Record<string, unknown>>();
  for (const p of projects) {
    for (const m of p.markers ?? []) {
      markers.set(`${p.id}/${m.id}`, { ...m.data });
    }
  }

  const makeMarkerRef = (projectId: string, markerId: string) => {
    const key = `${projectId}/${markerId}`;
    return {
      __markerKey: key,
      get: async () => {
        const stored = markers.get(key);
        return {
          exists: stored !== undefined,
          data: () => (stored ? { ...stored } : undefined),
        };
      },
      set: async (data: Record<string, unknown>, opts?: { merge?: boolean }) => {
        const prev = opts?.merge ? markers.get(key) ?? {} : {};
        markers.set(key, { ...prev, ...data });
      },
      create: async (data: Record<string, unknown>) => {
        if (markers.has(key)) {
          const err = new Error(`Document already exists: ${key}`) as Error & { code: number };
          err.code = 6;
          throw err;
        }
        markers.set(key, { ...data });
      },
    };
  };

  const db: any = {
    runTransaction: async (fn: (tx: any) => Promise<unknown>) => {
      const tx = {
        get: async (ref: any) => ref.get(),
        create: (ref: any, data: Record<string, unknown>) => {
          const key = ref.__markerKey as string;
          if (markers.has(key)) {
            const err = new Error(`Document already exists: ${key}`) as Error & { code: number };
            err.code = 6;
            throw err;
          }
          markers.set(key, { ...data });
        },
        set: (ref: any, data: Record<string, unknown>, opts?: { merge?: boolean }) => {
          const key = ref.__markerKey as string;
          const prev = opts?.merge ? markers.get(key) ?? {} : {};
          markers.set(key, { ...prev, ...data });
        },
      };
      return await fn(tx);
    },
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
                data: () => (p.tenantId ? { tenantId: p.tenantId } : {}),
              })),
          }),
          doc(projectId: string) {
            const proj = projects.find((p) => p.id === projectId);
            return {
              collection(sub: string) {
                if (sub === 'notifications') {
                  return {
                    add: async (data: any) => {
                      notificationsAdded.push({ projectId, data });
                      return { id: 'notif_' + notificationsAdded.length };
                    },
                    doc: (notifId: string) => ({
                      set: async (data: any, opts?: { merge?: boolean }) => {
                        const existing = notificationsAdded.find(
                          (n) => n.projectId === projectId && n.id === notifId,
                        );
                        if (existing) {
                          existing.data = opts?.merge
                            ? { ...existing.data, ...data }
                            : data;
                        } else {
                          notificationsAdded.push({ projectId, id: notifId, data });
                        }
                      },
                    }),
                  };
                }
                if (sub === 'expiry_escalation_markers') {
                  return {
                    doc: (markerId: string) => makeMarkerRef(projectId, markerId),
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
      // tenants/{tid}/projects/{pid}/emergency_brigade
      const m = /^tenants\/([^/]+)\/projects\/([^/]+)\/emergency_brigade$/.exec(
        name,
      );
      if (m) {
        brigadePathsQueried.push(name);
        const projectId = m[2];
        const tenantId = m[1];
        const proj = projects.find(
          (p) => p.id === projectId && (p.tenantId ?? p.id) === tenantId,
        );
        let docTypeFilter: string | null = null;
        let resourceLimit = (proj?.resources ?? []).length;
        let resourceCursor: string | null = null;
        const builder: any = {
          where(_field: string, _op: string, value: string) {
            docTypeFilter = value;
            return builder;
          },
          orderBy() {
            return builder;
          },
          startAfter(doc: { id: string }) {
            resourceCursor = doc.id;
            return builder;
          },
          limit(value: number) {
            resourceLimit = value;
            return builder;
          },
          get: async () => {
            const docs = (proj?.resources ?? [])
              .slice()
              .sort((a, b) => a.id.localeCompare(b.id))
              .filter((r) =>
                docTypeFilter === null ? true : r.data.docType === docTypeFilter,
              )
              .filter((r) => !resourceCursor || r.id > resourceCursor)
              .slice(0, resourceLimit)
              .map((r) => ({
                id: r.id,
                data: () => r.data,
                ref: {
                  update: vi.fn(async (patch: any) => {
                    resourceUpdates.push({
                      projectId: proj!.id,
                      resourceId: r.id,
                      patch,
                    });
                    Object.assign(r.data, patch);
                  }),
                },
              }));
            return { docs };
          },
        };
        return builder;
      }
      throw new Error(`unexpected collection ${name}`);
    },
  };

  return {
    db,
    auditAdded,
    notificationsAdded,
    resourceUpdates,
    findingsSet,
    brigadePathsQueried,
    markers,
  };
}

describe('checkExpiredBrigadeResources', () => {
  const NOW = new Date('2026-05-05T12:00:00Z');

  it('returns zeros when no projects exist', async () => {
    const { db } = makeFakeDb([]);
    const result = await checkExpiredBrigadeResources({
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

  it('reaps an expired extinguisher: marker + critical finding + audit + notification + push', async () => {
    const {
      db,
      auditAdded,
      notificationsAdded,
      resourceUpdates,
      findingsSet,
    } = makeFakeDb([
      {
        id: 'p1',
        tenantId: 't1',
        resources: [
          {
            id: 'r1',
            data: {
              docType: 'resource',
              kind: 'extinguisher',
              location: 'Bodega Norte',
              nextExpirationAt: '2026-04-01T00:00:00Z',
              operational: true,
            },
          },
        ],
      },
    ]);

    const notify = vi.fn(async () => ({
      notified: 1,
      failed: 0,
      supervisorEmails: ['sup@x.com'],
    }));

    const result = await checkExpiredBrigadeResources({
      getDb: () => db as any,
      getMessaging: () => ({} as any),
      notifySupervisors: notify,
      now: () => NOW,
    });

    expect(result).toEqual({
      scanned: 1,
      expired: 1,
      notified: 1,
      findingsCreated: 1,
    });

    // Idempotency marker stamped on the resource doc.
    expect(resourceUpdates).toHaveLength(1);
    expect(resourceUpdates[0]).toMatchObject({
      projectId: 'p1',
      resourceId: 'r1',
    });
    expect(typeof resourceUpdates[0].patch.expiryFindingAt).toBe('string');

    // Deterministic finding in the canonical projects/{pid}/findings path.
    expect(findingsSet).toHaveLength(1);
    expect(findingsSet[0].projectId).toBe('p1');
    expect(findingsSet[0].id).toBe('brigade-expiry_r1');
    expect(findingsSet[0].data).toMatchObject({
      type: 'Condición Subestándar',
      status: 'Abierto',
      priority: 'Crítica', // life-safety kind (extinguisher)
      projectId: 'p1',
      reportedBy: 'sistema',
      resourceId: 'r1',
      resourceKind: 'extinguisher',
      source: 'brigade_resource_expiry',
    });
    expect(findingsSet[0].data.title).toContain('Extintor');
    expect(findingsSet[0].data.description).toContain('Bodega Norte');
    expect(findingsSet[0].data.description).toContain('01-04-2026');
    expect(findingsSet[0].data.createdAt).toBeInstanceOf(Date);

    // Audit row.
    expect(auditAdded).toHaveLength(1);
    expect(auditAdded[0]).toMatchObject({
      action: 'brigade.resource_expired',
      module: 'emergencyBrigade',
      projectId: 'p1',
      details: {
        resourceId: 'r1',
        kind: 'extinguisher',
        findingId: 'brigade-expiry_r1',
        findingCreated: true,
      },
    });

    // In-app notification + push.
    expect(notificationsAdded).toHaveLength(1);
    expect(notificationsAdded[0]).toMatchObject({
      projectId: 'p1',
      data: { kind: 'brigade.resource_expired', read: false },
    });
    expect(notify).toHaveBeenCalledTimes(1);
  });

  it('uses priority Alta for non life-critical kinds (first_aid_kit)', async () => {
    const { db, findingsSet } = makeFakeDb([
      {
        id: 'p1',
        tenantId: 't1',
        resources: [
          {
            id: 'r2',
            data: {
              docType: 'resource',
              kind: 'first_aid_kit',
              location: 'Comedor',
              nextExpirationAt: '2026-04-01T00:00:00Z',
            },
          },
        ],
      },
    ]);

    await checkExpiredBrigadeResources({
      getDb: () => db as any,
      getMessaging: () => ({} as any),
      now: () => NOW,
    });

    expect(findingsSet).toHaveLength(1);
    expect(findingsSet[0].data.priority).toBe('Alta');
    expect(findingsSet[0].data.title).toContain('Botiquín');
  });

  it('a second run does not duplicate (expiryFindingAt marker is the gate)', async () => {
    const { db, findingsSet, auditAdded, notificationsAdded } = makeFakeDb([
      {
        id: 'p1',
        tenantId: 't1',
        resources: [
          {
            id: 'r1',
            data: {
              docType: 'resource',
              kind: 'aed',
              location: 'Acceso principal',
              nextExpirationAt: '2026-04-01T00:00:00Z',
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
    const first = await checkExpiredBrigadeResources(opts);
    const second = await checkExpiredBrigadeResources(opts);

    expect(first.expired).toBe(1);
    expect(first.findingsCreated).toBe(1);
    expect(second).toEqual({
      scanned: 1,
      expired: 0,
      notified: 0,
      findingsCreated: 0,
    });
    expect(findingsSet).toHaveLength(1);
    expect(auditAdded).toHaveLength(1);
    expect(notificationsAdded).toHaveLength(1);
  });

  it('does not clobber a pre-existing finding on crash-replay (no marker yet)', async () => {
    const { db, findingsSet, resourceUpdates, auditAdded } = makeFakeDb([
      {
        id: 'p1',
        tenantId: 't1',
        resources: [
          {
            id: 'r1',
            data: {
              docType: 'resource',
              kind: 'extinguisher',
              location: 'Bodega Norte',
              nextExpirationAt: '2026-04-01T00:00:00Z',
            },
          },
        ],
        findings: [{ id: 'brigade-expiry_r1', data: { status: 'Cerrado' } }],
      },
    ]);

    const result = await checkExpiredBrigadeResources({
      getDb: () => db as any,
      getMessaging: () => ({} as any),
      now: () => NOW,
    });

    expect(result.findingsCreated).toBe(0);
    expect(findingsSet).toHaveLength(0);
    // Marker + audit still written so the next pass skips cleanly.
    expect(resourceUpdates).toHaveLength(1);
    expect(auditAdded).toHaveLength(1);
    expect(auditAdded[0].details).toMatchObject({ findingCreated: false });
  });

  it('skips resources whose nextExpirationAt is in the future or missing', async () => {
    const { db, findingsSet, resourceUpdates, auditAdded } = makeFakeDb([
      {
        id: 'p1',
        tenantId: 't1',
        resources: [
          {
            id: 'r-future',
            data: {
              docType: 'resource',
              kind: 'extinguisher',
              location: 'Bodega Sur',
              nextExpirationAt: '2027-01-01T00:00:00Z',
            },
          },
          {
            id: 'r-noexp',
            data: {
              docType: 'resource',
              kind: 'aed',
              location: 'Casino',
              nextExpirationAt: null,
            },
          },
        ],
      },
    ]);

    const result = await checkExpiredBrigadeResources({
      getDb: () => db as any,
      getMessaging: () => ({} as any),
      now: () => NOW,
    });

    expect(result).toEqual({
      scanned: 2,
      expired: 0,
      notified: 0,
      findingsCreated: 0,
    });
    expect(findingsSet).toHaveLength(0);
    expect(resourceUpdates).toHaveLength(0);
    expect(auditAdded).toHaveLength(0);
  });

  it('falls back to projectId when the project doc has no tenantId', async () => {
    const { db, findingsSet, brigadePathsQueried } = makeFakeDb([
      {
        id: 'p-legacy',
        // no tenantId → legacy project; data lives under tenants/p-legacy/…
        resources: [
          {
            id: 'r1',
            data: {
              docType: 'resource',
              kind: 'spill_kit',
              location: 'Patio químico',
              nextExpirationAt: '2026-04-01T00:00:00Z',
            },
          },
        ],
      },
    ]);

    const result = await checkExpiredBrigadeResources({
      getDb: () => db as any,
      getMessaging: () => ({} as any),
      now: () => NOW,
    });

    expect(brigadePathsQueried).toContain(
      'tenants/p-legacy/projects/p-legacy/emergency_brigade',
    );
    expect(result.expired).toBe(1);
    expect(findingsSet).toHaveLength(1);
  });

  it('does not abort the scan when the supervisor push throws (and retries after lease)', async () => {
    const { db, auditAdded, resourceUpdates, notificationsAdded, findingsSet } = makeFakeDb([
      {
        id: 'p1',
        tenantId: 't1',
        resources: [
          {
            id: 'r1',
            data: {
              docType: 'resource',
              kind: 'extinguisher',
              location: 'Bodega Norte',
              nextExpirationAt: '2026-04-01T00:00:00Z',
            },
          },
          {
            id: 'r2',
            data: {
              docType: 'resource',
              kind: 'eyewash',
              location: 'Laboratorio',
              nextExpirationAt: '2026-04-02T00:00:00Z',
            },
          },
        ],
      },
    ]);

    const failingNotify = vi.fn(async () => {
      throw new Error('FCM down');
    });

    const first = await checkExpiredBrigadeResources({
      getDb: () => db as any,
      getMessaging: () => ({} as any),
      notifySupervisors: failingNotify,
      now: () => NOW,
    });

    expect(first.scanned).toBe(2);
    expect(first.expired).toBe(0);
    expect(first.notified).toBe(0);
    expect(first.findingsCreated).toBe(2);
    expect(failingNotify).toHaveBeenCalledTimes(2);
    expect(resourceUpdates).toHaveLength(0);
    expect(auditAdded).toHaveLength(0);
    expect(notificationsAdded).toHaveLength(2);

    const recoveringNotify = vi.fn(async () => ({
      notified: 1,
      failed: 0,
      supervisorEmails: ['sup@x.com'],
    }));
    const second = await checkExpiredBrigadeResources({
      getDb: () => db as any,
      getMessaging: () => ({} as any),
      notifySupervisors: recoveringNotify,
      now: () => new Date(NOW.getTime() + 3 * 60_000),
    });

    expect(second.scanned).toBe(2);
    expect(second.expired).toBe(2);
    expect(second.notified).toBe(2);
    expect(second.findingsCreated).toBe(0);
    expect(resourceUpdates).toHaveLength(2);
    expect(auditAdded).toHaveLength(2);
    expect(findingsSet).toHaveLength(2);
    expect(notificationsAdded).toHaveLength(2);
  });

  it('V2/V4: paginates beyond 200 brigade resources in one project without skipping or duplicating', async () => {
    const resources = Array.from({ length: 205 }, (_, i) => ({
      id: `res-${String(i).padStart(3, '0')}`,
      data: {
        docType: 'resource',
        kind: i % 2 === 0 ? 'extinguisher' : 'aed',
        location: `Sector ${i}`,
        nextExpirationAt: '2026-04-01T00:00:00Z',
      },
    }));
    const { db, resourceUpdates, findingsSet } = makeFakeDb([
      { id: 'p-big', tenantId: 't-big', resources },
    ]);

    const result = await checkExpiredBrigadeResources({
      getDb: () => db as any,
      getMessaging: () => ({} as any),
      now: () => NOW,
      resourceLimit: 200,
    });

    expect(result.scanned).toBe(205);
    expect(result.expired).toBe(205);
    expect(new Set(resourceUpdates.map((u) => u.resourceId)).size).toBe(205);
    expect(findingsSet).toHaveLength(205);
  });

  it('V2/V4: paginates beyond 100 projects without skipping expirations', async () => {
    const projects = Array.from({ length: 101 }, (_, i) => ({
      id: `project-${String(i).padStart(3, '0')}`,
      tenantId: `tenant-${i}`,
      resources: [
        {
          id: `res-${String(i).padStart(3, '0')}`,
          data: {
            docType: 'resource',
            kind: 'extinguisher',
            location: 'Bodega',
            nextExpirationAt: '2026-04-01T00:00:00Z',
          },
        },
      ],
    }));
    const { db, resourceUpdates } = makeFakeDb(projects);

    const result = await checkExpiredBrigadeResources({
      getDb: () => db as any,
      getMessaging: () => ({} as any),
      now: () => NOW,
      projectLimit: 100,
    });

    expect(result.scanned).toBe(101);
    expect(result.expired).toBe(101);
    expect(resourceUpdates).toHaveLength(101);
  });

  it('V1/V4: simulates pod crash between claim and notify — next sweep after lease re-alerts DEA and stamps expiryFindingAt', async () => {
    serverWriteNodesMock.mockClear();
    const { db, auditAdded, resourceUpdates, notificationsAdded, markers } = makeFakeDb([
      {
        id: 'p1',
        tenantId: 't1',
        resources: [
          {
            id: 'r-dea',
            data: {
              docType: 'resource',
              kind: 'aed',
              location: 'Acceso',
              nextExpirationAt: '2026-04-01T00:00:00Z',
            },
          },
        ],
      },
    ]);

    const crashNotify = vi.fn(async () => {
      throw new Error('simulated pod crash before delivery');
    });
    const run1 = await checkExpiredBrigadeResources({
      getDb: () => db as any,
      getMessaging: () => ({} as any),
      notifySupervisors: crashNotify,
      now: () => NOW,
    });
    expect(run1.expired).toBe(0);
    expect(resourceUpdates).toHaveLength(0);
    expect(auditAdded).toHaveLength(0);
    expect(markers.get('p1/brigade-expiry_r-dea')?.notified).toBe(false);

    // Within 2-minute lease: skipped as in-flight.
    const okNotify = vi.fn(async () => ({
      notified: 1,
      failed: 0,
      supervisorEmails: ['sup@x.com'],
    }));
    const run2 = await checkExpiredBrigadeResources({
      getDb: () => db as any,
      getMessaging: () => ({} as any),
      notifySupervisors: okNotify,
      now: () => new Date(NOW.getTime() + 30_000),
    });
    expect(run2.expired).toBe(0);
    expect(okNotify).not.toHaveBeenCalled();

    // After lease expires: re-claims, delivers, stamps expiryFindingAt, emits ZK once and audit once.
    const run3 = await checkExpiredBrigadeResources({
      getDb: () => db as any,
      getMessaging: () => ({} as any),
      notifySupervisors: okNotify,
      now: () => new Date(NOW.getTime() + 3 * 60_000),
    });
    expect(run3.expired).toBe(1);
    expect(run3.notified).toBe(1);
    expect(okNotify).toHaveBeenCalledTimes(1);
    expect(resourceUpdates).toHaveLength(1);
    expect(auditAdded).toHaveLength(1);
    expect(notificationsAdded).toHaveLength(1);
    expect(markers.get('p1/brigade-expiry_r-dea')?.notified).toBe(true);
    expect(serverWriteNodesMock).toHaveBeenCalledTimes(1);
  });

  it('V1/V4: orders notifySupervisors strictly BEFORE stamping expiryFindingAt', async () => {
    const { db, resourceUpdates } = makeFakeDb([
      {
        id: 'p1',
        tenantId: 't1',
        resources: [
          {
            id: 'r-order',
            data: {
              docType: 'resource',
              kind: 'fire_hose',
              location: 'Planta',
              nextExpirationAt: '2026-04-01T00:00:00Z',
            },
          },
        ],
      },
    ]);

    let updatesDuringNotify = -1;
    const notify = vi.fn(async () => {
      updatesDuringNotify = resourceUpdates.length;
      return { notified: 1, failed: 0, supervisorEmails: ['sup@x.com'] };
    });

    await checkExpiredBrigadeResources({
      getDb: () => db as any,
      getMessaging: () => ({} as any),
      notifySupervisors: notify,
      now: () => NOW,
    });

    expect(notify).toHaveBeenCalledTimes(1);
    expect(updatesDuringNotify).toBe(0);
    expect(resourceUpdates).toHaveLength(1);
  });
});

// ── Fase 3 (2026-12-27) — emisión al grafo (brigade-resource-expired) ───────
// El job escribe el nodo al Zettelkasten tras estampar el marker
// expiryFindingAt. Best-effort: el finding y el marker ya quedaron hechos.
describe('checkExpiredBrigadeResources — emisión al grafo', () => {
  const NOW = new Date('2026-05-05T12:00:00Z');

  beforeEach(() => {
    serverWriteNodesMock.mockReset();
    serverWriteNodesMock.mockResolvedValue({ ok: true, ids: ['n-1'], queued: 0 });
  });

  it('emite brigade-resource-expired con el projectId y actor de sistema', async () => {
    const { db } = makeFakeDb([
      {
        id: 'p-zk',
        tenantId: 't-zk',
        resources: [
          {
            id: 'r-zk',
            data: {
              docType: 'resource',
              kind: 'extinguisher',
              location: 'Bodega Sur',
              nextExpirationAt: '2026-04-01T00:00:00Z',
              operational: true,
            },
          },
        ],
      },
    ]);

    const result = await checkExpiredBrigadeResources({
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
      type: 'brigade-resource-expired',
      severity: 'high',
      metadata: expect.objectContaining({
        resourceId: 'r-zk',
        resourceKind: 'extinguisher',
        location: 'Bodega Sur',
        nextExpirationAt: '2026-04-01T00:00:00Z',
      }),
    });
    expect(nodes[0].connections).toEqual([]);
    expect(nodes[0].title).toContain('Extintor');
  });

  it('si la escritura al grafo falla, el resource igual queda reapeado', async () => {
    serverWriteNodesMock.mockRejectedValue(new Error('zk down'));
    const { db, auditAdded, findingsSet, resourceUpdates } = makeFakeDb([
      {
        id: 'p-zk2',
        tenantId: 't-zk2',
        resources: [
          {
            id: 'r-zk2',
            data: {
              docType: 'resource',
              kind: 'first_aid_kit',
              location: 'Enfermeria',
              nextExpirationAt: '2026-04-01T00:00:00Z',
            },
          },
        ],
      },
    ]);

    const result = await checkExpiredBrigadeResources({
      getDb: () => db as any,
      getMessaging: () => ({} as any),
      now: () => NOW,
    });

    expect(result.expired).toBe(1);
    expect(resourceUpdates).toHaveLength(1);
    expect(findingsSet).toHaveLength(1);
    expect(auditAdded).toHaveLength(1);
    expect(auditAdded[0].action).toBe('brigade.resource_expired');
  });

  it('un resource con nextExpirationAt futuro o con marker ya estampado no emite', async () => {
    const { db } = makeFakeDb([
      {
        id: 'p-zk3',
        tenantId: 't-zk3',
        resources: [
          {
            id: 'r-futuro',
            data: {
              docType: 'resource',
              kind: 'aed',
              nextExpirationAt: '2027-01-01T00:00:00Z',
            },
          },
          {
            id: 'r-marcado',
            data: {
              docType: 'resource',
              kind: 'aed',
              nextExpirationAt: '2026-04-01T00:00:00Z',
              expiryFindingAt: '2026-04-02T00:00:00Z',
            },
          },
        ],
      },
    ]);

    const result = await checkExpiredBrigadeResources({
      getDb: () => db as any,
      getMessaging: () => ({} as any),
      now: () => NOW,
    });

    expect(result.expired).toBe(0);
    expect(serverWriteNodesMock).not.toHaveBeenCalled();
  });
});
