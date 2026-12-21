// Real-router supertest for GET /api/sprint-k/:projectId/pre-shift-risk
// (src/server/routes/preShiftRisk.ts — 453 LOC, F.21 pre-shift panel).
//
// The endpoint is a pure GET: verifyAuth → assertProjectMember → resolveTenantId
// → parallel Firestore reads → composeShiftRiskPanel.  No idempotency key, no
// rate limiter, no Zod safeParse.  Dynamic imports of `composeShiftRiskPanel`
// and `normalizeSeverity` are mocked at their canonical module specifiers so
// vitest intercepts the `await import(...)` calls inside the handler.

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

// verifyAuth: set req.user from x-test-uid; 401 if absent.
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
      tenantId: req.header('x-test-tenant') || undefined,
    };
    next();
  },
}));

// assertProjectMember: pass-through (project membership is seeded in Firestore).
// The route calls assertProjectMember(callerUid, projectId, getFirestore()),
// which reads db.collection('projects').doc(projectId). We seed the project doc
// so the real implementation resolves. For the 403 path we DON'T seed the doc —
// real impl throws ProjectMembershipError (project not found).
vi.mock('../../services/auth/projectMembership.js', async () => {
  const real = await import('../../services/auth/projectMembership.js');
  return real; // use real implementation; membership is determined by seeded data
});

vi.mock('../../utils/logger.js', () => ({
  logger: { error: vi.fn(), warn: vi.fn(), info: vi.fn(), debug: vi.fn() },
}));

vi.mock('../../server/middleware/captureRouteError.js', () => ({
  captureRouteError: vi.fn(),
}));

vi.mock('../../services/observability/index.js', () => ({
  getErrorTracker: () => ({ captureException: vi.fn() }),
}));

// Dynamic imports mocked at the exact specifiers the route uses.
vi.mock('../../services/shiftRiskPanel/preShiftRiskComposer.js', () => ({
  composeShiftRiskPanel: vi.fn(() => ({
    projectId: 'p1',
    shift: 'day',
    date: '2026-05-30',
    riskScore: 20,
    level: 'green',
    factors: [],
    topRecommendations: [],
    recommendDelayShiftStart: false,
  })),
}));

vi.mock('../../services/incidentBundle/incidentEvidenceBundle.js', () => ({
  normalizeSeverity: vi.fn((raw: string) => {
    const map: Record<string, string> = { alto: 'high', bajo: 'low', critico: 'critical' };
    return map[raw.toLowerCase()] ?? raw;
  }),
}));

import preShiftRiskRouter from '../../server/routes/preShiftRisk.js';
import { createFakeFirestore } from '../helpers/fakeFirestore';
import { composeShiftRiskPanel } from '../../services/shiftRiskPanel/preShiftRiskComposer.js';

import { getFirestore } from 'firebase-admin/firestore';
const PROJECT_ID = 'p1';
const CALLER_UID = 'worker-1';
const TENANT_ID = 't1';

/** Base URL that matches server.ts: app.use('/api/sprint-k', preShiftRiskRouter) */
const GET_URL = `/api/sprint-k/${PROJECT_ID}/pre-shift-risk`;

function buildApp() {
  const app = express();
  app.use(express.json());
  app.use('/api/sprint-k', preShiftRiskRouter);
  return app;
}

/** Seed a valid project doc with tenantId so guard() passes. */
function seedProject(overrides: Record<string, unknown> = {}) {
  H.db!._seed(`projects/${PROJECT_ID}`, {
    tenantId: TENANT_ID,
    members: [CALLER_UID],
    createdBy: CALLER_UID,
    emergencyBrigadeReady: false,
    ...overrides,
  });
}

beforeEach(() => {
  H.db = createFakeFirestore();
  vi.mocked(composeShiftRiskPanel).mockClear();
  vi.mocked(composeShiftRiskPanel).mockReturnValue({
    projectId: PROJECT_ID,
    shift: 'day',
    date: '2026-05-30',
    riskScore: 20,
    level: 'green',
    factors: [],
    topRecommendations: [],
    recommendDelayShiftStart: false,
  });
});

// ── Auth gate ────────────────────────────────────────────────────────────

describe('GET /:projectId/pre-shift-risk — auth gate', () => {
  it('401 when no x-test-uid header', async () => {
    const res = await request(buildApp()).get(GET_URL);
    expect(res.status).toBe(401);
    expect(res.body.error).toBe('unauthorized');
  });
});

// ── Project membership gate ──────────────────────────────────────────────

