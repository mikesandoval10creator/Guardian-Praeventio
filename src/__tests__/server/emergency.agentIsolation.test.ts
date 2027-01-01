import { describe, it, expect, vi, beforeEach } from 'vitest';
import express, { type Request, type Response, type NextFunction } from 'express';
import request from 'supertest';

const H = vi.hoisted(() => ({
  db: null as ReturnType<typeof import('../helpers/fakeFirestore').createFakeFirestore> | null,
  fcmSendEach: vi.fn().mockResolvedValue({ successCount: 1, failureCount: 0, responses: [] }),
}));

vi.mock('firebase-admin', async () => {
  const { adminMock } = await import('../helpers/fakeFirestore');
  const fakeMessaging = { sendEachForMulticast: (...args: unknown[]) => H.fcmSendEach(...args) };
  const base = adminMock(() => H.db!);
  return {
    ...base,
    default: { ...base.default, messaging: () => fakeMessaging },
    messaging: () => fakeMessaging,
  };
});

vi.mock('firebase-admin/firestore', async () => {
  const actual = await vi.importActual<typeof import('firebase-admin/firestore')>('firebase-admin/firestore');
  return {
    ...actual,
    getFirestore: () => {
      if (!H.db) throw new Error('H.db not initialized');
      return H.db;
    },
  };
});

vi.mock('firebase-admin/messaging', async () => {
  const actual = await vi.importActual<typeof import('firebase-admin/messaging')>('firebase-admin/messaging');
  return {
    ...actual,
    getMessaging: () => ({ sendEachForMulticast: (...args: unknown[]) => H.fcmSendEach(...args) }),
  };
});

vi.mock('../../server/middleware/verifyAuth.js', () => ({
  verifyAuth: (req: Request, _res: Response, next: NextFunction) => {
    const uid = req.header('x-test-uid') ?? 'u1';
    const user: { uid: string; email: string; [key: string]: unknown } = { uid, email: `${uid}@test.com` };
    if (req.header('x-test-is-agent') === 'true') user.isAgent = true;
    if (req.header('x-test-agent-key-id')) user.agentKeyId = req.header('x-test-agent-key-id');
    if (req.header('x-test-token-type')) user.tokenType = req.header('x-test-token-type');
    (req as Request & { user: Record<string, unknown> }).user = user;
    next();
  },
}));

vi.mock('../../server/middleware/idempotencyKey.js', () => ({
  idempotencyKey: () => (_req: Request, _res: Response, next: NextFunction) => next(),
}));

vi.mock('../../utils/logger.js', () => ({
  logger: { error: vi.fn(), warn: vi.fn(), info: vi.fn(), debug: vi.fn() },
}));

vi.mock('../../server/middleware/captureRouteError.js', () => ({
  captureRouteError: vi.fn(),
}));

vi.mock('../../services/observability/tracing.js', () => ({
  tracedAsync: async (_name: string, _attrs: unknown, fn: () => unknown) => fn(),
}));

vi.mock('../../services/auth/customClaims.js', () => ({
  resolveAssignedSitesCheck: () => ({ resolved: false, member: false }),
}));

vi.mock('../../services/email/resendService.js', () => ({
  EmailService: { fromEnv: () => null },
}));

import emergencyRouter, { __clearUserTokenCache } from '../../server/routes/emergency.js';
import { createFakeFirestore } from '../helpers/fakeFirestore';

function buildApp() {
  const app = express();
  app.use(express.json());
  app.use('/api/emergency', emergencyRouter);
  return app;
}

const SOS_BODY = {
  type: 'sos',
  projectId: 'p1',
  geo: { lat: -33.45, lng: -70.66 },
  timestamp: '2026-12-31T14:00:00.000Z',
};

beforeEach(() => {
  H.db = createFakeFirestore();
  H.fcmSendEach.mockClear();
  H.fcmSendEach.mockResolvedValue({ successCount: 1, failureCount: 0, responses: [] });
  __clearUserTokenCache();
  H.db._seed('projects/p1', { tenantId: 'p1', createdBy: 'owner', members: ['u1', 'sup1'], name: 'p1' });
  H.db._seed('projects/p1/members/u1', { role: 'worker' });
  H.db._seed('projects/p1/members/sup1', { role: 'supervisor' });
  H.db._seed('users/sup1', { fcmTokens: ['tok-1'] });
});

describe('POST /api/emergency/* — agent token isolation (V5-b · ADR-0021)', () => {
  it('blocks x-agent-key header with 403 before reaching handler', async () => {
    const res = await request(buildApp())
      .post('/api/emergency/sos')
      .set('x-agent-key', 'agk_test123')
      .set('x-test-uid', 'u-hdr')
      .send(SOS_BODY);

    expect(res.status).toBe(403);
    expect(res.body).toEqual({ error: 'agent_forbidden_on_emergency_route' });
    expect(H.fcmSendEach).not.toHaveBeenCalled();
  });

  it('blocks Bearer agk_ and Bearer pk_ agent/API keys with 403', async () => {
    const app = buildApp();
    for (const token of ['agk_loop999', 'pk_b2d_key_123']) {
      const res = await request(app)
        .post('/api/emergency/sos')
        .set('Authorization', `Bearer ${token}`)
        .set('x-test-uid', 'u-bearer')
        .send(SOS_BODY);

      expect(res.status).toBe(403);
      expect(res.body).toEqual({ error: 'agent_forbidden_on_emergency_route' });
    }
    expect(H.fcmSendEach).not.toHaveBeenCalled();
  });

  it('blocks agent identities on req.user (isAgent, agentKeyId, tokenType=agent) with 403', async () => {
    const app = buildApp();
    const cases: Array<Record<string, string>> = [
      { 'x-test-is-agent': 'true' },
      { 'x-test-agent-key-id': 'ak-1' },
      { 'x-test-token-type': 'agent' },
    ];
    for (const hdrs of cases) {
      const req = request(app).post('/api/emergency/sos').set('x-test-uid', 'u-ident');
      for (const [k, v] of Object.entries(hdrs)) req.set(k, v);
      const res = await req.send(SOS_BODY);
      expect(res.status).toBe(403);
      expect(res.body).toEqual({ error: 'agent_forbidden_on_emergency_route' });
    }
    expect(H.fcmSendEach).not.toHaveBeenCalled();
  });

  it('ADR-0021: 15 blocked agent calls sharing uid never exhaust human worker sosLimiter (max 10)', async () => {
    const app = buildApp();
    for (let i = 0; i < 15; i += 1) {
      const agentRes = await request(app)
        .post('/api/emergency/sos')
        .set('x-test-uid', 'u1')
        .set('x-test-agent-key-id', 'ak-loop')
        .send(SOS_BODY);
      expect(agentRes.status).toBe(403);
    }

    const humanRes = await request(app)
      .post('/api/emergency/sos')
      .set('x-test-uid', 'u1')
      .send(SOS_BODY);
    expect(humanRes.status).toBe(200);
    expect(humanRes.body.ok).toBe(true);
    expect(H.fcmSendEach).toHaveBeenCalledTimes(1);
  });
});
