// Real-router supertest for §69-71 Driving Safety (critical routes + driver
// fitness). Mounted via fakeFirestore; computeDriverScore mocked.
// Audit-2026-08-31: verifies role gate policy on route create & alert resolve,
// while keeping alert raise open to any project member.

import { describe, it, expect, vi, beforeEach } from 'vitest';
import express, { type Request, type Response, type NextFunction } from 'express';
import request from 'supertest';

const H = vi.hoisted(() => ({
  db: null as ReturnType<typeof import('../helpers/fakeFirestore').createFakeFirestore> | null,
  score: vi.fn(),
}));

vi.mock('firebase-admin', async () => {
  const { adminMock } = await import('../helpers/fakeFirestore');
  return adminMock(() => H.db!);
});
vi.mock('../../server/middleware/verifyAuth.js', () => ({
  verifyAuth: (req: Request, res: Response, next: NextFunction) => {
    const uid = req.header('x-test-uid');
    if (!uid) return void res.status(401).json({ error: 'unauthorized' });
    const role = req.header('x-test-role');
    (req as Request & { user: { uid: string; role?: string } }).user = role
      ? { uid, role }
      : { uid };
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
vi.mock('../../services/drivingSafety/drivingSafetyService.js', () => ({
  computeDriverScore: (...a: unknown[]) => H.score(...a),
}));

import drivingRouter from '../../server/routes/drivingSafety.js';
import { createFakeFirestore } from '../helpers/fakeFirestore';
import { assertProjectMember, ProjectMembershipError } from '../../services/auth/projectMembership.js';

function buildApp() {
  const app = express();
  app.use(express.json());
  app.use('/api/sprint-k', drivingRouter);
  return app;
}
const ROUTES = 'tenants/t1/projects/p1/driving_routes';
const DRIVERS = 'tenants/t1/projects/p1/driving_drivers';
const uid = (u = 'u1') => ({ 'x-test-uid': u });
const roleUid = (role: string, u = 'u1') => ({
  'x-test-uid': u,
  'x-test-role': role,
});

function auditActions(): string[] {
  return [...H.db!._store.entries()]
    .filter(([k]) => k.startsWith('audit_logs/'))
    .map(([, v]) => String((v as { action?: unknown }).action ?? ''));
}

beforeEach(() => {
  vi.mocked(assertProjectMember).mockReset().mockResolvedValue(undefined as never);
  H.score.mockReset().mockReturnValue({ safetyScore: 70, level: 'B', canOperate: true, blockers: [] });
  H.db = createFakeFirestore();
  H.db._seed('projects/p1', { tenantId: 't1' });
});

describe('driving routes', () => {
  it('401 / 403 / 404 gates on GET routes', async () => {
    expect((await request(buildApp()).get('/api/sprint-k/p1/driving/routes')).status).toBe(401);
    vi.mocked(assertProjectMember).mockRejectedValueOnce(new ProjectMembershipError('nope'));
    expect((await request(buildApp()).get('/api/sprint-k/p1/driving/routes').set(uid())).status).toBe(403);
    H.db!._seed('projects/p1', { name: 'no-tenant' });
    expect((await request(buildApp()).get('/api/sprint-k/p1/driving/routes').set(uid())).status).toBe(404);
  });

  it('GET routes?status=critical returns only high/extreme criticality', async () => {
    H.db!._seed(`${ROUTES}/r1`, { name: 'Bajada', criticality: 'extreme', activeAlert: null });
    H.db!._seed(`${ROUTES}/r2`, { name: 'Plana', criticality: 'low', activeAlert: null });
    const res = await request(buildApp()).get('/api/sprint-k/p1/driving/routes?status=critical').set(uid());
    expect(res.status).toBe(200);
    expect(res.body.routes.map((r: { id: string }) => r.id)).toEqual(['r1']);
  });

  it('POST routes creates a route (201) and sanitizes hazards', async () => {
    const res = await request(buildApp())
      .post('/api/sprint-k/p1/driving/routes')
      .set(roleUid('supervisor'))
      .send({ name: 'R', origin: 'A', destination: 'B', distanceKm: 12, criticality: 'high', hazards: ['cliff', 'BOGUS'] });
    expect(res.status).toBe(201);
    expect(res.body.route.hazards).toEqual(['cliff']); // BOGUS dropped
  });

  it('POST alert raises and then resolves an alert; 404 for a missing route', async () => {
    H.db!._seed(`${ROUTES}/r1`, { name: 'R', criticality: 'high', activeAlert: null, alertHistory: [] });
    const raise = await request(buildApp())
      .post('/api/sprint-k/p1/driving/routes/r1/alert')
      .set(uid())
      .send({ kind: 'icy', note: 'hielo en la curva' });
    expect(raise.status).toBe(200);
    expect(raise.body.activeAlert.kind).toBe('icy');

    const resolve = await request(buildApp())
      .post('/api/sprint-k/p1/driving/routes/r1/alert')
      .set(roleUid('supervisor'))
      .send({ kind: 'icy', resolve: true });
    expect(resolve.status).toBe(200);
    expect(resolve.body.activeAlert).toBeNull();

    const missing = await request(buildApp())
      .post('/api/sprint-k/p1/driving/routes/nope/alert')
      .set(uid())
      .send({ kind: 'fog' });
    expect(missing.status).toBe(404);
  });

  describe('role gate policy (Audit-2026-08-31)', () => {
    const routeBody = {
      name: 'Cuesta Sur',
      origin: 'Base',
      destination: 'Faena',
      distanceKm: 22,
      criticality: 'extreme',
      hazards: ['cliff'],
    };

    it('POST routes as supervisor returns 201, persists route and audits drivingSafety.route.create', async () => {
      const res = await request(buildApp())
        .post('/api/sprint-k/p1/driving/routes')
        .set(roleUid('supervisor', 'sup-1'))
        .send(routeBody);
      expect(res.status).toBe(201);
      expect(res.body.ok).toBe(true);
      const storedRoutes = [...H.db!._store.keys()].filter((k) => k.startsWith(`${ROUTES}/`));
      expect(storedRoutes).toHaveLength(1);
      expect(auditActions()).toContain('drivingSafety.route.create');
    });

    it('POST routes as admin returns 201', async () => {
      const res = await request(buildApp())
        .post('/api/sprint-k/p1/driving/routes')
        .set(roleUid('admin', 'adm-1'))
        .send(routeBody);
      expect(res.status).toBe(201);
      expect(res.body.ok).toBe(true);
    });

    it('POST routes as non-supervisor (worker) returns 403, writes nothing and audits unauthorized', async () => {
      const res = await request(buildApp())
        .post('/api/sprint-k/p1/driving/routes')
        .set(roleUid('worker', 'w-1'))
        .send(routeBody);
      expect(res.status).toBe(403);
      expect(res.body.error).toBe('forbidden_role');
      const storedRoutes = [...H.db!._store.keys()].filter((k) => k.startsWith(`${ROUTES}/`));
      expect(storedRoutes).toHaveLength(0);
      expect(auditActions()).toContain('drivingSafety.route.create.unauthorized');
    });

    it('POST alert raise as non-supervisor (worker) succeeds (200) and audits drivingSafety.route.alert.raise', async () => {
      H.db!._seed(`${ROUTES}/r1`, { name: 'R', criticality: 'high', activeAlert: null, alertHistory: [] });
      const res = await request(buildApp())
        .post('/api/sprint-k/p1/driving/routes/r1/alert')
        .set(roleUid('worker', 'w-1'))
        .send({ kind: 'accident_reported', note: 'vehículo detenido en curva' });
      expect(res.status).toBe(200);
      expect(res.body.activeAlert.kind).toBe('accident_reported');
      expect(auditActions()).toContain('drivingSafety.route.alert.raise');
    });

    it('POST alert resolve as non-supervisor (worker) returns 403, keeps alert active and audits unauthorized', async () => {
      const activeAlert = {
        kind: 'debris',
        note: 'rocas en calzada',
        flaggedAt: '2026-12-22T10:00:00.000Z',
        flaggedBy: 'w-1',
        resolvedAt: null,
      };
      H.db!._seed(`${ROUTES}/r1`, {
        name: 'R',
        criticality: 'high',
        activeAlert,
        alertHistory: [],
      });

      const res = await request(buildApp())
        .post('/api/sprint-k/p1/driving/routes/r1/alert')
        .set(roleUid('worker', 'w-2'))
        .send({ kind: 'debris', resolve: true });
      expect(res.status).toBe(403);
      expect(res.body.error).toBe('forbidden_role');

      const routeAfter = H.db!._store.get(`${ROUTES}/r1`) as { activeAlert?: unknown } | undefined;
      expect(routeAfter?.activeAlert).toEqual(activeAlert);
      expect(auditActions()).toContain('drivingSafety.route.alert.resolve.unauthorized');
    });

    it('POST alert resolve as supervisor returns 200, clears activeAlert and audits drivingSafety.route.alert.resolve', async () => {
      H.db!._seed(`${ROUTES}/r1`, {
        name: 'R',
        criticality: 'high',
        activeAlert: {
          kind: 'fog',
          note: 'niebla densa',
          flaggedAt: '2026-12-22T10:00:00.000Z',
          flaggedBy: 'w-1',
          resolvedAt: null,
        },
        alertHistory: [],
      });

      const res = await request(buildApp())
        .post('/api/sprint-k/p1/driving/routes/r1/alert')
        .set(roleUid('supervisor', 'sup-1'))
        .send({ kind: 'fog', resolve: true });
      expect(res.status).toBe(200);
      expect(res.body.activeAlert).toBeNull();
      expect(auditActions()).toContain('drivingSafety.route.alert.resolve');
    });
  });
});

describe('drivers + ranking', () => {
  it('POST journey end accumulates hoursThisWeek and writes a journey audit', async () => {
    H.db!._seed(`${DRIVERS}/w1`, { hoursThisWeek: 5, licenseClass: 'B' });
    const res = await request(buildApp())
      .post('/api/sprint-k/p1/driving/drivers/w1/journey')
      .set(uid('w1'))
      .send({ action: 'end', journeyId: 'j1', hours: 3 });
    expect(res.status).toBe(200);
    expect(res.body.driver.hoursThisWeek).toBe(8);
    const journeyKeys = [...H.db!._store.keys()].filter((k) => k.startsWith(`${DRIVERS}/w1/journeys/`));
    expect(journeyKeys.length).toBe(1);
  });

  it('POST journey with caller !== target and non-supervisor role returns 403', async () => {
    H.db!._seed(`${DRIVERS}/w1`, { hoursThisWeek: 5, licenseClass: 'B' });
    const res = await request(buildApp())
      .post('/api/sprint-k/p1/driving/drivers/w1/journey')
      .set(uid())
      .send({ action: 'end', journeyId: 'j1', hours: 3 });
    expect(res.status).toBe(403);
    expect(res.body.error).toBe('cross_member_write_not_permitted');
    const driverAfter = H.db!._store.get(`${DRIVERS}/w1`);
    expect(driverAfter?.hoursThisWeek).toBe(5);
  });

  it('GET ranking scores drivers and sorts by safetyScore desc (recommend, not block)', async () => {
    H.db!._seed(`${DRIVERS}/low`, { licenseClass: 'B', incidents12m: 4 });
    H.db!._seed(`${DRIVERS}/high`, { licenseClass: 'A', incidents12m: 0 });
    H.score.mockImplementation((d: { workerUid: string }) =>
      d.workerUid === 'high'
        ? { safetyScore: 95, level: 'A', canOperate: true, blockers: [] }
        : { safetyScore: 40, level: 'D', canOperate: false, blockers: ['too_many_incidents'] },
    );
    const res = await request(buildApp()).get('/api/sprint-k/p1/driving/ranking').set(uid());
    expect(res.status).toBe(200);
    expect(res.body.ranking.map((r: { workerUid: string }) => r.workerUid)).toEqual(['high', 'low']);
    expect(res.body.ranking[1]).toMatchObject({ canOperate: false, blockers: ['too_many_incidents'] });
  });

  it('GET ranking passes fatigueScore to computeDriverScore (P28-04: fatigueScore 90 yields canOperate:false and matches service)', async () => {
    const futureExpiry = new Date(Date.now() + 365 * 86_400_000).toISOString();
    H.db!._seed(`${DRIVERS}/fatigado`, {
      licenseClass: 'A4',
      licenseExpiresAt: futureExpiry,
      yearsExperience: 6,
      incidents12m: 0,
      speedingEvents30d: 0,
      fatigueScore: 90,
      hoursThisWeek: 40,
    });
    H.db!._seed(`${DRIVERS}/sano`, {
      licenseClass: 'A4',
      licenseExpiresAt: futureExpiry,
      yearsExperience: 6,
      incidents12m: 0,
      speedingEvents30d: 0,
      fatigueScore: 0,
      hoursThisWeek: 20,
    });

    const actual = await vi.importActual<
      typeof import('../../services/drivingSafety/drivingSafetyService.js')
    >('../../services/drivingSafety/drivingSafetyService.js');
    H.score.mockImplementation((profile) => actual.computeDriverScore(profile));

    const res = await request(buildApp()).get('/api/sprint-k/p1/driving/ranking').set(uid());
    expect(res.status).toBe(200);
    expect(H.score.mock.calls[0][0].fatigueScore).toBe(90);

    const byUid = new Map(
      res.body.ranking.map((r: { workerUid: string }) => [r.workerUid, r]),
    );
    const fatigado = byUid.get('fatigado') as {
      safetyScore: number;
      level: string;
      canOperate: boolean;
      blockers: string[];
      fatigueScore: number;
    };
    const sano = byUid.get('sano') as {
      safetyScore: number;
      level: string;
      canOperate: boolean;
      blockers: string[];
      fatigueScore: number;
    };

    expect(fatigado.canOperate).toBe(false);
    expect(fatigado.level).toBe('critical');
    expect(fatigado.safetyScore).toBe(0);
    expect(fatigado.blockers.some((b) => /Fatiga crítica/i.test(b))).toBe(true);
    expect(sano.canOperate).toBe(true);

    const direct = actual.computeDriverScore({
      workerUid: 'fatigado',
      licenseClass: 'A4',
      licenseExpiresAt: futureExpiry,
      yearsExperience: 6,
      incidents12m: 0,
      speedingEvents30d: 0,
      fatigueScore: 90,
    });
    expect(fatigado.safetyScore).toBe(direct.safetyScore);
    expect(fatigado.level).toBe(direct.level);
    expect(fatigado.canOperate).toBe(direct.canOperate);
    expect(fatigado.blockers).toEqual(direct.blockers);
  });

  it('GET ranking defaults missing fatigueScore to 0 without failing', async () => {
    const futureExpiry = new Date(Date.now() + 365 * 86_400_000).toISOString();
    H.db!._seed(`${DRIVERS}/sin-fatiga`, {
      licenseClass: 'B',
      licenseExpiresAt: futureExpiry,
      yearsExperience: 3,
      incidents12m: 0,
      speedingEvents30d: 0,
    });
    const res = await request(buildApp()).get('/api/sprint-k/p1/driving/ranking').set(uid());
    expect(res.status).toBe(200);
    expect(H.score.mock.calls[0][0].fatigueScore).toBe(0);
    expect(res.body.ranking[0].fatigueScore).toBe(0);
  });

  describe('fail-closed on read degradation', () => {
    it('GET ranking: 503 + Retry-After when Firestore reads fail (NOT 200 with empty list)', async () => {
      H.db!._failReads('driving_drivers');
      const res = await request(buildApp()).get('/api/sprint-k/p1/driving/ranking').set(uid());
      expect(res.status).toBe(503);
      expect(res.body.error).toMatch(/driving\.read\.failed|degraded|unavailable/i);
      expect(res.headers['retry-after']).toBeDefined();
      expect(res.headers['x-praeventio-data-source']).toBe('degraded');
    });

    it('GET routes: 503 + degraded header when drivers read fails (NOT 200 + routes:[])', async () => {
      H.db!._failReads('driving_routes');
      const res = await request(buildApp()).get('/api/sprint-k/p1/driving/routes?status=critical').set(uid());
      expect(res.status).toBe(503);
      expect(res.headers['x-praeventio-data-source']).toBe('degraded');
    });

    it('happy path: 200 + empty arrays on a project with NO docs (not a read failure)', async () => {
      const res = await request(buildApp()).get('/api/sprint-k/p1/driving/ranking').set(uid());
      expect(res.status).toBe(200);
      expect(res.body.ranking).toEqual([]);
      expect(res.headers['x-praeventio-data-source']).toBeUndefined();
    });
  });
});