describe('GET /:projectId/pre-shift-risk — membership gate', () => {
  it('403 when caller is not a member of the project', async () => {
    // Project exists but members list does NOT include the caller uid.
    H.db!._seed(`projects/${PROJECT_ID}`, {
      tenantId: TENANT_ID,
      members: ['someone-else'],
      createdBy: 'another-user',
    });
    const res = await request(buildApp())
      .get(GET_URL)
      .set('x-test-uid', CALLER_UID);
    expect(res.status).toBe(403);
    expect(res.body.error).toBe('forbidden');
  });

  it('403 when the project document does not exist', async () => {
    // Nothing seeded — assertProjectMember will throw ProjectMembershipError.
    const res = await request(buildApp())
      .get(GET_URL)
      .set('x-test-uid', CALLER_UID);
    expect(res.status).toBe(403);
    expect(res.body.error).toBe('forbidden');
  });
});

// ── Tenant resolution gate ───────────────────────────────────────────────

describe('GET /:projectId/pre-shift-risk — tenant resolution', () => {
  it('404 when project has no tenantId (and members subcollection has no tenantId)', async () => {
    // Seed a project doc WITHOUT tenantId — caller IS a member (members array).
    H.db!._seed(`projects/${PROJECT_ID}`, {
      members: [CALLER_UID],
      createdBy: CALLER_UID,
      // intentionally no tenantId
    });
    const res = await request(buildApp())
      .get(GET_URL)
      .set('x-test-uid', CALLER_UID);
    expect(res.status).toBe(404);
    expect(res.body.error).toBe('tenant_not_found');
  });

  it('404 when tenantId comes from members subcollection but is missing there too', async () => {
    // Seed a project without tenantId at doc level.
    H.db!._seed(`projects/${PROJECT_ID}`, {
      members: [CALLER_UID],
      createdBy: CALLER_UID,
    });
    // Seed a members subcollection doc with no tenantId field.
    H.db!._seed(`projects/${PROJECT_ID}/members/m1`, {
      uid: CALLER_UID,
      // no tenantId
    });
    const res = await request(buildApp())
      .get(GET_URL)
      .set('x-test-uid', CALLER_UID);
    expect(res.status).toBe(404);
    expect(res.body.error).toBe('tenant_not_found');
  });
});

// ── Happy path ───────────────────────────────────────────────────────────

describe('GET /:projectId/pre-shift-risk — happy path', () => {
  it('200 returns { panel } with default shift=day and today date', async () => {
    seedProject();
    const res = await request(buildApp())
      .get(GET_URL)
      .set('x-test-uid', CALLER_UID);
    expect(res.status).toBe(200);
    expect(res.body).toHaveProperty('panel');
    expect(res.body.panel.projectId).toBe(PROJECT_ID);
    expect(res.body.panel.level).toBe('green');
    expect(typeof res.body.panel.riskScore).toBe('number');
  });

  it('passes composeShiftRiskPanel the correct projectId and shift=day by default', async () => {
    seedProject();
    await request(buildApp())
      .get(GET_URL)
      .set('x-test-uid', CALLER_UID);
    expect(vi.mocked(composeShiftRiskPanel)).toHaveBeenCalledTimes(1);
    const args = vi.mocked(composeShiftRiskPanel).mock.calls[0][0];
    expect(args.projectId).toBe(PROJECT_ID);
    expect(args.shift).toBe('day');
  });

  it('passes shift=night when ?shift=night', async () => {
    seedProject();
    await request(buildApp())
      .get(`${GET_URL}?shift=night`)
      .set('x-test-uid', CALLER_UID);
    const args = vi.mocked(composeShiftRiskPanel).mock.calls[0][0];
    expect(args.shift).toBe('night');
  });

  it('passes shift=evening when ?shift=evening', async () => {
    seedProject();
    await request(buildApp())
      .get(`${GET_URL}?shift=evening`)
      .set('x-test-uid', CALLER_UID);
    const args = vi.mocked(composeShiftRiskPanel).mock.calls[0][0];
    expect(args.shift).toBe('evening');
  });

  it('falls back to shift=day for invalid ?shift= value', async () => {
    seedProject();
    await request(buildApp())
      .get(`${GET_URL}?shift=bogus`)
      .set('x-test-uid', CALLER_UID);
    const args = vi.mocked(composeShiftRiskPanel).mock.calls[0][0];
    expect(args.shift).toBe('day');
  });

  it('accepts ?date=YYYY-MM-DD and passes it to composeShiftRiskPanel', async () => {
    seedProject();
    await request(buildApp())
      .get(`${GET_URL}?date=2026-06-01`)
      .set('x-test-uid', CALLER_UID);
    const args = vi.mocked(composeShiftRiskPanel).mock.calls[0][0];
    expect(args.date).toBe('2026-06-01');
  });

  it('falls back to today when ?date= is not a valid YYYY-MM-DD', async () => {
    seedProject();
    await request(buildApp())
      .get(`${GET_URL}?date=not-a-date`)
      .set('x-test-uid', CALLER_UID);
    const args = vi.mocked(composeShiftRiskPanel).mock.calls[0][0];
    // Must be a valid YYYY-MM-DD string (today's date used as fallback)
    expect(/^\d{4}-\d{2}-\d{2}$/.test(args.date)).toBe(true);
  });

  it('passes emergencyBrigadeReady=true from project doc', async () => {
    seedProject({ emergencyBrigadeReady: true });
    await request(buildApp())
      .get(GET_URL)
      .set('x-test-uid', CALLER_UID);
    const args = vi.mocked(composeShiftRiskPanel).mock.calls[0][0];
    expect(args.emergencyBrigadeReady).toBe(true);
  });

  it('passes emergencyBrigadeReady=false when project doc has no such field', async () => {
    // Seed without emergencyBrigadeReady
    H.db!._seed(`projects/${PROJECT_ID}`, {
      tenantId: TENANT_ID,
      members: [CALLER_UID],
      createdBy: CALLER_UID,
    });
    await request(buildApp())
      .get(GET_URL)
      .set('x-test-uid', CALLER_UID);
    const args = vi.mocked(composeShiftRiskPanel).mock.calls[0][0];
    expect(args.emergencyBrigadeReady).toBe(false);
  });
});

