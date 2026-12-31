// @vitest-environment node
// Praeventio Guard — zettelkasten POST /neighborhood router contract tests (PR 7-G).

import { describe, it, expect, beforeEach, vi } from 'vitest';
import express, { type Request, type Response, type NextFunction } from 'express';
import request from 'supertest';

const H = vi.hoisted(() => ({
  db: null as unknown as ReturnType<
    typeof import('../../__tests__/helpers/fakeFirestore').createFakeFirestore
  >,
}));

vi.mock('firebase-admin', async () => {
  const { adminMock } = await import('../../__tests__/helpers/fakeFirestore');
  return adminMock(() => H.db);
});

vi.mock('../middleware/verifyAuth.js', () => ({
  verifyAuth: (req: Request, res: Response, next: NextFunction) => {
    const uid = req.header('x-test-uid');
    if (!uid) {
      res.status(401).json({ error: 'unauthorized' });
      return;
    }
    (req as Request & { user: Record<string, unknown> }).user = {
      uid,
      email: `${uid}@example.com`,
    };
    next();
  },
}));

vi.mock('../../utils/logger.js', () => ({
  logger: { error: vi.fn(), warn: vi.fn(), info: vi.fn(), debug: vi.fn() },
}));

vi.mock('../middleware/captureRouteError.js', () => ({
  captureRouteError: vi.fn(),
}));

vi.mock('../../services/auth/projectMembership.js', async (orig) => {
  const actual = (await orig()) as Record<string, unknown>;
  return { ...actual, assertProjectMember: vi.fn(async () => undefined) };
});

import zettelkastenRouter from './zettelkasten.js';
import { createFakeFirestore } from '../../__tests__/helpers/fakeFirestore';
import {
  assertProjectMember,
  ProjectMembershipError,
} from '../../services/auth/projectMembership.js';

function buildApp() {
  const app = express();
  app.use(express.json());
  app.use('/api/zettelkasten', zettelkastenRouter);
  return app;
}

const TENANT_ID = 'tenant-nb-test';
const PROJECT_ID = 'p-nb-test';
const OTHER_PROJECT_ID = 'p-nb-other';
const NO_TENANT_PROJECT_ID = 'p-nb-no-tenant';
const EDGE_COLLECTION = `tenants/${TENANT_ID}/zettelkasten_edges`;
const MEMBER_UID = 'uid-nb-member';

function seedNode(
  docId: string,
  zkId: string,
  overrides: Record<string, unknown> = {},
) {
  H.db._seed(`nodes/${docId}`, {
    id: zkId,
    projectId: PROJECT_ID,
    title: `Node ${zkId}`,
    description: `Desc ${zkId}`,
    connections: [],
    metadata: {},
    updatedAt: '2026-12-29T10:00:00.000Z',
    ...overrides,
  });
}

function seedEdge(
  id: string,
  fromNodeId: string,
  toNodeId: string,
  type = 'mitigates',
  overrides: Record<string, unknown> = {},
) {
  H.db._seed(`${EDGE_COLLECTION}/${id}`, {
    fromNodeId,
    toNodeId,
    type,
    inverseType: 'mitigated_by',
    createdAt: '2026-12-29T10:00:00.000Z',
    createdBy: MEMBER_UID,
    tenantId: TENANT_ID,
    projectId: PROJECT_ID,
    weight: 1,
    decayFn: 'none',
    ...overrides,
  });
}

beforeEach(() => {
  vi.mocked(assertProjectMember).mockReset().mockResolvedValue(undefined as never);
  H.db = createFakeFirestore();
  H.db._seed(`projects/${PROJECT_ID}`, {
    name: 'Neighborhood Test Project',
    tenantId: TENANT_ID,
    members: [MEMBER_UID],
  });
  H.db._seed(`projects/${NO_TENANT_PROJECT_ID}`, {
    name: 'Project Without Tenant',
    members: [MEMBER_UID],
  });
});

