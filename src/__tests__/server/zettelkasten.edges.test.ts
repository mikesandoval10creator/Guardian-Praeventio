// Real-router supertest for POST /api/zettelkasten/edges (Alpha41 ZK-5).
// Mounts the ACTUAL zettelkasten router and drives the real edge stack —
// buildEdgeStore (shared Firestore adapter) -> project-scoped listByProject
// plus the bounded listByTenant compatibility scan -> the id
// reconciliation — through the reusable fakeFirestore.
//
// The bug ZK-5 closes: an edge references the **zkNodeId** (the canonical
// node's inner `id` FIELD) while the explorer keys its nodes by the Firestore
// **doc id**. Without translating, every typed edge is dropped and the graph
// shows only untyped `node.connections` links. These tests pin the translation.
//
// Read-only: never writes.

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
    if (!uid) {
      res.status(401).json({ error: 'unauthorized' });
      return;
    }
    (req as Request & { user: { uid: string } }).user = { uid };
    next();
  },
}));
vi.mock('../../utils/logger.js', () => ({
  logger: { error: vi.fn(), warn: vi.fn(), info: vi.fn(), debug: vi.fn() },
}));
vi.mock('../../services/auth/projectMembership.js', async (orig) => {
  const actual = (await orig()) as Record<string, unknown>;
  return { ...actual, assertProjectMember: vi.fn(async () => undefined) };
});
// Heavy sibling-route deps — stub so the import never loads genai/embeddings.
vi.mock('../../services/ragService.js', () => ({
  generateIncidentEmbedding: vi.fn(async () => [0.1]),
}));
vi.mock('../../services/incidents/incidentRagService.js', () => ({
  searchIncidents: vi.fn(async () => ({ results: [] })),
}));

import zettelkastenRouter from '../../server/routes/zettelkasten.js';
import { createFakeFirestore } from '../helpers/fakeFirestore';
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

const URL = '/api/zettelkasten/edges';

interface EdgeOut {
  source: string;
  target: string;
  type: string;
}

/**
 * Seed a canonical (materialized) node: the DOC id is the composite
 * `{tenantId}_{projectId}_{zkNodeId}`, while the inner `id` field carries the
 * raw zkNodeId that edges reference.
 */
function seedNode(zkNodeId: string, overrides: Record<string, unknown> = {}) {
  const docId = `t1_p1_${zkNodeId}`;
  H.db!._seed(`nodes/${docId}`, {
    id: zkNodeId,
    projectId: 'p1',
    type: 'RISK',
    title: `Node ${zkNodeId}`,
    description: `Description ${zkNodeId}`,
    connections: [],
    ...overrides,
  });
  return docId;
}

beforeEach(() => {
  vi.mocked(assertProjectMember).mockReset().mockResolvedValue(undefined as never);
  H.db = createFakeFirestore();
  H.db._seed('projects/p1', { tenantId: 't1', members: ['u1'] });
});