// ── Worker data reads ────────────────────────────────────────────────────

describe('GET /:projectId/pre-shift-risk — worker data', () => {
  it('passes workers with resolved hireDate paths (hireDate field)', async () => {
    seedProject();
    const hireDate = '2023-01-15';
    H.db!._seed(`projects/${PROJECT_ID}/workers/w1`, {
      fullName: 'Juan Pérez',
      fatigueRisk: 'high',
      hireDate,
    });
    await request(buildApp())
      .get(GET_URL)
      .set('x-test-uid', CALLER_UID);
    const args = vi.mocked(composeShiftRiskPanel).mock.calls[0][0];
    expect(args.workers).toHaveLength(1);
    expect(args.workers[0].fatigueRisk).toBe('high');
    expect(args.workers[0].fullName).toBe('Juan Pérez');
    expect(typeof args.workers[0].daysSinceHire).toBe('number');
    expect(args.workers[0].daysSinceHire).toBeGreaterThan(0);
  });

  it('uses joinedAt fallback when hireDate absent', async () => {
    seedProject();
    H.db!._seed(`projects/${PROJECT_ID}/workers/w2`, {
      displayName: 'María López',
      fatigueRisk: 'low',
      joinedAt: '2024-03-01',
    });
    await request(buildApp())
      .get(GET_URL)
      .set('x-test-uid', CALLER_UID);
    const args = vi.mocked(composeShiftRiskPanel).mock.calls[0][0];
    expect(args.workers[0].daysSinceHire).toBeGreaterThan(0);
  });

  it('sets daysSinceHire=null (unknown, not 999 veteran) when no hire date field exists', async () => {
    seedProject();
    H.db!._seed(`projects/${PROJECT_ID}/workers/w3`, {
      name: 'Sin Fecha',
      fatigueRisk: 'low',
    });
    await request(buildApp())
      .get(GET_URL)
      .set('x-test-uid', CALLER_UID);
    const args = vi.mocked(composeShiftRiskPanel).mock.calls[0][0];
    expect(args.workers[0].daysSinceHire).toBeNull();
  });

  it('leaves fatigueRisk=undefined (unknown, not low) for unknown or missing values', async () => {
    seedProject();
    H.db!._seed(`projects/${PROJECT_ID}/workers/w4`, {
      fullName: 'Sin Riesgo',
      fatigueRisk: 'unknown-value',
    });
    await request(buildApp())
      .get(GET_URL)
      .set('x-test-uid', CALLER_UID);
    const args = vi.mocked(composeShiftRiskPanel).mock.calls[0][0];
    expect(args.workers[0].fatigueRisk).toBeUndefined();
  });

  it('preserves optional fatigueUpdatedAt and fatigueSource when present on worker doc', async () => {
    seedProject();
    H.db!._seed(`projects/${PROJECT_ID}/workers/w5`, {
      fullName: 'Con Trazabilidad',
      fatigueRisk: 'moderate',
      fatigueUpdatedAt: '2026-06-01T06:00:00.000Z',
      fatigueSource: 'wearable',
      hireDate: '2024-01-01',
    });
    await request(buildApp())
      .get(GET_URL)
      .set('x-test-uid', CALLER_UID);
    const args = vi.mocked(composeShiftRiskPanel).mock.calls[0][0];
    expect(args.workers[0].fatigueRisk).toBe('moderate');
    expect(args.workers[0].fatigueUpdatedAt).toBe('2026-06-01T06:00:00.000Z');
    expect(args.workers[0].fatigueSource).toBe('wearable');
  });

  it('composer keeps critical fatigue weight 25 and reports unknown fatigue/hireDate without altering score or counting as newbie', async () => {
    seedProject({ emergencyBrigadeReady: true });
    H.db!._seed(`projects/${PROJECT_ID}/workers/w-crit`, {
      fullName: 'Operador Crítico',
      fatigueRisk: 'critical',
      hireDate: '2022-01-01',
    });
    H.db!._seed(`projects/${PROJECT_ID}/workers/w-unk`, {
      fullName: 'Sin Datos',
      // no fatigueRisk and no hireDate
    });

    const actual = await vi.importActual<
      typeof import('../../services/shiftRiskPanel/preShiftRiskComposer.js')
    >('../../services/shiftRiskPanel/preShiftRiskComposer.js');
    vi.mocked(composeShiftRiskPanel).mockImplementationOnce(actual.composeShiftRiskPanel);

    const res = await request(buildApp())
      .get(GET_URL)
      .set('x-test-uid', CALLER_UID);
    expect(res.status).toBe(200);

    const factors = res.body.panel.factors as Array<{ id: string; label: string; weight: number }>;
    const fatigue = factors.find((f) => f.id === 'fatigue');
    const fatigueUnknown = factors.find((f) => f.id === 'fatigue-unknown');
    const hireDateUnknown = factors.find((f) => f.id === 'hire-date-unknown');
    const newWorkers = factors.find((f) => f.id === 'new-workers');

    expect(fatigue).toBeDefined();
    expect(fatigue!.weight).toBe(25);
    expect(fatigue!.label).toContain('1 trabajador(es) con fatiga alta/crítica');
    expect(fatigueUnknown).toMatchObject({
      id: 'fatigue-unknown',
      label: '1 trabajador(es) sin dato de fatiga',
      weight: 0,
    });
    expect(hireDateUnknown).toMatchObject({
      id: 'hire-date-unknown',
      weight: 0,
    });
    expect(newWorkers).toBeUndefined();
    // Unknown fatigue/hireDate add 0 weight and do not lower the critical fatigue score (25).
    expect(res.body.panel.riskScore).toBe(25);
  });
});

