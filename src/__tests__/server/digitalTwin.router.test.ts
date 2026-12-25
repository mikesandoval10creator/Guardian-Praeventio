// Real-router supertest for ADR-0011 Digital Twin Triple-Gate Enforcement.
//
// Verifies the mandatory ADR-0011 gate matrix:
//   - 401 without auth token
//   - 403 non-member (assertProjectMember throws ProjectMembershipError)
//   - 403 missing X-Twin-Step-Up header
//   - 403 expired X-Twin-Step-Up token + PII-free `twin.access.expired` audit
//   - 403 cross-project X-Twin-Step-Up token
//   - 200 with all 3 gates valid + PII-free `twin.access.granted` audit

import { describe, it, expect, vi, beforeEach } from 'vitest';
import express, { type Request, type Response, type NextFunction } from 'express';
import request from 'supertest';

const H = vi.hoisted(() => ({
  db: null as ReturnType<typeof import('../helpers/fakeFirestore').createFakeFirestore> | null,
  auditSpy: vi.fn(async (..._args: unknown[]) => true),
}));

vi.mock('firebase-admin', async () => {
  const { adminMock } = await import('../helpers/fakeFirestore');
  return adminMock(() => H.db!);
});

vi.mock('../../server/middleware/verifyAuth.js', () => ({
  verifyAuth: (req: Request, res: Response, next: NextFunction) => {
    const uid = req.header('x-test-uid');
    if (!uid) return void res.status(401).json({ error: 'unauthorized' });
    (req as Request & { user: { uid: string; email?: string } }).user = {
      uid,
      email: `${uid}@faena.cl`,
    };
    next();
  },
}));

vi.mock('../../server/middleware/auditLog.js', () => ({
  auditServerEvent: (...args: unknown[]) => H.auditSpy(...args),
}));

vi.mock('../../server/middleware/captureRouteError.js', () => ({
  captureRouteError: vi.fn(),
}));

vi.mock('../../utils/logger.js', () => ({
  logger: { error: vi.fn(), warn: vi.fn(), info: vi.fn(), debug: vi.fn() },
}));

vi.mock('../../services/auth/projectMembership.js', async (orig) => {
  const actual = (await orig()) as Record<string, unknown>;
  return { ...actual, assertProjectMember: vi.fn(async () => undefined) };
});

import { createDigitalTwinRouter } from '../../server/routes/digitalTwin.js';
import { signTwinStepUpToken } from '../../server/middleware/verifyTwinStepUp.js';
import {
  assertProjectMember,
  ProjectMembershipError,
} from '../../services/auth/projectMembership.js';
import { createFakeFirestore } from '../helpers/fakeFirestore';

const TEST_SECRET = 'test-digital-twin-session-secret-32chars!';
const NOW_MS = Date.now();

function buildApp(nowFn: () => number = () => NOW_MS) {
  const app = express();
  app.use(express.json());
  app.use(
    '/api/digitalTwin',
    createDigitalTwinRouter({ secret: TEST_SECRET, now: nowFn }),
  );
  return app;
}

beforeEach(() => {
  H.db = createFakeFirestore();
  H.auditSpy.mockReset().mockResolvedValue(true);
  vi.mocked(assertProjectMember)
    .mockReset()
    .mockResolvedValue(undefined as never);
});

describe('ADR-0011 Digital Twin Triple-Gate Router', () => {
  it('returns 401 when auth token is missing', async () => {
    const res = await request(buildApp()).get('/api/digitalTwin/polygons/proj-1');
    expect(res.status).toBe(401);
    expect(H.auditSpy).not.toHaveBeenCalled();
  });

  it('returns 403 when caller is not a project member', async () => {
    vi.mocked(assertProjectMember).mockRejectedValueOnce(
      new ProjectMembershipError('not member'),
    );
    const res = await request(buildApp())
      .get('/api/digitalTwin/polygons/proj-1')
      .set('x-test-uid', 'u-outsider');
    expect(res.status).toBe(403);
    expect(res.body.error).toBe('forbidden');
    expect(H.auditSpy).not.toHaveBeenCalled();
  });

  it('returns 403 when X-Twin-Step-Up header is missing', async () => {
    const res = await request(buildApp())
      .get('/api/digitalTwin/polygons/proj-1')
      .set('x-test-uid', 'u-member');
    expect(res.status).toBe(403);
    expect(res.body.error).toBe('twin_stepup_missing');
  });

  it('returns 403 and emits PII-free twin.access.expired audit when step-up token is expired', async () => {
    const expiredToken = await signTwinStepUpToken(
      { uid: 'u-member', projectId: 'proj-1' },
      { secret: TEST_SECRET, now: () => NOW_MS - 3600_000, ttlSeconds: 60 },
    );

    const res = await request(buildApp())
      .get('/api/digitalTwin/polygons/proj-1')
      .set('x-test-uid', 'u-member')
      .set('X-Twin-Step-Up', expiredToken);

    expect(res.status).toBe(403);
    expect(res.body.error).toBe('twin_stepup_expired');
    expect(H.auditSpy).toHaveBeenCalledWith(
      expect.anything(),
      'twin.access.expired',
      'digital_twin',
      expect.objectContaining({
        projectId: 'proj-1',
        gateUsed: 'biometric',
        reason: 'twin_stepup_expired',
      }),
      { projectId: 'proj-1' },
    );
    // Zero PII in audit details
    const details = H.auditSpy.mock.calls[0][3] as Record<string, unknown>;
    expect(details.email).toBeUndefined();
    expect(details.name).toBeUndefined();
  });

  it('returns 403 when step-up token is bound to a different project', async () => {
    const otherProjToken = await signTwinStepUpToken(
      { uid: 'u-member', projectId: 'proj-OTHER' },
      { secret: TEST_SECRET, now: () => NOW_MS },
    );

    const res = await request(buildApp())
      .get('/api/digitalTwin/polygons/proj-1')
      .set('x-test-uid', 'u-member')
      .set('X-Twin-Step-Up', otherProjToken);

    expect(res.status).toBe(403);
    expect(res.body.error).toBe('twin_stepup_project_mismatch');
  });

  it('returns 200 and audits twin.access.granted (no PII) when all 3 gates pass', async () => {
    const validToken = await signTwinStepUpToken(
      { uid: 'u-member', projectId: 'proj-1' },
      { secret: TEST_SECRET, now: () => NOW_MS },
    );

    const polyRes = await request(buildApp())
      .get('/api/digitalTwin/polygons/proj-1')
      .set('x-test-uid', 'u-member')
      .set('X-Twin-Step-Up', validToken);

    expect(polyRes.status).toBe(200);
    expect(polyRes.body).toMatchObject({
      granted: true,
      projectId: 'proj-1',
      gateUsed: 'biometric',
      polygons: [],
    });
    expect(H.auditSpy).toHaveBeenCalledWith(
      expect.anything(),
      'twin.access.granted',
      'digital_twin',
      expect.objectContaining({
        projectId: 'proj-1',
        gateUsed: 'biometric',
        endpoint: 'polygons',
      }),
      { projectId: 'proj-1' },
    );
    const details = H.auditSpy.mock.calls[0][3] as Record<string, unknown>;
    expect(details.email).toBeUndefined();
    expect(details.name).toBeUndefined();

    const accessRes = await request(buildApp())
      .get('/api/digitalTwin/access/proj-1')
      .set('x-test-uid', 'u-member')
      .set('X-Twin-Step-Up', validToken);
    expect(accessRes.status).toBe(200);
    expect(accessRes.body.granted).toBe(true);
  });
});
