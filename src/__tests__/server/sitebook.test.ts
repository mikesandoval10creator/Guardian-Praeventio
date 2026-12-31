// Real-router supertest for the Site Book (Bitácora de Obra) endpoints
// (src/server/routes/sitebook.ts). Mounts the ACTUAL router through the reusable
// fakeFirestore + the REAL SiteBookAdapter (atomic folio counter via
// runTransaction) + the REAL siteBookService, so this is genuine coverage of the
// production handlers (the route had 0 tests).
//
// The site logbook is a LEGAL append-only record (Ley 16.744 site book): there
// is no update/delete surface, folios are atomic + sequential, and every read is
// project-membership gated. Focus: auth + the tenant fallback, the create →
// atomic-folio → read-back round trip, and the validation boundaries.

import { describe, it, expect, vi, beforeEach } from 'vitest';
import express, { type Request, type Response, type NextFunction } from 'express';
import request from 'supertest';

const H = vi.hoisted(() => ({
  db: null as ReturnType<typeof import('../helpers/fakeFirestore').createFakeFirestore> | null,
}));

vi.mock('firebase-admin', async () => {
  const { adminMock } = await import('../helpers/fakeFirestore');
  // Default auth() — getUser() returns no customClaims, so resolveTenantId falls
  // back to the project document's tenantId (which we seed below).
  return adminMock(() => H.db!);
});
vi.mock('../../server/middleware/verifyAuth.js', () => ({
  verifyAuth: (req: Request, res: Response, next: NextFunction) => {
    const uid = req.header('x-test-uid');
    if (!uid) {
      res.status(401).json({ error: 'unauthorized' });
      return;
    }
    (req as Request & { user: Record<string, unknown> }).user = {
      uid,
      role: req.header('x-test-role') || undefined,
    };
    next();
  },
}));
vi.mock('../../server/middleware/captureRouteError.js', () => ({ captureRouteError: vi.fn() }));
vi.mock('../../utils/logger.js', () => ({
  logger: { error: vi.fn(), warn: vi.fn(), info: vi.fn(), debug: vi.fn() },
}));
vi.mock('../../services/auth/projectMembership.js', async (orig) => {
  const actual = (await orig()) as Record<string, unknown>;
  return { ...actual, assertProjectMember: vi.fn(async () => undefined) };
});

import sitebookRouter from '../../server/routes/sitebook.js';
import { createFakeFirestore } from '../helpers/fakeFirestore';
import {
  assertProjectMember,
  ProjectMembershipError,
} from '../../services/auth/projectMembership.js';

function buildApp() {
  const app = express();
  app.use(express.json());
  app.use('/api/sitebook', sitebookRouter);
  return app;
}

const BASE = '/api/sitebook/p1';

const validEntry = {
  kind: 'inspection',
  occurredAt: '2026-05-30T10:00:00.000Z',
  description: 'Inspección de andamios nivel 3 completada sin observaciones.',
};

beforeEach(() => {
  vi.mocked(assertProjectMember).mockReset().mockResolvedValue(undefined as never);
  H.db = createFakeFirestore();
  // resolveTenantId falls back to this project doc's tenantId.
  H.db._seed('projects/p1', { tenantId: 't1', members: ['boss', 'w1'] });
});

describe('POST /sitebook/:projectId/entries', () => {
  it('401 without a token', async () => {
    const res = await request(buildApp()).post(`${BASE}/entries`).send(validEntry);
    expect(res.status).toBe(401);
  });

  it('403 forbidden when the caller is not a project member', async () => {
    vi.mocked(assertProjectMember).mockRejectedValueOnce(
      new ProjectMembershipError('not a member'),
    );
    const res = await request(buildApp())
      .post(`${BASE}/entries`)
      .set('x-test-uid', 'stranger')
      .send(validEntry);
    expect(res.status).toBe(403);
    expect(res.body.error).toBe('forbidden');
  });

  it('400 when the description is shorter than 15 chars (schema)', async () => {
    const res = await request(buildApp())
      .post(`${BASE}/entries`)
      .set('x-test-uid', 'w1')
      .send({ ...validEntry, description: 'muy corto' });
    expect(res.status).toBe(400);
  });

  it('400 on an unknown entry kind (schema enum)', async () => {
    const res = await request(buildApp())
      .post(`${BASE}/entries`)
      .set('x-test-uid', 'w1')
      .send({ ...validEntry, kind: 'party' });
    expect(res.status).toBe(400);
  });

  it('201 creates an entry with a folio SB-YYYY-NNNNNN, stamping the recorder', async () => {
    const res = await request(buildApp())
      .post(`${BASE}/entries`)
      .set('x-test-uid', 'boss')
      .set('x-test-role', 'supervisor')
      .send(validEntry);
    expect(res.status).toBe(201);
    expect(res.body.folio).toMatch(/^SB-2026-\d{6}$/);
    expect(res.body.kind).toBe('inspection');
    expect(res.body.recordedByUid).toBe('boss');
    expect(res.body.recordedByRole).toBe('supervisor');
  });

  it('assigns sequential, unique folios across concurrent-ish creates (atomic counter)', async () => {
    const app = buildApp();
    const a = await request(app).post(`${BASE}/entries`).set('x-test-uid', 'w1').send(validEntry);
    const b = await request(app).post(`${BASE}/entries`).set('x-test-uid', 'w1').send(validEntry);
    expect(a.status).toBe(201);
    expect(b.status).toBe(201);
    expect(a.body.folio).not.toBe(b.body.folio);
    expect(b.body.sequenceNumber).toBe(a.body.sequenceNumber + 1);
  });
});

