// Real-router supertest for F.6 offline-first inspections + P42-01 checklist validation.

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
    (req as Request & { user: { uid: string } }).user = { uid };
    next();
  },
}));
vi.mock('../../server/middleware/validate.js', () => ({
  validate: () => (_req: Request, _res: Response, next: NextFunction) => next(),
}));
vi.mock('../../server/middleware/captureRouteError.js', () => ({ captureRouteError: vi.fn() }));
vi.mock('../../utils/logger.js', () => ({
  logger: { error: vi.fn(), warn: vi.fn(), info: vi.fn(), debug: vi.fn() },
}));
vi.mock('../../services/auth/projectMembership.js', async (orig) => {
  const actual = (await orig()) as Record<string, unknown>;
  return { ...actual, assertProjectMember: vi.fn(async () => undefined) };
});

import inspRouter from '../../server/routes/offlineInspections.js';
import { createFakeFirestore } from '../helpers/fakeFirestore';
import { assertProjectMember, ProjectMembershipError } from '../../services/auth/projectMembership.js';

function buildApp() {
  const app = express();
  app.use(express.json());
  app.use('/api/sprint-k', inspRouter);
  return app;
}
const INSP = 'tenants/t1/projects/p1/inspections';
const uid = { 'x-test-uid': 'u1' };
const obs = (id: string) => `/api/sprint-k/p1/inspections/${id}/observations`;

beforeEach(() => {
  vi.mocked(assertProjectMember).mockReset().mockResolvedValue(undefined as never);
  H.db = createFakeFirestore();
  H.db._seed('projects/p1', { tenantId: 't1' });
});

describe('GET list + start', () => {
  it('401 / 403 gates', async () => {
    expect((await request(buildApp()).get('/api/sprint-k/p1/inspections')).status).toBe(401);
    vi.mocked(assertProjectMember).mockRejectedValueOnce(new ProjectMembershipError('nope'));
    expect((await request(buildApp()).get('/api/sprint-k/p1/inspections').set(uid)).status).toBe(403);
  });

  it('lists inspections filtered by status', async () => {
    H.db!._seed(`${INSP}/i1`, { status: 'in_progress', startedAt: '2026-05-02', observations: [] });
    H.db!._seed(`${INSP}/i2`, { status: 'completed', startedAt: '2026-05-01', observations: [] });
    const res = await request(buildApp()).get('/api/sprint-k/p1/inspections?status=completed').set(uid);
    expect(res.status).toBe(200);
    expect(res.body.inspections.map((i: { id: string }) => i.id)).toEqual(['i2']);
  });

  it('POST start creates a new inspection (201) and is idempotent on retry (200)', async () => {
    const body = { id: 'insp1', templateId: 'tpl', responsibleUid: 'r1' };
    const first = await request(buildApp()).post('/api/sprint-k/p1/inspections').set(uid).send(body);
    expect(first.status).toBe(201);
    expect(first.body.inspection.status).toBe('in_progress');
    const retry = await request(buildApp()).post('/api/sprint-k/p1/inspections').set(uid).send(body);
    expect(retry.status).toBe(200);
  });
});

describe('POST observation — 3-way idempotency (transactional)', () => {
  beforeEach(() => {
    H.db!._seed(`${INSP}/i1`, {
      id: 'i1', templateId: 't', responsibleUid: 'r', status: 'in_progress',
      startedAt: '2026-05-01', startedBy: 'u1', observations: [],
    });
  });

  it('appends a new observation (201)', async () => {
    const res = await request(buildApp()).post(obs('i1')).set(uid).send({ observationId: 'o1', notes: 'grieta' });
    expect(res.status).toBe(201);
    const stored = H.db!._dump()[`${INSP}/i1`] as { observations: unknown[] };
    expect(stored.observations).toHaveLength(1);
  });

  it('same observationId + identical content → 200 duplicate (no double append)', async () => {
    H.db!._seed(`${INSP}/i1`, {
      id: 'i1', status: 'in_progress', startedAt: '2026-05-01', startedBy: 'u1',
      observations: [{ observationId: 'o1', notes: 'grieta', recordedAt: '2026-05-01', recordedBy: 'u1' }],
    });
    const res = await request(buildApp()).post(obs('i1')).set(uid).send({ observationId: 'o1', notes: 'grieta' });
    expect(res.status).toBe(200);
    const stored = H.db!._dump()[`${INSP}/i1`] as { observations: unknown[] };
    expect(stored.observations).toHaveLength(1);
  });

  it('same observationId + different content → 409 id_conflict', async () => {
    H.db!._seed(`${INSP}/i1`, {
      id: 'i1', status: 'in_progress', startedAt: '2026-05-01', startedBy: 'u1',
      observations: [{ observationId: 'o1', notes: 'grieta', recordedAt: '2026-05-01', recordedBy: 'u1' }],
    });
    const res = await request(buildApp()).post(obs('i1')).set(uid).send({ observationId: 'o1', notes: 'OTRA COSA' });
    expect(res.status).toBe(409);
    expect(res.body.error).toBe('observation_id_conflict');
  });

  it('404 for a missing inspection', async () => {
    const res = await request(buildApp()).post(obs('missing')).set(uid).send({ observationId: 'o1' });
    expect(res.status).toBe(404);
  });

  it('409 when adding a new observation to an already-completed inspection', async () => {
    H.db!._seed(`${INSP}/done`, { id: 'done', status: 'completed', startedAt: '2026-05-01', startedBy: 'u1', observations: [] });
    const res = await request(buildApp()).post(obs('done')).set(uid).send({ observationId: 'new1', notes: 'tarde' });
    expect(res.status).toBe(409);
    expect(res.body.error).toBe('inspection_already_completed');
  });
});

