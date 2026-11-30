// Real-router supertest for the visitors endpoints.
// Mounts the REAL router so v8 coverage counts route code.
// Sprint 39 / Plan v3 coverage campaign — §23-24 Control de Visitas.

import { describe, it, expect, vi, beforeEach } from 'vitest';
import express, { type Request, type Response, type NextFunction } from 'express';
import request from 'supertest';

const H = vi.hoisted(() => ({
  db: null as ReturnType<typeof import('../helpers/fakeFirestore').createFakeFirestore> | null,
}));

vi.mock('firebase-admin', async () => {
  const { adminMock } = await import('../helpers/fakeFirestore');
  return adminMock(() => H.db!);
});

vi.mock('../../server/middleware/verifyAuth.js', () => ({
  verifyAuth: (req: Request, res: Response, next: NextFunction) => {
    const uid = req.header('x-test-uid');
    if (!uid) return void res.status(401).json({ error: 'unauthorized' });
    (req as Request & { user: Record<string, unknown> }).user = { uid };
    next();
  },
}));

// idempotencyKey uses Firestore + crypto internally; mock as passthrough
// so tests don't need idempotency-key headers and cache writes don't interfere.
vi.mock('../../server/middleware/idempotencyKey.js', () => ({
  idempotencyKey: () => (_req: Request, _res: Response, next: NextFunction) => next(),
  IDEMPOTENCY_DEFAULT_TTL_SEC: 86400,
  IDEMPOTENCY_CACHE_COLLECTION: 'system_idempotency_cache',
  IDEMPOTENCY_HEADER: 'idempotency-key',
}));

vi.mock('../../server/middleware/captureRouteError.js', () => ({
  captureRouteError: vi.fn(),
}));

vi.mock('../../utils/logger.js', () => ({
  logger: { error: vi.fn(), warn: vi.fn(), info: vi.fn(), debug: vi.fn() },
}));

// observability/index is imported transitively by verifyAuth + captureRouteError
vi.mock('../../services/observability/index.js', () => ({
  getErrorTracker: () => ({ captureException: vi.fn() }),
}));

// visitorRegistry is pure-compute — let the REAL module run so its lines
// are covered. We do NOT mock it.

import visitorsRouter from '../../server/routes/visitors.js';
import { createFakeFirestore } from '../helpers/fakeFirestore';

// ── helpers ───────────────────────────────────────────────────────────────────

function buildApp() {
  const app = express();
  app.use(express.json());
  app.use('/api/visitors', visitorsRouter);
  return app;
}

const asUser = (uid: string) => ({ 'x-test-uid': uid });

/** Seed the project's induction-version catalog. The server validates the
 *  acknowledged version against it (the catalog is the only thing that can
 *  tell whether a version exists at all), so any test that reaches the
 *  acknowledge handler needs it. */
function seedInductions(
  db: ReturnType<typeof createFakeFirestore>,
  versions: string[] = ['ind-v2', 'v1'],
) {
  for (const v of versions) {
    db._seed(`projects/${PROJECT_ID}/inductions/${v}`, {
      id: v,
      title: `Induccion ${v}`,
      createdAt: '2026-11-01T00:00:00.000Z',
    });
  }
}

const TENANT_ID = 'tenant-abc';
const PROJECT_ID = 'proj-alpha';
const HOST_UID = 'worker1';

/** Seed the project doc so tenantIdFor() resolves AND the host is a member
 *  (B11: visitor endpoints now require assertProjectMember). */
function seedProject(db: ReturnType<typeof createFakeFirestore>) {
  db._seed(`projects/${PROJECT_ID}`, {
    tenantId: TENANT_ID,
    createdBy: HOST_UID,
    members: [HOST_UID],
  });
}

/** A valid check-in body. */
const validCheckIn = {
  projectId: PROJECT_ID,
  fullName: 'Juan Pérez',
  rut: '12.345.678-9',
  company: 'Acme Ltda',
  reason: 'Auditoría interna',
};

/** Seed a visitor doc for routes that require an existing visitor. */
function seedVisitor(
  db: ReturnType<typeof createFakeFirestore>,
  visitorId: string,
  extra: Record<string, unknown> = {},
) {
  db._seed(`tenants/${TENANT_ID}/projects/${PROJECT_ID}/visitors/${visitorId}`, {
    id: visitorId,
    fullName: 'Juan Pérez',
    rut: '12345678-9',
    company: 'Acme Ltda',
    hostUid: HOST_UID,
    reason: 'Auditoría interna',
    inductionVersionId: '',
    checkInAt: new Date().toISOString(),
    projectId: PROJECT_ID,
    tenantId: TENANT_ID,
    ...extra,
  });
}