describe('GET /sitebook/:projectId/entry/:folio', () => {
  it('404 for an unknown folio', async () => {
    const res = await request(buildApp())
      .get(`${BASE}/entry/SB-2026-999999`)
      .set('x-test-uid', 'w1');
    expect(res.status).toBe(404);
    expect(res.body.error).toBe('not_found');
  });

  it('200 returns a previously-created entry by folio', async () => {
    const app = buildApp();
    const created = await request(app)
      .post(`${BASE}/entries`)
      .set('x-test-uid', 'w1')
      .send(validEntry);
    const folio = created.body.folio as string;
    const res = await request(app).get(`${BASE}/entry/${folio}`).set('x-test-uid', 'w1');
    expect(res.status).toBe(200);
    expect(res.body.folio).toBe(folio);
    expect(res.body.description).toBe(validEntry.description);
  });
});

describe('GET /sitebook/:projectId/entries', () => {
  it('400 on an out-of-range year', async () => {
    const res = await request(buildApp())
      .get(`${BASE}/entries?year=1999`)
      .set('x-test-uid', 'w1');
    expect(res.status).toBe(400);
    expect(res.body.error).toBe('invalid_year');
  });

  it('200 lists entries for the year with a count', async () => {
    const app = buildApp();
    await request(app).post(`${BASE}/entries`).set('x-test-uid', 'w1').send(validEntry);
    const res = await request(app).get(`${BASE}/entries?year=2026`).set('x-test-uid', 'w1');
    expect(res.status).toBe(200);
    expect(res.body.year).toBe(2026);
    expect(res.body.count).toBeGreaterThanOrEqual(1);
    expect(Array.isArray(res.body.entries)).toBe(true);
  });
});

describe('POST /sitebook/:projectId/entries — description length parity (P102-01)', () => {
  it('400 for 15 and 19 chars, 201 for 20 chars', async () => {
    const app = buildApp();
    const r15 = await request(app)
      .post(`${BASE}/entries`)
      .set('x-test-uid', 'w1')
      .send({ ...validEntry, description: 'a'.repeat(15) });
    expect(r15.status).toBe(400);

    const r19 = await request(app)
      .post(`${BASE}/entries`)
      .set('x-test-uid', 'w1')
      .send({ ...validEntry, description: 'a'.repeat(19) });
    expect(r19.status).toBe(400);

    const r20 = await request(app)
      .post(`${BASE}/entries`)
      .set('x-test-uid', 'w1')
      .send({ ...validEntry, description: 'a'.repeat(20) });
    expect(r20.status).toBe(201);
    expect(r20.body.folio).toBe('SB-2026-000001');
  });
});

describe('POST /sitebook/:projectId/entries — ZK emission & located_in edge (PR F9-1)', () => {
  it('emits site-* (structural) + libro-obras-entry (event) and located_in edge without PII', async () => {
    const app = buildApp();
    const res = await request(app)
      .post(`${BASE}/entries`)
      .set('x-test-uid', 'boss')
      .set('x-test-role', 'supervisor')
      .send({
        kind: 'inspection',
        occurredAt: '2026-05-30T10:00:00.000Z',
        location: 'Zona ATEX Estanque Norte',
        description: 'Inspección de estanqueidades y tierra de protección sin fugas.',
        involvedWorkerUids: ['worker-secret-uid'],
      });
    expect(res.status).toBe(201);

    const dump = H.db!._dump();
    const nodes = Object.entries(dump)
      .filter(([k]) => k.startsWith('nodes/'))
      .map(([, v]) => v);
    const siteNode = nodes.find(
      (n) => (n.metadata as Record<string, unknown> | undefined)?.canonicalKind === 'site-zona-explosion-atex',
    );
    const entryNode = nodes.find(
      (n) => (n.metadata as Record<string, unknown> | undefined)?.canonicalKind === 'libro-obras-entry',
    );
    expect(siteNode).toBeTruthy();
    expect(entryNode).toBeTruthy();
    expect(siteNode?.graphLayer).toBe('structural');
    expect(entryNode?.graphLayer).toBe('event');

    for (const node of [siteNode, entryNode]) {
      const payloadView = JSON.stringify({
        title: node?.title,
        description: node?.description,
        metadata: node?.metadata,
        tags: node?.tags,
      });
      expect(payloadView).not.toContain('worker-secret-uid');
      expect(payloadView).not.toContain('boss');
    }

    const edges = Object.entries(dump)
      .filter(([k]) => k.startsWith('tenants/t1/zettelkasten_edges/'))
      .map(([, v]) => v);
    const locatedIn = edges.find(
      (e) => e.type === 'located_in' && e.projectId === 'p1',
    );
    expect(locatedIn).toBeTruthy();
    expect(locatedIn?.fromNodeId).toBeTruthy();
    expect(locatedIn?.toNodeId).toBeTruthy();
  });
});