// ── Incident data reads ──────────────────────────────────────────────────

describe('GET /:projectId/pre-shift-risk — recent incidents', () => {
  it('includes incidents within the last 7 days', async () => {
    seedProject();
    const recentDate = new Date(Date.now() - 2 * 24 * 60 * 60 * 1000).toISOString();
    H.db!._seed(`incidents/i1`, {
      projectId: PROJECT_ID,
      severity: 'alto',
      occurredAt: recentDate,
    });
    await request(buildApp())
      .get(GET_URL)
      .set('x-test-uid', CALLER_UID);
    const args = vi.mocked(composeShiftRiskPanel).mock.calls[0][0];
    expect(args.recentIncidents).toHaveLength(1);
    expect(args.recentIncidents[0].id).toBe('i1');
    expect(typeof args.recentIncidents[0].occurredAt).toBe('string');
  });

  it('excludes incidents older than 7 days', async () => {
    seedProject();
    const oldDate = new Date(Date.now() - 10 * 24 * 60 * 60 * 1000).toISOString();
    H.db!._seed(`incidents/i2`, {
      projectId: PROJECT_ID,
      severity: 'low',
      occurredAt: oldDate,
    });
    await request(buildApp())
      .get(GET_URL)
      .set('x-test-uid', CALLER_UID);
    const args = vi.mocked(composeShiftRiskPanel).mock.calls[0][0];
    expect(args.recentIncidents).toHaveLength(0);
  });

  it('falls back to createdAt when occurredAt is absent', async () => {
    seedProject();
    const recentDate = new Date(Date.now() - 1 * 24 * 60 * 60 * 1000).toISOString();
    H.db!._seed(`incidents/i3`, {
      projectId: PROJECT_ID,
      severity: 'medium',
      createdAt: recentDate,
      // no occurredAt
    });
    await request(buildApp())
      .get(GET_URL)
      .set('x-test-uid', CALLER_UID);
    const args = vi.mocked(composeShiftRiskPanel).mock.calls[0][0];
    expect(args.recentIncidents).toHaveLength(1);
  });

  it('maps "sif" normalized severity to "critical"', async () => {
    // Override the normalizeSeverity mock for this test to return 'sif'
    const { normalizeSeverity } = await import(
      '../../services/incidentBundle/incidentEvidenceBundle.js'
    );
    vi.mocked(normalizeSeverity).mockReturnValueOnce('sif' as ReturnType<typeof normalizeSeverity>);
    seedProject();
    const recentDate = new Date(Date.now() - 1 * 24 * 60 * 60 * 1000).toISOString();
    H.db!._seed(`incidents/i4`, {
      projectId: PROJECT_ID,
      severity: 'SIF',
      occurredAt: recentDate,
    });
    await request(buildApp())
      .get(GET_URL)
      .set('x-test-uid', CALLER_UID);
    const args = vi.mocked(composeShiftRiskPanel).mock.calls[0][0];
    expect(args.recentIncidents).toHaveLength(1);
    expect(args.recentIncidents[0].severity).toBe('critical');
  });

  it('P56-05: orders by occurredAt desc so recent incidents beyond the first 200 seeded docs are returned and flags truncation', async () => {
    seedProject();
    const shiftDate = '2026-06-15';
    const shiftStartMs = Date.parse(`${shiftDate}T00:00:00.000Z`);
    const dayMs = 24 * 60 * 60 * 1000;

    // Seed 205 older incidents FIRST (outside [D-7d, D)) so an unordered limit(200)
    // would return only old docs and miss all recent ones.
    for (let i = 0; i < 205; i++) {
      H.db!._seed(`incidents/old-${String(i).padStart(3, '0')}`, {
        projectId: PROJECT_ID,
        severity: 'low',
        occurredAt: new Date(shiftStartMs - (30 + i) * dayMs).toISOString(),
      });
    }
    // Seed 5 recent incidents AFTER the first 200 docs, inside [D-7d, D).
    for (let i = 0; i < 5; i++) {
      H.db!._seed(`incidents/recent-${i}`, {
        projectId: PROJECT_ID,
        severity: 'high',
        occurredAt: new Date(shiftStartMs - (i + 1) * dayMs).toISOString(),
      });
    }

    const res = await request(buildApp())
      .get(`${GET_URL}?date=${shiftDate}`)
      .set('x-test-uid', CALLER_UID);

    expect(res.status).toBe(200);
    const args = vi.mocked(composeShiftRiskPanel).mock.calls[0][0];
    expect(args.recentIncidents.map((i) => i.id).sort()).toEqual([
      'recent-0',
      'recent-1',
      'recent-2',
      'recent-3',
      'recent-4',
    ]);
    expect(res.body.dataCompleteness).toEqual({
      complete: false,
      failedSources: ['incidents_truncated'],
    });
  });

  it('P56-05: marks dataCompleteness incomplete when exactly 200 incidents are returned', async () => {
    seedProject();
    const shiftDate = '2026-06-15';
    const shiftStartMs = Date.parse(`${shiftDate}T00:00:00.000Z`);
    const hourMs = 60 * 60 * 1000;

    for (let i = 0; i < 200; i++) {
      H.db!._seed(`incidents/exact-${String(i).padStart(3, '0')}`, {
        projectId: PROJECT_ID,
        severity: 'low',
        occurredAt: new Date(shiftStartMs - (i + 1) * hourMs).toISOString(),
      });
    }

    const res = await request(buildApp())
      .get(`${GET_URL}?date=${shiftDate}`)
      .set('x-test-uid', CALLER_UID);

    expect(res.status).toBe(200);
    expect(res.body.dataCompleteness).toEqual({
      complete: false,
      failedSources: ['incidents_truncated'],
    });
  });

  it('P56-05: keeps dataCompleteness complete when 199 incidents are returned', async () => {
    seedProject();
    const shiftDate = '2026-06-15';
    const shiftStartMs = Date.parse(`${shiftDate}T00:00:00.000Z`);
    const hourMs = 60 * 60 * 1000;

    for (let i = 0; i < 199; i++) {
      H.db!._seed(`incidents/under-${String(i).padStart(3, '0')}`, {
        projectId: PROJECT_ID,
        severity: 'low',
        occurredAt: new Date(shiftStartMs - (i + 1) * hourMs).toISOString(),
      });
    }

    const res = await request(buildApp())
      .get(`${GET_URL}?date=${shiftDate}`)
      .set('x-test-uid', CALLER_UID);

    expect(res.status).toBe(200);
    expect(res.body.dataCompleteness).toEqual({
      complete: true,
      failedSources: [],
    });
  });
});