beforeEach(() => {
  H.db = createFakeFirestore();
});

// =============================================================================
// POST /api/visitors/check-in
// =============================================================================

describe('POST /api/visitors/check-in', () => {
  it('401 when no auth token', async () => {
    const res = await request(buildApp())
      .post('/api/visitors/check-in')
      .send(validCheckIn);
    expect(res.status).toBe(401);
  });

  it('400 when required field missing (no fullName)', async () => {
    const res = await request(buildApp())
      .post('/api/visitors/check-in')
      .set(asUser(HOST_UID))
      .send({ projectId: PROJECT_ID, rut: '12.345.678-9', company: 'A', reason: 'test' });
    expect(res.status).toBe(400);
    expect((res.body as Record<string, unknown>).error).toBe('invalid_payload');
  });

  it('400 when projectId is missing', async () => {
    const res = await request(buildApp())
      .post('/api/visitors/check-in')
      .set(asUser(HOST_UID))
      .send({ fullName: 'Juan Pérez', rut: '12.345.678-9', company: 'A', reason: 'test' });
    expect(res.status).toBe(400);
    expect((res.body as Record<string, unknown>).error).toBe('invalid_payload');
  });

  it('403 when the caller is not a member of the project (B11 cross-project defense)', async () => {
    seedProject(H.db!); // members = [HOST_UID]
    const res = await request(buildApp())
      .post('/api/visitors/check-in')
      .set(asUser('outsider-uid'))
      .send(validCheckIn);
    expect(res.status).toBe(403);
    expect((res.body as Record<string, unknown>).error).toBe('forbidden');
    // No visitor doc must have been written for the forged project.
    const keys = [...H.db!._store.keys()].filter((k) => k.includes('/visitors/'));
    expect(keys.length).toBe(0);
  });

  it('400 when a member calls but the project has no tenant (project_missing_tenant)', async () => {
    // Project exists with the caller as a member, but no tenantId field.
    H.db!._seed(`projects/${PROJECT_ID}`, { createdBy: HOST_UID, members: [HOST_UID] });
    const res = await request(buildApp())
      .post('/api/visitors/check-in')
      .set(asUser(HOST_UID))
      .send(validCheckIn);
    expect(res.status).toBe(400);
    expect((res.body as Record<string, unknown>).error).toBe('project_missing_tenant');
  });

  it('400 when RUT is malformed (VisitorRegistryError from pure engine)', async () => {
    seedProject(H.db!);
    const res = await request(buildApp())
      .post('/api/visitors/check-in')
      .set(asUser(HOST_UID))
      .send({ ...validCheckIn, rut: 'not-a-rut' });
    expect(res.status).toBe(400);
    expect((res.body as Record<string, unknown>).error).toBe('INVALID_RUT');
  });

  it('200 happy path — visitor doc written + response shape correct', async () => {
    seedProject(H.db!);
    const res = await request(buildApp())
      .post('/api/visitors/check-in')
      .set(asUser(HOST_UID))
      .send(validCheckIn);
    expect(res.status).toBe(200);
    const body = res.body as Record<string, unknown>;
    expect(body.ok).toBe(true);
    const visitor = body.visitor as Record<string, unknown>;
    // El id lo genera el SERVER (vis_<ts>_<uuid4>).
    expect(String(visitor.id)).toMatch(/^vis_\d+_[0-9a-f-]{36}$/);
    expect(visitor.hostUid).toBe(HOST_UID);
    expect(visitor.projectId).toBe(PROJECT_ID);
    expect(visitor.tenantId).toBe(TENANT_ID);
    // Verify Firestore write happened
    const stored = H.db!._store.get(
      `tenants/${TENANT_ID}/projects/${PROJECT_ID}/visitors/${visitor.id}`,
    );
    expect(stored).toBeDefined();
    expect(stored?.fullName).toBe('Juan Pérez');
  });

  it('el id que manda el cliente NO decide sobre que documento se escribe', async () => {
    // El cliente podia elegir el id del documento y, con `merge: false`,
    // SOBRESCRIBIR el registro de otro visitante (borrando de paso la
    // constancia de induccion). El id del cliente se ignora.
    seedProject(H.db!);
    const res = await request(buildApp())
      .post('/api/visitors/check-in')
      .set(asUser(HOST_UID))
      .send({ ...validCheckIn, id: 'vis-de-otro-visitante' });
    expect(res.status).toBe(200);
    const visitor = (res.body as Record<string, unknown>).visitor as Record<string, unknown>;
    expect(visitor.id).not.toBe('vis-de-otro-visitante');
    // Y el documento ajeno NO fue sobrescrito (no existe siquiera).
    expect(
      H.db!._store.get(
        `tenants/${TENANT_ID}/projects/${PROJECT_ID}/visitors/vis-de-otro-visitante`,
      ),
    ).toBeUndefined();
  });

  it('200 auto-generates visitorId when id omitted', async () => {
    seedProject(H.db!);
    const res = await request(buildApp())
      .post('/api/visitors/check-in')
      .set(asUser(HOST_UID))
      .send(validCheckIn);
    expect(res.status).toBe(200);
    const body = res.body as Record<string, unknown>;
    const visitor = body.visitor as Record<string, unknown>;
    expect(typeof visitor.id).toBe('string');
    expect((visitor.id as string).startsWith('vis_')).toBe(true);
  });
});