describe('POST /api/zettelkasten/neighborhood', () => {
  it('returns 401 without auth header', async () => {
    const res = await request(buildApp())
      .post('/api/zettelkasten/neighborhood')
      .send({ projectId: PROJECT_ID, centerNodeId: 'n0' });
    expect(res.status).toBe(401);
  });

  it('returns 400 for invalid maxDepth / maxNodes boundaries', async () => {
    const app = buildApp();
    for (const payload of [
      { projectId: PROJECT_ID, centerNodeId: 'n0', maxDepth: 0 },
      { projectId: PROJECT_ID, centerNodeId: 'n0', maxDepth: 5 },
      { projectId: PROJECT_ID, centerNodeId: 'n0', maxNodes: 0 },
      { projectId: PROJECT_ID, centerNodeId: 'n0', maxNodes: 501 },
    ]) {
      const res = await request(app)
        .post('/api/zettelkasten/neighborhood')
        .set('x-test-uid', MEMBER_UID)
        .send(payload);
      expect(res.status).toBe(400);
    }
  });

  it('returns 403 when caller is not a project member', async () => {
    vi.mocked(assertProjectMember).mockRejectedValueOnce(
      new ProjectMembershipError('not a member'),
    );
    const res = await request(buildApp())
      .post('/api/zettelkasten/neighborhood')
      .set('x-test-uid', 'stranger')
      .send({ projectId: PROJECT_ID, centerNodeId: 'n0' });
    expect(res.status).toBe(403);
  });

  it('returns 404 when project has no tenantId', async () => {
    const res = await request(buildApp())
      .post('/api/zettelkasten/neighborhood')
      .set('x-test-uid', MEMBER_UID)
      .send({ projectId: NO_TENANT_PROJECT_ID, centerNodeId: 'n0' });
    expect(res.status).toBe(404);
    expect(res.body.error).toBe('tenant_not_found');
  });

  it('resolves centerNodeId by both docId and zkId and respects maxDepth', async () => {
    seedNode('doc-0', 'zk-0');
    seedNode('doc-1', 'zk-1');
    seedNode('doc-2', 'zk-2');
    seedEdge('e01', 'zk-0', 'zk-1', 'causes');
    seedEdge('e12', 'zk-1', 'zk-2', 'mitigates');

    const byZk = await request(buildApp())
      .post('/api/zettelkasten/neighborhood')
      .set('x-test-uid', MEMBER_UID)
      .send({ projectId: PROJECT_ID, centerNodeId: 'zk-0', maxDepth: 1 });
    expect(byZk.status).toBe(200);
    expect(byZk.body.found).toBe(true);
    expect(byZk.body.centerNodeId).toBe('doc-0');
    expect(byZk.body.nodes.map((n: { id: string; depth: number }) => [n.id, n.depth])).toEqual([
      ['doc-0', 0],
      ['doc-1', 1],
    ]);
    expect(byZk.body.edges).toEqual([{ source: 'doc-0', target: 'doc-1', type: 'causes' }]);

    const byDoc = await request(buildApp())
      .post('/api/zettelkasten/neighborhood')
      .set('x-test-uid', MEMBER_UID)
      .send({ projectId: PROJECT_ID, centerNodeId: 'doc-0', maxDepth: 2 });
    expect(byDoc.status).toBe(200);
    expect(byDoc.body.nodes.map((n: { id: string; depth: number }) => [n.id, n.depth])).toEqual([
      ['doc-0', 0],
      ['doc-1', 1],
      ['doc-2', 2],
    ]);
    expect(byDoc.body.edges).toHaveLength(2);
  });

  it('respects direction outgoing vs both', async () => {
    seedNode('doc-a', 'zk-a');
    seedNode('doc-b', 'zk-b');
    seedNode('doc-c', 'zk-c');
    seedEdge('eab', 'zk-a', 'zk-b', 'causes');
    seedEdge('ebc', 'zk-b', 'zk-c', 'mitigates');

    const out = await request(buildApp())
      .post('/api/zettelkasten/neighborhood')
      .set('x-test-uid', MEMBER_UID)
      .send({ projectId: PROJECT_ID, centerNodeId: 'zk-b', maxDepth: 1, direction: 'outgoing' });
    expect(out.status).toBe(200);
    expect(out.body.nodes.map((n: { id: string }) => n.id)).toEqual(['doc-b', 'doc-c']);

    const both = await request(buildApp())
      .post('/api/zettelkasten/neighborhood')
      .set('x-test-uid', MEMBER_UID)
      .send({ projectId: PROJECT_ID, centerNodeId: 'zk-b', maxDepth: 1, direction: 'both' });
    expect(both.status).toBe(200);
    expect(both.body.nodes.map((n: { id: string }) => n.id).sort()).toEqual([
      'doc-a',
      'doc-b',
      'doc-c',
    ]);
  });

  it('excludes expired edges, PII nodes (workerRut), and cross-project edges', async () => {
    seedNode('doc-0', 'zk-0');
    seedNode('doc-pii', 'zk-pii', { metadata: { workerRut: '12.345.678-9' } });
    seedNode('doc-exp', 'zk-exp');
    seedNode('doc-other', 'zk-other', { projectId: OTHER_PROJECT_ID });
    seedEdge('e-pii', 'zk-0', 'zk-pii', 'assigned_to');
    seedEdge('e-exp', 'zk-0', 'zk-exp', 'causes', { validUntil: '2020-01-01T00:00:00.000Z' });
    seedEdge('e-cross', 'zk-0', 'zk-other', 'references', { projectId: OTHER_PROJECT_ID });

    const res = await request(buildApp())
      .post('/api/zettelkasten/neighborhood')
      .set('x-test-uid', MEMBER_UID)
      .send({ projectId: PROJECT_ID, centerNodeId: 'zk-0', maxDepth: 2 });
    expect(res.status).toBe(200);
    expect(res.body.nodes.map((n: { id: string }) => n.id)).toEqual(['doc-0']);
    expect(res.body.edges).toEqual([]);
  });

  it('caps result at maxNodes and reports neighborhoodTruncated: true', async () => {
    seedNode('doc-0', 'zk-0');
    seedNode('doc-1', 'zk-1');
    seedNode('doc-2', 'zk-2');
    seedNode('doc-3', 'zk-3');
    seedEdge('e1', 'zk-0', 'zk-1', 'causes');
    seedEdge('e2', 'zk-0', 'zk-2', 'causes');
    seedEdge('e3', 'zk-0', 'zk-3', 'causes');

    const res = await request(buildApp())
      .post('/api/zettelkasten/neighborhood')
      .set('x-test-uid', MEMBER_UID)
      .send({ projectId: PROJECT_ID, centerNodeId: 'zk-0', maxDepth: 2, maxNodes: 2 });
    expect(res.status).toBe(200);
    expect(res.body.nodes).toHaveLength(2);
    expect(res.body.neighborhoodTruncated).toBe(true);
    expect(res.body.truncated).toBe(true);
  });

  it('returns found: false with empty arrays when center node does not exist', async () => {
    seedNode('doc-0', 'zk-0');
    const res = await request(buildApp())
      .post('/api/zettelkasten/neighborhood')
      .set('x-test-uid', MEMBER_UID)
      .send({ projectId: PROJECT_ID, centerNodeId: 'missing-node' });
    expect(res.status).toBe(200);
    expect(res.body.found).toBe(false);
    expect(res.body.nodes).toEqual([]);
    expect(res.body.edges).toEqual([]);
    expect(res.body.causalChains).toEqual([]);
    expect(res.body.neighborhoodTruncated).toBe(false);
  });

  it('Z5: returns full causalChains (mitigates -> causes -> derived_from), filters causalOnly, and isolates project/PII', async () => {
    seedNode('doc-ctrl', 'zk-ctrl');
    seedNode('doc-risk', 'zk-risk');
    seedNode('doc-inc', 'zk-inc');
    seedNode('doc-lesson', 'zk-lesson');
    seedNode('doc-other-ref', 'zk-other-ref');
    seedNode('doc-pii', 'zk-pii', { metadata: { workerRut: '12.345.678-9' } });
    seedNode('doc-foreign', 'zk-foreign', { projectId: OTHER_PROJECT_ID });

    seedEdge('e1', 'zk-ctrl', 'zk-risk', 'mitigates');
    seedEdge('e2', 'zk-risk', 'zk-inc', 'causes');
    seedEdge('e3', 'zk-lesson', 'zk-inc', 'derived_from');
    seedEdge('e4', 'zk-ctrl', 'zk-other-ref', 'references');
    seedEdge('e5', 'zk-ctrl', 'zk-pii', 'causes');
    seedEdge('e6', 'zk-ctrl', 'zk-foreign', 'causes', { projectId: OTHER_PROJECT_ID });

    const res = await request(buildApp())
      .post('/api/zettelkasten/neighborhood')
      .set('x-test-uid', MEMBER_UID)
      .send({
        projectId: PROJECT_ID,
        centerNodeId: 'zk-ctrl',
        maxDepth: 3,
        causalOnly: true,
      });

    expect(res.status).toBe(200);
    expect(res.body.found).toBe(true);
    expect(res.body.causalOnly).toBe(true);
    expect(res.body.nodes.map((n: { id: string }) => n.id).sort()).toEqual([
      'doc-ctrl',
      'doc-inc',
      'doc-lesson',
      'doc-risk',
    ]);
    expect(res.body.causalChains).toHaveLength(1);
    expect(res.body.causalChains[0].nodeIds).toEqual([
      'doc-ctrl',
      'doc-risk',
      'doc-inc',
      'doc-lesson',
    ]);
    expect(res.body.causalChains[0].steps.map((s: { edgeType: string }) => s.edgeType)).toEqual([
      'mitigates',
      'causes',
      'derived_from',
    ]);
    expect(JSON.stringify(res.body)).not.toContain('workerRut');
    expect(JSON.stringify(res.body)).not.toContain('doc-foreign');
  });
});
