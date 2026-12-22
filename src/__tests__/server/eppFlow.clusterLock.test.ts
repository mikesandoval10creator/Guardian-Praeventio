// Multi-instance concurrency & bounded-cache tests for `eppFlow`:
//   1. Cross-instance active claim (`eppSigningClaim` unexpired) -> 409
//      `order_already_signed` + audit `eppFlow.sign-order-conflict` (`claimResult: 'in_progress'`).
//   2. Already signed (`eppSignedNodeId` set) -> 409 `order_already_signed`.
//   3. Expired claim lease (`expiresAtMs < Date.now()`) -> second signer succeeds (200).
//   4. Bounded per-process cache (`MAX_PENDING_CACHE = 200`): resolving 205 orders
//      caps cache at 200 (FIFO) while `GET pending-orders` still returns all persisted orders.

import { describe, it, expect, vi, beforeEach } from 'vitest';
import express, { type Request, type Response, type NextFunction } from 'express';
import request from 'supertest';

const H = vi.hoisted(() => ({
  db: null as ReturnType<typeof import('../helpers/fakeFirestore').createFakeFirestore> | null,
  auditSpy: vi.fn(async (..._args: unknown[]) => true),
  verifyAssertionSpy: vi.fn(async (..._args: unknown[]) => ({ verified: true })),
  persistSignedNodeSpy: vi.fn(async (..._args: unknown[]) => ({
    ok: true,
    created: true,
    nodeId: 'signed-node-1',
    edge: { id: 'edge-1' },
  })),
}));

vi.mock('firebase-admin', async () => {
  const { adminMock } = await import('../helpers/fakeFirestore');
  return adminMock(() => H.db!);
});

vi.mock('../../server/middleware/verifyAuth.js', () => ({
  verifyAuth: (req: Request, res: Response, next: NextFunction) => {
    const uid = req.header('x-test-uid');
    if (!uid) return void res.status(401).json({ error: 'unauthorized' });
    (req as Request & { user: { uid: string; role: string; tenantId: string } }).user = {
      uid,
      role: 'admin',
      tenantId: 't1',
    };
    next();
  },
}));