// =============================================================================
// POST /api/visitors/:id/check-out
// =============================================================================

describe('POST /api/visitors/:id/check-out', () => {
  it('401 when no auth token', async () => {
    const res = await request(buildApp())
      .post('/api/visitors/vis-001/check-out')
      .send({ projectId: PROJECT_ID });
    expect(res.status).toBe(401);
  });

  it('400 when projectId missing from body', async () => {
    const res = await request(buildApp())
      .post('/api/visitors/vis-001/check-out')
      .set(asUser(HOST_UID))
      .send({});
    expect(res.status).toBe(400);
    expect((res.body as Record<string, unknown>).error).toBe('invalid_payload');
  });

  it('400 when project has no tenant (project_missing_tenant)', async () => {
    H.db!._seed(`projects/${PROJECT_ID}`, { createdBy: HOST_UID, members: [HOST_UID] });
    const res = await request(buildApp())
      .post('/api/visitors/vis-001/check-out')
      .set(asUser(HOST_UID))
      .send({ projectId: PROJECT_ID });
    expect(res.status).toBe(400);
    expect((res.body as Record<string, unknown>).error).toBe('project_missing_tenant');
  });

  it('404 when visitor does not exist', async () => {
    seedProject(H.db!);
    const res = await request(buildApp())
      .post('/api/visitors/vis-does-not-exist/check-out')
      .set(asUser(HOST_UID))
      .send({ projectId: PROJECT_ID });
    expect(res.status).toBe(404);
    expect((res.body as Record<string, unknown>).error).toBe('visitor_not_found');
  });

  it('200 happy path — checkOutAt written to Firestore + response shape correct', async () => {
    seedProject(H.db!);
    const visitorId = 'vis-checkout-001';
    seedVisitor(H.db!, visitorId);
    const res = await request(buildApp())
      .post(`/api/visitors/${visitorId}/check-out`)
      .set(asUser(HOST_UID))
      .send({ projectId: PROJECT_ID });
    expect(res.status).toBe(200);
    const body = res.body as Record<string, unknown>;
    expect(body.ok).toBe(true);
    expect(body.visitorId).toBe(visitorId);
    expect(typeof body.checkOutAt).toBe('string');
    // Verify Firestore update
    const stored = H.db!._store.get(
      `tenants/${TENANT_ID}/projects/${PROJECT_ID}/visitors/${visitorId}`,
    );
    expect(stored?.checkOutAt).toBeDefined();
  });
});

// =============================================================================
// POST /api/visitors/:id/acknowledge-induction
// =============================================================================