describe('POST complete — P42-01 checklist validation & legacy compat', () => {
  it('completes an inspection with custom/unknown templateId (legacy compat) and is idempotent', async () => {
    H.db!._seed(`${INSP}/i1`, {
      id: 'i1',
      templateId: 'tpl_custom_legacy',
      status: 'in_progress',
      startedAt: '2026-05-01',
      startedBy: 'u1',
      observations: [],
    });
    const res = await request(buildApp()).post('/api/sprint-k/p1/inspections/i1/complete').set(uid).send({});
    expect(res.status).toBe(200);
    expect(res.body.inspection.status).toBe('completed');
    const retry = await request(buildApp()).post('/api/sprint-k/p1/inspections/i1/complete').set(uid).send({});
    expect(retry.status).toBe(200);
  });

  it('P42-01: rejects completing a known template with empty or partial checklist (400 incomplete_checklist + missing)', async () => {
    H.db!._seed(`${INSP}/i_empty`, {
      id: 'i_empty',
      templateId: 'tpl_epp_v1',
      responsibleUid: 'u1',
      status: 'in_progress',
      startedAt: '2026-05-01',
      startedBy: 'u1',
      observations: [],
    });
    const emptyRes = await request(buildApp())
      .post('/api/sprint-k/p1/inspections/i_empty/complete')
      .set(uid)
      .send({});
    expect(emptyRes.status).toBe(400);
    expect(emptyRes.body.error).toBe('incomplete_checklist');
    expect(emptyRes.body.missing).toEqual(['epp_1', 'epp_2', 'epp_3', 'epp_4', 'epp_5']);

    // Partial: 2 items answered → still 400 with remaining 3 missing.
    H.db!._seed(`${INSP}/i_partial`, {
      id: 'i_partial',
      templateId: 'tpl_epp_v1',
      responsibleUid: 'u1',
      status: 'in_progress',
      startedAt: '2026-05-01',
      startedBy: 'u1',
      observations: [
        { observationId: 'o1', itemId: 'epp_1', recordedAt: '2026-05-01', recordedBy: 'u1' },
        { observationId: 'o2', itemId: 'epp_2', recordedAt: '2026-05-01', recordedBy: 'u1' },
      ],
    });
    const partialRes = await request(buildApp())
      .post('/api/sprint-k/p1/inspections/i_partial/complete')
      .set(uid)
      .send({});
    expect(partialRes.status).toBe(400);
    expect(partialRes.body.error).toBe('incomplete_checklist');
    expect(partialRes.body.missing).toEqual(['epp_3', 'epp_4', 'epp_5']);
  });

  it('P42-01: completes a known template (200) once all required items are answered', async () => {
    H.db!._seed(`${INSP}/i_full`, {
      id: 'i_full',
      templateId: 'tpl_epp_v1',
      responsibleUid: 'u1',
      status: 'in_progress',
      startedAt: '2026-05-01',
      startedBy: 'u1',
      observations: ['epp_1', 'epp_2', 'epp_3', 'epp_4', 'epp_5'].map((itemId, idx) => ({
        observationId: `o_${idx}`,
        itemId,
        notes: 'Sí',
        recordedAt: '2026-05-01',
        recordedBy: 'u1',
      })),
    });
    const res = await request(buildApp())
      .post('/api/sprint-k/p1/inspections/i_full/complete')
      .set(uid)
      .send({});
    expect(res.status).toBe(200);
    expect(res.body.inspection.status).toBe('completed');
  });

  it('404 completing a missing inspection', async () => {
    const res = await request(buildApp()).post('/api/sprint-k/p1/inspections/missing/complete').set(uid).send({});
    expect(res.status).toBe(404);
  });

  // ── P42-01 follow-up: the checklist answer is a structured field ──────────
  // Before this, the route rebuilt every observation as response 'yes' and the
  // real answer only survived as prose inside `notes` — a "No" (hallazgo) was
  // indistinguishable from a "Sí" for any machine consumer (P42-07).

  it('persists checklistAnswer (yes/no/na) on the observation and rejects an invalid value', async () => {
    H.db!._seed(`${INSP}/i_ans`, {
      id: 'i_ans',
      templateId: 'tpl_epp_v1',
      responsibleUid: 'u1',
      status: 'in_progress',
      startedAt: '2026-05-01',
      startedBy: 'u1',
      observations: [],
    });

    const ok = await request(buildApp())
      .post('/api/sprint-k/p1/inspections/i_ans/observations')
      .set(uid)
      .send({
        observationId: 'obs_no',
        itemId: 'epp_1',
        checklistAnswer: 'no',
        notes: 'Guantes rotos',
        recordedAt: '2026-05-01T10:00:00.000Z',
      });
    expect(ok.status).toBe(201);
    expect(ok.body.observation.checklistAnswer).toBe('no');

    const doc = H.db!.doc(`tenants/t1/projects/p1/inspections/i_ans`);
    const stored = (doc as unknown as { data?: () => Record<string, unknown> }).data?.();
    if (stored) {
      const obs = (stored.observations as Array<Record<string, unknown>>)[0];
      expect(obs.checklistAnswer).toBe('no');
    }

    // The suite mocks `validate` to a no-op, so exercise the real schema
    // directly: an out-of-vocabulary answer must never be persisted.
    const { inspectionObservationSchema } = await import('../../server/routes/offlineInspections.js');
    expect(
      inspectionObservationSchema.safeParse({
        observationId: 'obs_bad',
        itemId: 'epp_2',
        checklistAnswer: 'quizas',
      }).success,
    ).toBe(false);
    expect(
      inspectionObservationSchema.safeParse({
        observationId: 'obs_ok',
        itemId: 'epp_2',
        checklistAnswer: 'na',
      }).success,
    ).toBe(true);
  });

  it('keeps legacy rows valid: an observation without checklistAnswer still counts as answered', async () => {
    H.db!._seed(`${INSP}/i_legacy_ans`, {
      id: 'i_legacy_ans',
      templateId: 'tpl_epp_v1',
      responsibleUid: 'u1',
      status: 'in_progress',
      startedAt: '2026-05-01',
      startedBy: 'u1',
      observations: ['epp_1', 'epp_2', 'epp_3', 'epp_4', 'epp_5'].map((itemId, idx) => ({
        observationId: `ol_${idx}`,
        itemId,
        notes: 'Sí',
        recordedAt: '2026-05-01',
        recordedBy: 'u1',
      })),
    });
    const res = await request(buildApp())
      .post('/api/sprint-k/p1/inspections/i_legacy_ans/complete')
      .set(uid)
      .send({});
    expect(res.status).toBe(200);
    expect(res.body.inspection.status).toBe('completed');
  });

  it('PR F9-2: emits canonical inspection ZK node on completion without leaking worker/responsible UID', async () => {
    H.db!._seed(`${INSP}/i_zk_emit`, {
      id: 'i_zk_emit',
      templateId: 'tpl_loto_v1',
      responsibleUid: 'secret-responsible-uid',
      status: 'in_progress',
      startedAt: '2026-05-01',
      startedBy: 'secret-worker-uid',
      observations: ['loto_1', 'loto_2', 'loto_3', 'loto_4', 'loto_5', 'loto_6'].map((itemId, idx) => ({
        observationId: `ol_${idx}`,
        itemId,
        checklistAnswer: 'yes',
        recordedAt: '2026-05-01',
        recordedBy: 'secret-worker-uid',
      })),
    });
    const res = await request(buildApp())
      .post('/api/sprint-k/p1/inspections/i_zk_emit/complete')
      .set(uid)
      .send({});
    expect(res.status).toBe(200);

    const nodes = Object.entries(H.db!._dump())
      .filter(([k]) => k.startsWith('nodes/'))
      .map(([, v]) => v);
    const inspNode = nodes.find(
      (n) => (n.metadata as Record<string, unknown> | undefined)?.canonicalKind === 'inspection-equipment',
    );
    expect(inspNode).toBeTruthy();
    expect(inspNode?.graphLayer).toBe('event');

    const payloadView = JSON.stringify({
      title: inspNode?.title,
      description: inspNode?.description,
      metadata: inspNode?.metadata,
      tags: inspNode?.tags,
    });
    expect(payloadView).not.toContain('secret-responsible-uid');
    expect(payloadView).not.toContain('secret-worker-uid');
  });
});