vi.mock('../../server/middleware/validate.js', () => ({
  validate: () => (_req: Request, _res: Response, next: NextFunction) => next(),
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

vi.mock('../../server/auth/webauthnAssertion.js', () => ({
  verifyWebAuthnAssertion: (...args: unknown[]) => H.verifyAssertionSpy(...args),
}));

vi.mock('../../server/routes/curriculum.js', () => ({
  buildWebAuthnDb: () => ({}),
  buildWebAuthnCredentialsDb: () => ({}),
}));

vi.mock('../../services/auth/webauthnChallenge.js', () => ({
  generateWebAuthnChallenge: () => ({ challengeId: 'ch-1', challenge: new Uint8Array([1, 2, 3]) }),
  storeWebAuthnChallenge: vi.fn(async () => undefined),
}));

vi.mock('../../services/zettelkasten/flows/eppInventoryPurchaseFlow.js', async (orig) => {
  const actual = (await orig()) as Record<string, unknown>;
  return {
    ...actual,
    persistSignedNode: (...args: unknown[]) => H.persistSignedNodeSpy(...args),
  };
});

import eppFlowRouter, {
  MAX_PENDING_CACHE,
  __resetPendingOrdersForTests,
  __getPendingOrdersCacheSizeForTests,
} from '../../server/routes/eppFlow.js';
import { createFakeFirestore } from '../helpers/fakeFirestore';

function buildApp() {
  const app = express();
  app.use(express.json());
  app.use('/api/sprint-k', eppFlowRouter);
  return app;
}

const ADMIN = { 'x-test-uid': 'admin-1' };
const SAMPLE_ASSERTION = {
  assertion: {
    challengeId: 'ch-new',
    id: 'cred-1',
    rawId: 'cred-1',
    type: 'public-key',
    clientExtensionResults: {},
    clientDataJSON: 'e30=',
    authenticatorData: 'AAAA',
    signature: 'BBBB',
  },
};

function seedSuggestedOrder(
  nodeId: string,
  orderId: string,
  extraMeta: Record<string, unknown> = {},
) {
  H.db!._seed(`zettelkasten_nodes/${nodeId}`, {
    projectId: 'p1',
    type: 'safety-learning',
    metadata: {
      sourceType: 'purchase-order-suggested',
      orderId,
      tenantId: 't1',
      inspectionId: `insp-${orderId}`,
      suggestedAt: '2026-12-20T10:00:00.000Z',
      draft: { lines: [{ kind: 'casco', qty: 5, unitCostClp: 10000 }], totalClp: 50000 },
      status: 'pending_signature',
      ...extraMeta,
    },
  });
}

beforeEach(() => {
  __resetPendingOrdersForTests();
  H.db = createFakeFirestore();
  H.auditSpy.mockReset().mockResolvedValue(true);
  H.verifyAssertionSpy.mockReset().mockResolvedValue({ verified: true });
  H.persistSignedNodeSpy.mockReset().mockResolvedValue({
    ok: true,
    created: true,
    nodeId: 'signed-node-1',
    edge: { id: 'edge-1' },
  });
});

describe('eppFlow — cross-instance transactional claim & bounded cache', () => {
  it('returns 409 order_already_signed and audits in_progress when another instance holds an unexpired claim', async () => {
    seedSuggestedOrder('node-oc-1', 'oc-1', {
      eppSigningClaim: {
        challengeId: 'ch-other-instance',
        signerUid: 'admin-2',
        expiresAtMs: Date.now() + 60_000,
      },
    });

    const res = await request(buildApp())
      .post('/api/sprint-k/p1/epp-flow/sign-order/oc-1')
      .set(ADMIN)
      .send(SAMPLE_ASSERTION);

    expect(res.status).toBe(409);
    expect(res.body).toEqual({ error: 'order_already_signed' });
    expect(H.persistSignedNodeSpy).not.toHaveBeenCalled();
    expect(H.auditSpy).toHaveBeenCalledWith(
      expect.anything(),
      'eppFlow.sign-order-conflict',
      'eppFlow',
      { projectId: 'p1', orderId: 'oc-1', claimResult: 'in_progress' },
      { projectId: 'p1' },
    );
  });

  it('returns 409 order_already_signed when suggested node already carries eppSignedNodeId', async () => {
    seedSuggestedOrder('node-oc-2', 'oc-2', {
      eppSignedNodeId: 'signed-existing-99',
    });

    const res = await request(buildApp())
      .post('/api/sprint-k/p1/epp-flow/sign-order/oc-2')
      .set(ADMIN)
      .send(SAMPLE_ASSERTION);

    expect(res.status).toBe(409);
    expect(res.body).toEqual({ error: 'order_already_signed' });
    expect(H.auditSpy).toHaveBeenCalledWith(
      expect.anything(),
      'eppFlow.sign-order-conflict',
      'eppFlow',
      { projectId: 'p1', orderId: 'oc-2', claimResult: 'already_signed' },
      { projectId: 'p1' },
    );
  });

  it('allows signing when a previous claim lease has expired', async () => {
    seedSuggestedOrder('node-oc-3', 'oc-3', {
      eppSigningClaim: {
        challengeId: 'ch-stale',
        signerUid: 'admin-crashed',
        expiresAtMs: Date.now() - 1_000,
      },
    });

    const res = await request(buildApp())
      .post('/api/sprint-k/p1/epp-flow/sign-order/oc-3')
      .set(ADMIN)
      .send(SAMPLE_ASSERTION);

    expect(res.status).toBe(200);
    expect(res.body.ok).toBe(true);
    expect(res.body.signedNodeId).toBe('signed-node-1');
  });

  it('caps pendingOrders cache at MAX_PENDING_CACHE (FIFO) while GET pending-orders still returns all persisted orders', async () => {
    const total = MAX_PENDING_CACHE + 5;
    for (let i = 0; i < total; i++) {
      seedSuggestedOrder(`node-bulk-${i}`, `oc-bulk-${i}`);
    }

    const app = buildApp();
    // Populate cache via sign-challenge (which calls resolvePendingOrder -> cachePendingOrder)
    for (let i = 0; i < total; i++) {
      const chRes = await request(app)
        .get(`/api/sprint-k/p1/epp-flow/sign-challenge/oc-bulk-${i}`)
        .set(ADMIN);
      expect(chRes.status).toBe(200);
    }

    expect(__getPendingOrdersCacheSizeForTests()).toBeLessThanOrEqual(MAX_PENDING_CACHE);

    // Persisted Firestore source of truth still returns all N+5 orders (including evicted ones)
    const listRes = await request(app)
      .get('/api/sprint-k/p1/epp-flow/pending-orders')
      .set(ADMIN);
    expect(listRes.status).toBe(200);
    expect(listRes.body.orders).toHaveLength(total);
  });
});