describe('POST /api/visitors/:id/acknowledge-induction', () => {
  it('401 when no auth token', async () => {
    const res = await request(buildApp())
      .post('/api/visitors/vis-001/acknowledge-induction')
      .send({ inductionVersionId: 'v1', projectId: PROJECT_ID });
    expect(res.status).toBe(401);
  });

  it('400 when inductionVersionId missing (Zod validate)', async () => {
    const res = await request(buildApp())
      .post('/api/visitors/vis-001/acknowledge-induction')
      .set(asUser(HOST_UID))
      .send({ projectId: PROJECT_ID });
    expect(res.status).toBe(400);
    expect((res.body as Record<string, unknown>).error).toBe('invalid_payload');
  });

  it('400 when projectId missing from body (route-level guard)', async () => {
    const res = await request(buildApp())
      .post('/api/visitors/vis-001/acknowledge-induction')
      .set(asUser(HOST_UID))
      .send({ inductionVersionId: 'v1' });
    // projectId empty string → invalid_payload guard fires
    expect(res.status).toBe(400);
    expect((res.body as Record<string, unknown>).error).toBe('invalid_payload');
  });

  it('400 when project has no tenant (project_missing_tenant)', async () => {
    H.db!._seed(`projects/${PROJECT_ID}`, { createdBy: HOST_UID, members: [HOST_UID] });
    const res = await request(buildApp())
      .post('/api/visitors/vis-001/acknowledge-induction')
      .set(asUser(HOST_UID))
      .send({ inductionVersionId: 'v1', projectId: PROJECT_ID });
    expect(res.status).toBe(400);
    expect((res.body as Record<string, unknown>).error).toBe('project_missing_tenant');
  });

  it('404 when visitor does not exist', async () => {
    seedProject(H.db!);
    seedInductions(H.db!);
    const res = await request(buildApp())
      .post('/api/visitors/vis-no-such/acknowledge-induction')
      .set(asUser(HOST_UID))
      .send({ inductionVersionId: 'v1', projectId: PROJECT_ID });
    expect(res.status).toBe(404);
    expect((res.body as Record<string, unknown>).error).toBe('visitor_not_found');
  });

  it('200 happy path — inductionVersionId + inductedAt written to Firestore', async () => {
    seedProject(H.db!);
    seedInductions(H.db!);
    const visitorId = 'vis-induction-001';
    seedVisitor(H.db!, visitorId);
    const res = await request(buildApp())
      .post(`/api/visitors/${visitorId}/acknowledge-induction`)
      .set(asUser(HOST_UID))
      .send({ inductionVersionId: 'ind-v2', projectId: PROJECT_ID });
    expect(res.status).toBe(200);
    const body = res.body as Record<string, unknown>;
    expect(body.ok).toBe(true);
    expect(body.visitorId).toBe(visitorId);
    expect(body.inductionVersionId).toBe('ind-v2');
    expect(typeof body.inductedAt).toBe('string');
    // Verify Firestore update
    const stored = H.db!._store.get(
      `tenants/${TENANT_ID}/projects/${PROJECT_ID}/visitors/${visitorId}`,
    );
    expect(stored?.inductionVersionId).toBe('ind-v2');
    expect(stored?.inductedAt).toBeDefined();
  });

  it('400 when the induction version does not exist in the catalog', async () => {
    // Antes el dominio solo exigia "no vacio": se podia registrar como
    // inducido a un visitante con una version que no existe, y el registro
    // quedaba como "inducido" con un id que no resuelve a nada.
    seedProject(H.db!);
    const visitorId = 'vis-induction-404';
    seedVisitor(H.db!, visitorId);
    const res = await request(buildApp())
      .post(`/api/visitors/${visitorId}/acknowledge-induction`)
      .set(asUser(HOST_UID))
      .send({ inductionVersionId: 'v999', projectId: PROJECT_ID });
    expect(res.status).toBe(400);
    expect((res.body as Record<string, unknown>).error).toBe('unknown_induction_version');
    // Y el registro NO queda marcado como inducido.
    const stored = H.db!._store.get(
      `tenants/${TENANT_ID}/projects/${PROJECT_ID}/visitors/${visitorId}`,
    );
    expect(stored?.inductionVersionId).toBe('');
  });

  it('403 when the caller is not the visitor host', async () => {
    // Cualquier miembro del proyecto podia marcar como inducido a un
    // visitante que recibio otra persona. Solo el anfitrion puede.
    seedProject(H.db!);
    seedInductions(H.db!);
    const visitorId = 'vis-induction-403';
    seedVisitor(H.db!, visitorId, { hostUid: 'otro-worker' });
    const res = await request(buildApp())
      .post(`/api/visitors/${visitorId}/acknowledge-induction`)
      .set(asUser(HOST_UID))
      .send({ inductionVersionId: 'ind-v2', projectId: PROJECT_ID });
    expect(res.status).toBe(403);
    expect((res.body as Record<string, unknown>).error).toBe('not_visitor_host');
    const stored = H.db!._store.get(
      `tenants/${TENANT_ID}/projects/${PROJECT_ID}/visitors/${visitorId}`,
    );
    expect(stored?.inductionVersionId).toBe('');
  });
});

// =============================================================================
// GET /api/visitors?projectId=…
// =============================================================================