describe('POST /api/zettelkasten/edges (real router)', () => {
  it('401 without an auth token', async () => {
    const res = await request(buildApp()).post(URL).send({ projectId: 'p1' });
    expect(res.status).toBe(401);
  });

  it('400 when projectId is missing (Zod)', async () => {
    const res = await request(buildApp()).post(URL).set('x-test-uid', 'u1').send({});
    expect(res.status).toBe(400);
  });

  it('403 when caller is not a project member', async () => {
    vi.mocked(assertProjectMember).mockRejectedValue(new ProjectMembershipError('not a member'));
    const res = await request(buildApp())
      .post(URL)
      .set('x-test-uid', 'u1')
      .send({ projectId: 'p1' });
    expect(res.status).toBe(403);
    expect(res.body.error).toBe('forbidden');
  });

  it('404 tenant_not_found when the project doc has no tenantId', async () => {
    H.db!._seed('projects/p1', { members: ['u1'] }); // no tenantId
    const res = await request(buildApp())
      .post(URL)
      .set('x-test-uid', 'u1')
      .send({ projectId: 'p1' });
    expect(res.status).toBe(404);
    expect(res.body.error).toBe('tenant_not_found');
  });

  it('ZK-5: returns typed+directed edges translated from zkNodeId to the doc ids the explorer holds', async () => {
    const riskDoc = seedNode('risk1');
    const controlDoc = seedNode('ctrl1');
    const eppDoc = seedNode('epp1');

    // Edges reference the zkNodeId — NOT the composite doc id.
    H.db!._seed('tenants/t1/zettelkasten_edges/e1', {
      id: 'e1', fromNodeId: 'ctrl1', toNodeId: 'risk1', type: 'mitigates', tenantId: 't1', projectId: 'p1',
    });
    H.db!._seed('tenants/t1/zettelkasten_edges/e2', {
      id: 'e2', fromNodeId: 'risk1', toNodeId: 'epp1', type: 'requires', tenantId: 't1', projectId: 'p1',
    });

    const res = await request(buildApp())
      .post(URL)
      .set('x-test-uid', 'u1')
      .send({ projectId: 'p1' });

    expect(res.status).toBe(200);
    const edges = res.body.edges as EdgeOut[];
    expect(edges).toHaveLength(2);
    expect(res.body.nodes).toEqual(expect.arrayContaining([
      expect.objectContaining({ id: riskDoc, title: 'Node risk1' }),
      expect.objectContaining({ id: controlDoc, title: 'Node ctrl1' }),
      expect.objectContaining({ id: eppDoc, title: 'Node epp1' }),
    ]));
    expect(JSON.stringify(res.body.nodes)).not.toContain('metadata');

    // Direction is preserved (from → to) and endpoints are the DOC ids.
    expect(edges).toContainEqual({ source: controlDoc, target: riskDoc, type: 'mitigates' });
    expect(edges).toContainEqual({ source: riskDoc, target: eppDoc, type: 'requires' });
  });

  it('keeps typed edges when an endpoint has no description', async () => {
    const riskDoc = seedNode('risk1', { description: '' });
    const controlDoc = seedNode('ctrl1', { title: '' });
    H.db!._seed('tenants/t1/zettelkasten_edges/e-missing-display', {
      id: 'e-missing-display', fromNodeId: 'ctrl1', toNodeId: 'risk1', type: 'mitigates', tenantId: 't1', projectId: 'p1',
    });

    const res = await request(buildApp())
      .post(URL)
      .set('x-test-uid', 'u1')
      .send({ projectId: 'p1' });

    expect(res.status).toBe(200);
    expect(res.body.nodes).toEqual(expect.arrayContaining([
      expect.objectContaining({ id: riskDoc, description: '' }),
      expect.objectContaining({ id: controlDoc, title: '' }),
    ]));
    expect(res.body.edges).toContainEqual({ source: controlDoc, target: riskDoc, type: 'mitigates' });
  });

  it('drops an edge whose endpoint is not a node of this project', async () => {
    const riskDoc = seedNode('risk1');
    expect(riskDoc).toBe('t1_p1_risk1'); // sanity: the composite id shape
    // `ghost` is never materialized into this project's nodes.
    H.db!._seed('tenants/t1/zettelkasten_edges/e1', {
      id: 'e1', fromNodeId: 'risk1', toNodeId: 'ghost', type: 'causes', tenantId: 't1', projectId: 'p1',
    });

    const res = await request(buildApp())
      .post(URL)
      .set('x-test-uid', 'u1')
      .send({ projectId: 'p1' });

    expect(res.status).toBe(200);
    expect(res.body.edges).toEqual([]);
  });

  it('does not expose a stamped edge from another project sharing node ids', async () => {
    const riskDoc = seedNode('risk1');
    const controlDoc = seedNode('ctrl1');
    H.db!._seed('tenants/t1/zettelkasten_edges/e-cross-project', {
      id: 'e-cross-project',
      fromNodeId: 'ctrl1',
      toNodeId: 'risk1',
      type: 'mitigates',
      tenantId: 't1',
      projectId: 'p2',
    });

    const res = await request(buildApp())
      .post(URL)
      .set('x-test-uid', 'u1')
      .send({ projectId: 'p1' });

    expect(res.status).toBe(200);
    expect(res.body.nodes).toEqual(expect.arrayContaining([
      expect.objectContaining({ id: riskDoc }),
      expect.objectContaining({ id: controlDoc }),
    ]));
    expect(res.body.edges).toEqual([]);
  });

  it('excludes RUT-bearing nodes and edges attached to them from the client DTO', async () => {
    const safeDoc = seedNode('safe', { connections: ['private'] });
    const privateDoc = seedNode('private', {
      metadata: { workerRut: '12.345.678-9' },
      connections: ['safe'],
    });
    H.db!._seed('tenants/t1/zettelkasten_edges/e-private', {
      id: 'e-private', fromNodeId: 'safe', toNodeId: 'private', type: 'references', tenantId: 't1', projectId: 'p1',
    });

    const res = await request(buildApp())
      .post(URL)
      .set('x-test-uid', 'u1')
      .send({ projectId: 'p1' });

    expect(res.status).toBe(200);
    expect(res.body.nodes).toEqual([expect.objectContaining({ id: safeDoc, connections: [] })]);
    expect(res.body.nodes).not.toEqual(expect.arrayContaining([
      expect.objectContaining({ id: privateDoc }),
    ]));
    expect(res.body.edges).toEqual([]);
    expect(JSON.stringify(res.body)).not.toContain('12.345.678-9');
  });

  it('prefers the project-scoped edge when a legacy scan has the same id', async () => {
    const riskDoc = seedNode('risk1');
    const controlDoc = seedNode('ctrl1');
    H.db!._seed('tenants/t1/zettelkasten_edges/same-id', {
      id: 'same-id', fromNodeId: 'ctrl1', toNodeId: 'risk1', type: 'mitigates',
      tenantId: 't1', projectId: 'p1',
    });
    // The fake tenant scan may also return a legacy representation of the
    // same id; it must not overwrite the project-scoped representation.
    H.db!._seed('tenants/t1/zettelkasten_edges/same-id-legacy', {
      id: 'same-id', fromNodeId: 'risk1', toNodeId: 'ctrl1', type: 'causes', tenantId: 't1',
    });

    const res = await request(buildApp())
      .post(URL)
      .set('x-test-uid', 'u1')
      .send({ projectId: 'p1' });

    expect(res.status).toBe(200);
    expect(res.body.edges).toEqual([
      { source: controlDoc, target: riskDoc, type: 'mitigates' },
    ]);
  });

  it('does not lose a project edge behind the bounded tenant legacy scan', async () => {
    const riskDoc = seedNode('risk1');
    const controlDoc = seedNode('ctrl1');
    for (let i = 0; i < 5000; i += 1) {
      H.db!._seed(`tenants/t1/zettelkasten_edges/legacy-${i}`, {
        id: `legacy-${i}`, fromNodeId: 'missing-a', toNodeId: 'missing-b',
        type: 'related_to', tenantId: 't1',
      });
    }
    H.db!._seed('tenants/t1/zettelkasten_edges/project-edge-after-limit', {
      id: 'project-edge-after-limit', fromNodeId: 'ctrl1', toNodeId: 'risk1',
      type: 'mitigates', tenantId: 't1', projectId: 'p1',
    });

    const res = await request(buildApp())
      .post(URL)
      .set('x-test-uid', 'u1')
      .send({ projectId: 'p1' });

    expect(res.status).toBe(200);
    expect(res.body.edges).toContainEqual({
      source: controlDoc, target: riskDoc, type: 'mitigates',
    });
  });

  it('project with no edges -> empty list', async () => {
    seedNode('risk1');
    const res = await request(buildApp())
      .post(URL)
      .set('x-test-uid', 'u1')
      .send({ projectId: 'p1' });
    expect(res.status).toBe(200);
    expect(res.body.edges).toEqual([]);
  });

  it('F5-1 — orders the bounded node scan by updatedAt desc so newest endpoints survive the cap', async () => {
    for (let i = 0; i < 2000; i += 1) {
      seedNode(`old_${String(i).padStart(4, '0')}`, {
        updatedAt: '2026-01-01T00:00:00.000Z',
      });
    }
    const ctrlDoc = seedNode('z_ctrl_new', { updatedAt: '2026-12-01T00:00:00.000Z' });
    const riskDoc = seedNode('z_risk_new', { updatedAt: '2026-12-01T00:00:00.000Z' });
    H.db!._seed('tenants/t1/zettelkasten_edges/e_new', {
      id: 'e_new',
      fromNodeId: 'z_ctrl_new',
      toNodeId: 'z_risk_new',
      type: 'mitigates',
      tenantId: 't1',
      projectId: 'p1',
    });

    const res = await request(buildApp())
      .post(URL)
      .set('x-test-uid', 'u1')
      .send({ projectId: 'p1' });
    expect(res.status).toBe(200);
    expect(res.body.truncated).toBe(true);
    expect(res.body.edges).toContainEqual({
      source: ctrlDoc,
      target: riskDoc,
      type: 'mitigates',
    });
  });

  it('F6-9 / ADR 0030 — excludes legacy edges without projectId', async () => {
    seedNode('risk1');
    seedNode('ctrl1');
    H.db!._seed('tenants/t1/zettelkasten_edges/e-legacy-no-project', {
      id: 'e-legacy-no-project',
      fromNodeId: 'ctrl1',
      toNodeId: 'risk1',
      type: 'mitigates',
      tenantId: 't1',
      createdAt: '2026-08-20T00:00:00.000Z',
    });

    const res = await request(buildApp())
      .post(URL)
      .set('x-test-uid', 'u1')
      .send({ projectId: 'p1' });

    expect(res.status).toBe(200);
    expect(res.body.edges).toEqual([]);
    expect(res.body.projectEdgesTruncated).toBe(false);
    expect(res.body.edgesTruncated).toBe(false);
  });

  it('F6-9 — bounds project edges at EDGES_PROJECT_LIMIT (2000) and reports projectEdgesTruncated', async () => {
    seedNode('risk1');
    seedNode('ctrl1');
    for (let i = 0; i < 2001; i += 1) {
      H.db!._seed(`tenants/t1/zettelkasten_edges/pe-${String(i).padStart(4, '0')}`, {
        id: `pe-${String(i).padStart(4, '0')}`,
        fromNodeId: 'ctrl1',
        toNodeId: 'risk1',
        type: 'mitigates',
        tenantId: 't1',
        projectId: 'p1',
        createdAt: '2026-08-20T00:00:00.000Z',
      });
    }

    const res = await request(buildApp())
      .post(URL)
      .set('x-test-uid', 'u1')
      .send({ projectId: 'p1' });

    expect(res.status).toBe(200);
    expect(res.body.edges).toHaveLength(2000);
    expect(res.body.projectEdgesTruncated).toBe(true);
    expect(res.body.edgesTruncated).toBe(true);
    expect(res.body.truncated).toBe(true);
    expect(res.body.edgeScanLimit).toBe(2000);
  });
});