describe('GET /:projectId/pre-shift-risk — selected UTC day incident window', () => {
  it.each([
    { date: '2026-05-20', lower: '2026-05-13' },
    { date: '2026-07-20', lower: '2026-07-13' },
    { date: '2026-06-01', lower: '2026-05-25' },
  ])('uses [date - 7 days, date) for $date rather than the execution clock', async ({ date, lower }) => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-06-01T12:00:00.000Z'));
    try {
      seedProject({ emergencyBrigadeReady: true });
      const start = Date.parse(`${lower}T00:00:00.000Z`);
      const end = Date.parse(`${date}T00:00:00.000Z`);
      expect(end - start).toBe(7 * 24 * 60 * 60 * 1000);
      const seed = (id: string, occurredAt: string, projectId = PROJECT_ID) =>
        H.db!._seed(`incidents/${id}`, { projectId, severity: 'high', occurredAt });
      seed('before-window', new Date(start - 1).toISOString());
      seed('at-lower-bound', new Date(start).toISOString());
      H.db!._seed('incidents/legacy-last-millisecond', {
        projectId: PROJECT_ID, severity: 'high', createdAt: end - 1,
      });
      seed('at-shift-start', new Date(end).toISOString());
      seed('after-shift-start', new Date(end + 1).toISOString());
      seed('execution-time-not-shift-time', new Date().toISOString());
      seed('foreign-project', new Date(start).toISOString(), 'other-project');
      seed('unparseable-date', 'not-a-date');
      const actual = await vi.importActual<typeof import('../../services/shiftRiskPanel/preShiftRiskComposer.js')>(
        '../../services/shiftRiskPanel/preShiftRiskComposer.js',
      );
      vi.mocked(composeShiftRiskPanel).mockImplementationOnce(actual.composeShiftRiskPanel);
      const res = await request(buildApp()).get(GET_URL).query({ date }).set('x-test-uid', CALLER_UID);
      expect(res.status).toBe(200);
      const input = vi.mocked(composeShiftRiskPanel).mock.calls[0][0];
      expect(input.recentIncidents.map((i) => i.id).sort()).toEqual([
        'at-lower-bound', 'legacy-last-millisecond',
      ]);
      expect(res.body.panel.date).toBe(date);
      expect(res.body.panel.factors).toHaveLength(1);
      expect(res.body.panel.factors[0]).toMatchObject({
        id: 'recent-incidents', label: '2 incidente(s) en últimos 7 días',
        recommendation: 'Revisar acciones correctivas pendientes + briefing al equipo.',
      });
      expect(res.body.panel.riskScore).toBe(res.body.panel.factors[0].weight);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('GET /:projectId/pre-shift-risk — impossible calendar dates', () => {
  it('still accepts a real leap day', async () => {
    seedProject();
    const res = await request(buildApp()).get(GET_URL).query({ date: '2024-02-29' }).set('x-test-uid', CALLER_UID);
    expect(res.status).toBe(200);
    expect(vi.mocked(composeShiftRiskPanel).mock.calls[0][0].date).toBe('2024-02-29');
  });

  it.each(['2026-13-01', '2026-00-01', '2026-01-00', '2026-02-29', '2026-04-31'])(
    'rejects %s without composing an apparently valid panel', async (date) => {
      seedProject();
      const res = await request(buildApp()).get(GET_URL).query({ date }).set('x-test-uid', CALLER_UID);
      expect(res.status).toBe(400);
      expect(res.body.error).toBe('invalid_shift_date');
      expect(res.body.panel).toBeUndefined();
      expect(composeShiftRiskPanel).not.toHaveBeenCalled();
      const { humanErrorFromBody, humanErrorMessage } = await import('../../lib/humanError');
      const message = humanErrorFromBody(res.body, res.status);
      expect(message).toBe('La fecha del turno no es válida. Selecciona una fecha real e intenta nuevamente.');
      expect(humanErrorMessage(new Error(message))).toBe(message);
    },
  );
});

// ── Equipment/asset reads ────────────────────────────────────────────────

describe('GET /:projectId/pre-shift-risk — equipment', () => {
  it('reads legacy assets and includes overdue maintenance', async () => {
    seedProject();
    const pastDate = new Date(Date.now() - 5 * 24 * 60 * 60 * 1000).toISOString();
    H.db!._seed(`assets/eq1`, {
      projectId: PROJECT_ID,
      code: 'EQ-001',
      nextMaintenanceAt: pastDate,
    });
    await request(buildApp())
      .get(GET_URL)
      .set('x-test-uid', CALLER_UID);
    const args = vi.mocked(composeShiftRiskPanel).mock.calls[0][0];
    const eq = args.equipment.find((e: { id: string }) => e.id === 'eq1');
    expect(eq).toBeDefined();
    expect(eq!.overdueMaintenance).toBe(true);
  });

  it('reads canonical tenant equipment and merges with legacy', async () => {
    seedProject();
    H.db!._seed(`tenants/${TENANT_ID}/projects/${PROJECT_ID}/equipment/eq2`, {
      code: 'EQ-002',
      nextMaintenanceAt: new Date(Date.now() + 30 * 24 * 60 * 60 * 1000).toISOString(),
    });
    await request(buildApp())
      .get(GET_URL)
      .set('x-test-uid', CALLER_UID);
    const args = vi.mocked(composeShiftRiskPanel).mock.calls[0][0];
    const eq = args.equipment.find((e: { id: string }) => e.id === 'eq2');
    expect(eq).toBeDefined();
    expect(eq!.overdueMaintenance).toBe(false);
  });
});

// ── Task reads ───────────────────────────────────────────────────────────

describe('GET /:projectId/pre-shift-risk — tasks', () => {
  it('includes critical tasks within the shift day window', async () => {
    seedProject();
    const today = new Date();
    today.setUTCHours(12, 0, 0, 0); // midday UTC, within shift day
    H.db!._seed(`tasks/t1`, {
      projectId: PROJECT_ID,
      category: 'maintenance',
      criticality: 'critical',
      plannedDate: today.toISOString(),
    });
    await request(buildApp())
      .get(GET_URL)
      .set('x-test-uid', CALLER_UID);
    const args = vi.mocked(composeShiftRiskPanel).mock.calls[0][0];
    const task = args.plannedTasks.find((t: { id: string }) => t.id === 't1');
    expect(task).toBeDefined();
    expect(task!.isCriticalTask).toBe(true);
  });

  it('marks isCriticalTask=true when isCriticalTask boolean field is true', async () => {
    seedProject();
    const today = new Date();
    today.setUTCHours(12, 0, 0, 0);
    H.db!._seed(`tasks/t2`, {
      projectId: PROJECT_ID,
      isCriticalTask: true,
      plannedDate: today.toISOString(),
    });
    await request(buildApp())
      .get(GET_URL)
      .set('x-test-uid', CALLER_UID);
    const args = vi.mocked(composeShiftRiskPanel).mock.calls[0][0];
    const task = args.plannedTasks.find((t: { id: string }) => t.id === 't2');
    expect(task!.isCriticalTask).toBe(true);
  });

  it('excludes tasks outside the shift date window when planned 2 days ahead', async () => {
    seedProject();
    const futureDay = new Date(Date.now() + 2 * 24 * 60 * 60 * 1000);
    futureDay.setUTCHours(12, 0, 0, 0);
    H.db!._seed(`tasks/t3`, {
      projectId: PROJECT_ID,
      criticality: 'high',
      plannedDate: futureDay.toISOString(),
    });
    await request(buildApp())
      .get(`${GET_URL}?date=2026-05-30`) // fixed date: 2 days behind
      .set('x-test-uid', CALLER_UID);
    const args = vi.mocked(composeShiftRiskPanel).mock.calls[0][0];
    const task = args.plannedTasks.find((t: { id: string }) => t.id === 't3');
    expect(task).toBeUndefined();
  });
});

// ── Weather / environment reads ──────────────────────────────────────────

describe('GET /:projectId/pre-shift-risk — weather env', () => {
  it('reads rainProbability from global_context/environment doc', async () => {
    seedProject();
    H.db!._seed('global_context/environment', {
      rainProbability: 0.85,
      windSpeedMs: 12,
      uvIndex: 5,
      temperatureC: 28,
      visibilityKm: 8,
    });
    await request(buildApp())
      .get(GET_URL)
      .set('x-test-uid', CALLER_UID);
    const args = vi.mocked(composeShiftRiskPanel).mock.calls[0][0];
    expect(args.weather.rainProbability).toBe(0.85);
    expect(args.weather.windSpeedMs).toBe(12);
    expect(args.weather.uvIndex).toBe(5);
    expect(args.weather.temperatureC).toBe(28);
    expect(args.weather.visibilityKm).toBe(8);
  });

  it('converts visibilityMeters to km when visibilityKm is absent', async () => {
    seedProject();
    H.db!._seed('global_context/environment', {
      visibility: 5000, // meters (OpenWeather style)
    });
    await request(buildApp())
      .get(GET_URL)
      .set('x-test-uid', CALLER_UID);
    const args = vi.mocked(composeShiftRiskPanel).mock.calls[0][0];
    expect(args.weather.visibilityKm).toBeCloseTo(5);
  });

  it('converts windKmh to m/s when windSpeedMs absent', async () => {
    seedProject();
    H.db!._seed('global_context/environment', {
      windKmh: 36, // 36 km/h = 10 m/s
    });
    await request(buildApp())
      .get(GET_URL)
      .set('x-test-uid', CALLER_UID);
    const args = vi.mocked(composeShiftRiskPanel).mock.calls[0][0];
    expect(args.weather.windSpeedMs).toBeCloseTo(10);
  });

  it('defaults to zeros when global_context/environment doc is missing', async () => {
    seedProject();
    // No environment doc seeded
    await request(buildApp())
      .get(GET_URL)
      .set('x-test-uid', CALLER_UID);
    const args = vi.mocked(composeShiftRiskPanel).mock.calls[0][0];
    expect(args.weather.rainProbability).toBe(0);
    expect(args.weather.windSpeedMs).toBe(0);
    expect(args.weather.uvIndex).toBe(0);
    expect(args.weather.temperatureC).toBe(20);
    expect(args.weather.visibilityKm).toBe(10);
  });

  it('reads nested weather.rainProbability from env doc', async () => {
    seedProject();
    H.db!._seed('global_context/environment', {
      weather: { rainProbability: 0.7, windSpeedMs: 5 },
    });
    await request(buildApp())
      .get(GET_URL)
      .set('x-test-uid', CALLER_UID);
    const args = vi.mocked(composeShiftRiskPanel).mock.calls[0][0];
    expect(args.weather.rainProbability).toBe(0.7);
  });
});

// ── Active permits ───────────────────────────────────────────────────────

describe('GET /:projectId/pre-shift-risk — active permits', () => {
  it('passes activePermitsCount matching seeded active work_permits', async () => {
    seedProject();
    H.db!._seed(`work_permits/wp1`, { projectId: PROJECT_ID, status: 'active' });
    H.db!._seed(`work_permits/wp2`, { projectId: PROJECT_ID, status: 'active' });
    H.db!._seed(`work_permits/wp3`, { projectId: PROJECT_ID, status: 'expired' });
    await request(buildApp())
      .get(GET_URL)
      .set('x-test-uid', CALLER_UID);
    const args = vi.mocked(composeShiftRiskPanel).mock.calls[0][0];
    expect(args.activePermitsCount).toBe(2);
  });
});

// ── Error handling ───────────────────────────────────────────────────────

describe('GET /:projectId/pre-shift-risk — error handling', () => {
  it('500 when composeShiftRiskPanel throws unexpectedly', async () => {
    seedProject();
    vi.mocked(composeShiftRiskPanel).mockImplementationOnce(() => {
      throw new Error('composer blew up');
    });
    const res = await request(buildApp())
      .get(GET_URL)
      .set('x-test-uid', CALLER_UID);
    expect(res.status).toBe(500);
    expect(res.body.error).toBe('internal_error');
  });

  it('reports failed source names instead of presenting an all-clear panel', async () => {
    seedProject();
    H.db!._failReads('tasks');

    const res = await request(buildApp())
      .get(GET_URL)
      .set('x-test-uid', CALLER_UID);

    expect(res.status).toBe(200);
    expect(res.body.dataCompleteness).toEqual({
      complete: false,
      failedSources: ['tasks'],
    });
    // The composer may still provide partial guidance, but callers can no
    // longer mistake it for a complete pre-shift assessment.
    expect(res.body.panel).toBeDefined();
  });

  it('still returns 200 when the legacy assets query fails and marks the source incomplete', async () => {
    seedProject();
    H.db!._failReads('assets');

    const res = await request(buildApp())
      .get(GET_URL)
      .set('x-test-uid', CALLER_UID);

    expect(res.status).toBe(200);
    const args = vi.mocked(composeShiftRiskPanel).mock.calls[0][0];
    expect(Array.isArray(args.equipment)).toBe(true);
    expect(res.body.dataCompleteness).toEqual({
      complete: false,
      failedSources: ['equipment_legacy'],
    });
  });
});

// ── Response shape ───────────────────────────────────────────────────────

describe('GET /:projectId/pre-shift-risk — response shape', () => {
  it('response body has panel with required keys', async () => {
    seedProject();
    const res = await request(buildApp())
      .get(GET_URL)
      .set('x-test-uid', CALLER_UID);
    expect(res.status).toBe(200);
    const { panel } = res.body;
    expect(panel).toHaveProperty('projectId');
    expect(panel).toHaveProperty('shift');
    expect(panel).toHaveProperty('date');
    expect(panel).toHaveProperty('riskScore');
    expect(panel).toHaveProperty('level');
    expect(panel).toHaveProperty('factors');
    expect(panel).toHaveProperty('topRecommendations');
    expect(panel).toHaveProperty('recommendDelayShiftStart');
    expect(res.body.dataCompleteness).toEqual({
      complete: true,
      failedSources: [],
    });
  });
});