describe('GET /api/visitors', () => {
  it('401 when no auth token', async () => {
    const res = await request(buildApp()).get('/api/visitors?projectId=proj-alpha');
    expect(res.status).toBe(401);
  });

  it('400 when projectId query param missing', async () => {
    const res = await request(buildApp())
      .get('/api/visitors')
      .set(asUser(HOST_UID));
    expect(res.status).toBe(400);
    expect((res.body as Record<string, unknown>).error).toBe('invalid_payload');
  });

  it('400 when project has no tenant (project_missing_tenant)', async () => {
    H.db!._seed(`projects/${PROJECT_ID}`, { createdBy: HOST_UID, members: [HOST_UID] });
    const res = await request(buildApp())
      .get(`/api/visitors?projectId=${PROJECT_ID}`)
      .set(asUser(HOST_UID));
    expect(res.status).toBe(400);
    expect((res.body as Record<string, unknown>).error).toBe('project_missing_tenant');
  });

  it('200 returns only active visitors (no checkOutAt)', async () => {
    seedProject(H.db!);
    const activeId = 'vis-active-001';
    const checkedOutId = 'vis-done-001';
    seedVisitor(H.db!, activeId);
    seedVisitor(H.db!, checkedOutId, { checkOutAt: new Date().toISOString() });
    const res = await request(buildApp())
      .get(`/api/visitors?projectId=${PROJECT_ID}`)
      .set(asUser(HOST_UID));
    expect(res.status).toBe(200);
    const body = res.body as { ok: boolean; visitors: Array<Record<string, unknown>> };
    expect(body.ok).toBe(true);
    expect(body.visitors.length).toBe(1);
    expect(body.visitors[0].id).toBe(activeId);
  });

  it('200 returns empty array when no active visitors', async () => {
    seedProject(H.db!);
    // seed only checked-out
    seedVisitor(H.db!, 'vis-past-001', { checkOutAt: new Date().toISOString() });
    const res = await request(buildApp())
      .get(`/api/visitors?projectId=${PROJECT_ID}`)
      .set(asUser(HOST_UID));
    expect(res.status).toBe(200);
    const body = res.body as { ok: boolean; visitors: unknown[] };
    expect(body.ok).toBe(true);
    expect(body.visitors).toHaveLength(0);
  });
});

// =============================================================================
// CLAUDE.md #19 (runTransaction) + #3 (audit_logs) compliance
// =============================================================================

describe('rule #19 (transaction) + #3 (audit_logs) compliance', () => {
  function auditRows(): Record<string, unknown>[] {
    return Object.entries(H.db!._dump())
      .filter(([k]) => k.startsWith('audit_logs/'))
      .map(([, v]) => v as Record<string, unknown>);
  }

  it('check-in writes an audit_logs row', async () => {
    seedProject(H.db!);
    const res = await request(buildApp())
      .post('/api/visitors/check-in')
      .set(asUser(HOST_UID))
      .send(validCheckIn);
    expect(res.status).toBe(200);
    const a = auditRows().find((r) => r.action === 'visitors.check_in');
    expect(a).toBeTruthy();
    expect(a).toMatchObject({ module: 'visitors', userId: HOST_UID, projectId: PROJECT_ID });
    // El nombre del visitante queda en la auditoria (el RUT NO se copia:
    // minimizacion de datos — vive en el registro, que ya es inmutable).
    const details = (a?.details ?? {}) as Record<string, unknown>;
    expect(details).toMatchObject({ fullName: 'Juan Pérez' });
    expect('rut' in details).toBe(false);
  });

  it('check-out runs in a transaction + writes an audit_logs row', async () => {
    seedProject(H.db!);
    const visitorId = 'vis-audit-co';
    seedVisitor(H.db!, visitorId);
    const txSpy = vi.spyOn(H.db!, 'runTransaction');
    const res = await request(buildApp())
      .post(`/api/visitors/${visitorId}/check-out`)
      .set(asUser(HOST_UID))
      .send({ projectId: PROJECT_ID });
    expect(res.status).toBe(200);
    expect(txSpy).toHaveBeenCalledTimes(1);
    expect(auditRows().some((r) => r.action === 'visitors.check_out')).toBe(true);
  });

  it('acknowledge-induction runs in a transaction + writes an audit_logs row', async () => {
    seedInductions(H.db!, ['ind-v9']);
    seedProject(H.db!);
    const visitorId = 'vis-audit-ack';
    seedVisitor(H.db!, visitorId);
    const txSpy = vi.spyOn(H.db!, 'runTransaction');
    const res = await request(buildApp())
      .post(`/api/visitors/${visitorId}/acknowledge-induction`)
      .set(asUser(HOST_UID))
      .send({ inductionVersionId: 'ind-v9', projectId: PROJECT_ID });
    expect(res.status).toBe(200);
    expect(txSpy).toHaveBeenCalledTimes(1);
    expect(auditRows().some((r) => r.action === 'visitors.acknowledge_induction')).toBe(true);
  });
});
