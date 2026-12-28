// SPDX-License-Identifier: MIT
//
// Tests for runCentralityRefresh job (PR F5-5).

import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { Firestore } from 'firebase-admin/firestore';
import { createFakeFirestore } from '../../__tests__/helpers/fakeFirestore.js';
import { buildEdge, type EdgeStore } from '../../services/zettelkasten/edges.js';
import { buildEdgeStore, EDGE_PATH } from '../../services/zettelkasten/edgeStoreFirestore.js';
import { canonicalNodePath } from '../../services/zettelkasten/canonical/materializer.js';
import { logger } from '../../utils/logger.js';
import { runCentralityRefresh } from './runCentralityRefresh.js';

vi.mock('../../utils/logger.js', () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));
vi.mock('../../services/observability/tracing.js', () => ({
  tracedAsync: (_name: string, _attrs: unknown, fn: () => unknown) => fn(),
}));

beforeEach(() => {
  vi.clearAllMocks();
});

function seedNode(
  db: ReturnType<typeof createFakeFirestore>,
  opts: { tenantId?: string; projectId: string; zkNodeId: string; title?: string; type?: string },
): string {
  const path = canonicalNodePath({
    tenantId: opts.tenantId,
    projectId: opts.projectId,
    zkNodeId: opts.zkNodeId,
  });
  db._seed(path, {
    id: opts.zkNodeId,
    projectId: opts.projectId,
    ...(opts.tenantId ? { tenantId: opts.tenantId } : {}),
    type: opts.type ?? 'Riesgo',
    title: opts.title ?? `Node ${opts.zkNodeId}`,
  });
  return path;
}

describe('runCentralityRefresh', () => {
  it('returns zeroes when no projects exist', async () => {
    const db = createFakeFirestore();
    const res = await runCentralityRefresh({ db: db as unknown as Firestore });
    expect(res).toEqual({ projects: 0, updated: 0, missingNodes: 0, errors: 0 });
  });

  it('materializes degree and centralityScore across multiple projects and leaves 0-degree nodes untouched', async () => {
    const db = createFakeFirestore();
    const store = buildEdgeStore(db as unknown as Firestore);

    // 3 projects across 2 tenants; p2 has 0 edges, p3 has no tenantId (legacy).
    db._seed('projects/p1', { name: 'Proyecto 1', tenantId: 'tA' });
    db._seed('projects/p2', { name: 'Proyecto 2', tenantId: 'tA' });
    db._seed('projects/p3', { name: 'Proyecto 3 (legacy)' });

    const p1Hub = seedNode(db, { tenantId: 'tA', projectId: 'p1', zkNodeId: 'hub', title: 'Riesgo Hub' });
    const p1Ctrl1 = seedNode(db, { tenantId: 'tA', projectId: 'p1', zkNodeId: 'c1', type: 'Control' });
    const p1Ctrl2 = seedNode(db, { tenantId: 'tA', projectId: 'p1', zkNodeId: 'c2', type: 'Control' });
    const p1Iso = seedNode(db, { tenantId: 'tA', projectId: 'p1', zkNodeId: 'iso', title: 'Aislado' });

    const p2Iso = seedNode(db, { tenantId: 'tA', projectId: 'p2', zkNodeId: 'only' });

    const p3A = seedNode(db, { projectId: 'p3', zkNodeId: 'a' });
    const p3B = seedNode(db, { projectId: 'p3', zkNodeId: 'b' });

    await store.saveEdge(
      buildEdge({
        fromNodeId: 'c1',
        toNodeId: 'hub',
        type: 'mitigates',
        tenantId: 'tA',
        projectId: 'p1',
        createdBy: 'system',
        createdAt: '2026-06-01T00:00:01.000Z',
      }),
    );
    await store.saveEdge(
      buildEdge({
        fromNodeId: 'c2',
        toNodeId: 'hub',
        type: 'mitigates',
        tenantId: 'tA',
        projectId: 'p1',
        createdBy: 'system',
        createdAt: '2026-06-01T00:00:02.000Z',
      }),
    );
    await store.saveEdge(
      buildEdge({
        fromNodeId: 'a',
        toNodeId: 'b',
        type: 'causes',
        tenantId: 'p3',
        projectId: 'p3',
        createdBy: 'system',
        createdAt: '2026-06-01T00:00:03.000Z',
      }),
    );

    const res = await runCentralityRefresh({
      db: db as unknown as Firestore,
      now: () => new Date('2026-06-02T00:00:00.000Z'),
    });

    expect(res).toEqual({ projects: 3, updated: 5, missingNodes: 0, errors: 0 });

    const dump = db._dump();
    // Existing fields are preserved alongside the new centrality fields.
    expect(dump[p1Hub]).toMatchObject({
      title: 'Riesgo Hub',
      type: 'Riesgo',
      projectId: 'p1',
      degree: 2,
      centralityScore: 2,
    });
    expect(dump[p1Ctrl1]).toMatchObject({ degree: 1, centralityScore: 1 });
    expect(dump[p1Ctrl2]).toMatchObject({ degree: 1, centralityScore: 1 });

    // Isolated 0-degree nodes remain untouched.
    expect(dump[p1Iso].degree).toBeUndefined();
    expect(dump[p1Iso].centralityScore).toBeUndefined();
    expect(dump[p2Iso].degree).toBeUndefined();
    expect(dump[p2Iso].centralityScore).toBeUndefined();

    // Legacy project without tenantId updates nodes/{projectId}_{zkNodeId}.
    expect(dump[p3A]).toMatchObject({ degree: 1, centralityScore: 1 });
    expect(dump[p3B]).toMatchObject({ degree: 1, centralityScore: 1 });
  });

  it('paginates all edges via cursor without truncating hub degree', async () => {
    const db = createFakeFirestore();
    const store = buildEdgeStore(db as unknown as Firestore);
    db._seed('projects/p-page', { name: 'Paginated', tenantId: 't1' });

    const hubPath = seedNode(db, { tenantId: 't1', projectId: 'p-page', zkNodeId: 'hub' });
    for (let i = 1; i <= 5; i++) {
      const leafId = `leaf-${i}`;
      seedNode(db, { tenantId: 't1', projectId: 'p-page', zkNodeId: leafId });
      await store.saveEdge(
        buildEdge({
          fromNodeId: leafId,
          toNodeId: 'hub',
          type: 'references',
          tenantId: 't1',
          projectId: 'p-page',
          createdBy: 'system',
          createdAt: `2026-06-01T00:00:0${i}.000Z`,
        }),
      );
    }

    const res = await runCentralityRefresh({
      db: db as unknown as Firestore,
      edgePageSize: 2,
      now: () => new Date('2026-06-02T00:00:00.000Z'),
    });

    expect(res).toEqual({ projects: 1, updated: 6, missingNodes: 0, errors: 0 });
    expect(db._dump()[hubPath]).toMatchObject({ degree: 5, centralityScore: 5 });
  });

  it('is idempotent (re-running rewrites the same values without accumulating)', async () => {
    const db = createFakeFirestore();
    const store = buildEdgeStore(db as unknown as Firestore);
    db._seed('projects/p-idem', { name: 'Idem', tenantId: 't1' });

    const n1Path = seedNode(db, { tenantId: 't1', projectId: 'p-idem', zkNodeId: 'n1' });
    const n2Path = seedNode(db, { tenantId: 't1', projectId: 'p-idem', zkNodeId: 'n2' });
    await store.saveEdge(
      buildEdge({
        fromNodeId: 'n1',
        toNodeId: 'n2',
        type: 'mitigates',
        tenantId: 't1',
        projectId: 'p-idem',
        createdBy: 'system',
        createdAt: '2026-06-01T00:00:01.000Z',
      }),
    );

    const now = () => new Date('2026-06-02T00:00:00.000Z');
    await runCentralityRefresh({ db: db as unknown as Firestore, now });
    const first = { ...db._dump()[n1Path] };

    await runCentralityRefresh({ db: db as unknown as Firestore, now });
    const second = { ...db._dump()[n1Path] };

    expect(first).toMatchObject({ degree: 1, centralityScore: 1 });
    expect(second).toEqual(first);
    expect(db._dump()[n2Path]).toMatchObject({ degree: 1, centralityScore: 1 });
  });

  it('applies deterministic now to skip expired edges and preserve fractional weights', async () => {
    const db = createFakeFirestore();
    const store = buildEdgeStore(db as unknown as Firestore);
    db._seed('projects/p-decay', { name: 'Decay', tenantId: 't1' });

    const aPath = seedNode(db, { tenantId: 't1', projectId: 'p-decay', zkNodeId: 'a' });
    const bPath = seedNode(db, { tenantId: 't1', projectId: 'p-decay', zkNodeId: 'b' });
    const expiredPath = seedNode(db, { tenantId: 't1', projectId: 'p-decay', zkNodeId: 'exp' });

    await store.saveEdge(
      buildEdge({
        fromNodeId: 'a',
        toNodeId: 'b',
        type: 'mitigates',
        tenantId: 't1',
        projectId: 'p-decay',
        createdBy: 'system',
        weight: 0.5,
        createdAt: '2026-06-01T00:00:01.000Z',
      }),
    );
    await store.saveEdge(
      buildEdge({
        fromNodeId: 'a',
        toNodeId: 'exp',
        type: 'references',
        tenantId: 't1',
        projectId: 'p-decay',
        createdBy: 'system',
        createdAt: '2026-06-01T00:00:02.000Z',
        validUntil: '2026-05-01T00:00:00.000Z',
      }),
    );

    const res = await runCentralityRefresh({
      db: db as unknown as Firestore,
      now: () => new Date('2026-06-02T00:00:00.000Z'),
    });

    expect(res).toEqual({ projects: 1, updated: 2, missingNodes: 0, errors: 0 });
    expect(db._dump()[aPath]).toMatchObject({ degree: 0.5, centralityScore: 0.5 });
    expect(db._dump()[bPath]).toMatchObject({ degree: 0.5, centralityScore: 0.5 });
    expect(db._dump()[expiredPath].degree).toBeUndefined();
  });

  it('skips missing canonical node docs on NOT_FOUND without creating stubs', async () => {
    const db = createFakeFirestore();
    const store = buildEdgeStore(db as unknown as Firestore);
    db._seed('projects/p-miss', { name: 'Missing', tenantId: 't1' });

    const existingPath = seedNode(db, { tenantId: 't1', projectId: 'p-miss', zkNodeId: 'exists' });
    const missingPath = canonicalNodePath({
      tenantId: 't1',
      projectId: 'p-miss',
      zkNodeId: 'equipment-42',
    });

    await store.saveEdge(
      buildEdge({
        fromNodeId: 'exists',
        toNodeId: 'equipment-42',
        type: 'references',
        tenantId: 't1',
        projectId: 'p-miss',
        createdBy: 'system',
        createdAt: '2026-06-01T00:00:01.000Z',
      }),
    );

    const res = await runCentralityRefresh({
      db: db as unknown as Firestore,
      now: () => new Date('2026-06-02T00:00:00.000Z'),
    });

    expect(res).toEqual({ projects: 1, updated: 1, missingNodes: 1, errors: 0 });
    expect(db._dump()[existingPath]).toMatchObject({ degree: 1, centralityScore: 1 });
    expect(db._dump()[missingPath]).toBeUndefined();
  });

  it('rescues nodes living at a non-canonical doc id (eng_ctrl_*) instead of counting them missing', async () => {
    const db = createFakeFirestore();
    const store = buildEdgeStore(db as unknown as Firestore);
    db._seed('projects/p-ctrl', { name: 'Controls', tenantId: 't1' });

    const hubPath = seedNode(db, { tenantId: 't1', projectId: 'p-ctrl', zkNodeId: 'hub' });
    // Engineering controls are written at `nodes/eng_ctrl_{projectId}_{controlId}`, which is
    // NOT the canonical `nodes/{tenantId}_{projectId}_{zkNodeId}` shape. Before the fix
    // runCentralityRefresh updated canonicalNodePath only and counted these as missingNodes.
    const ctrlId = 'eng_ctrl_p-ctrl_ctrl-1';
    db._seed(`nodes/${ctrlId}`, {
      id: ctrlId,
      projectId: 'p-ctrl',
      tenantId: 't1',
      type: 'Control',
      title: 'Baranda',
    });

    await store.saveEdge(
      buildEdge({
        fromNodeId: 'hub',
        toNodeId: ctrlId,
        type: 'mitigates',
        tenantId: 't1',
        projectId: 'p-ctrl',
        createdBy: 'system',
        createdAt: '2026-06-01T00:00:01.000Z',
      }),
    );

    const res = await runCentralityRefresh({
      db: db as unknown as Firestore,
      now: () => new Date('2026-06-02T00:00:00.000Z'),
    });

    expect(res.missingNodes).toBe(0);
    expect(res.errors).toBe(0);
    expect(res.updated).toBe(2);
    expect(db._dump()[hubPath]).toMatchObject({ degree: 1 });
    expect(db._dump()[`nodes/${ctrlId}`]).toMatchObject({ degree: 1, centralityScore: 1 });
  });

  it('isolates per-project edgeStore failures and continues with sibling projects', async () => {
    const db = createFakeFirestore();
    db._seed('projects/p-fail', { name: 'Fail', tenantId: 't-fail' });
    db._seed('projects/p-ok', { name: 'OK', tenantId: 't-ok' });

    const okAPath = seedNode(db, { tenantId: 't-ok', projectId: 'p-ok', zkNodeId: 'a' });
    const okBPath = seedNode(db, { tenantId: 't-ok', projectId: 'p-ok', zkNodeId: 'b' });
    const okEdge = buildEdge({
      fromNodeId: 'a',
      toNodeId: 'b',
      type: 'causes',
      tenantId: 't-ok',
      projectId: 'p-ok',
      createdBy: 'system',
      createdAt: '2026-06-01T00:00:01.000Z',
    });
    db._seed(`${EDGE_PATH('t-ok')}/${okEdge.id}`, { ...okEdge });

    const realStore = buildEdgeStore(db as unknown as Firestore);
    const flakyStore: EdgeStore = {
      ...realStore,
      listByProject: async (tenantId, projectId, limit, opts) => {
        if (projectId === 'p-fail') throw new Error('index missing');
        return realStore.listByProject!(tenantId, projectId, limit, opts);
      },
    };

    const res = await runCentralityRefresh({
      db: db as unknown as Firestore,
      edgeStore: flakyStore,
      now: () => new Date('2026-06-02T00:00:00.000Z'),
    });

    expect(res).toEqual({ projects: 2, updated: 2, missingNodes: 0, errors: 1 });
    expect(db._dump()[okAPath]).toMatchObject({ degree: 1, centralityScore: 1 });
    expect(db._dump()[okBPath]).toMatchObject({ degree: 1, centralityScore: 1 });
    expect(vi.mocked(logger.warn)).toHaveBeenCalledWith(
      'centrality_refresh.project_failed',
      expect.objectContaining({ projectId: 'p-fail', tenantId: 't-fail' }),
    );
  });

  it('logs and returns errors=1 if the top-level projects query fails', async () => {
    const db = createFakeFirestore();
    db._failReads('projects');

    const res = await runCentralityRefresh({ db: db as unknown as Firestore });

    expect(res).toEqual({ projects: 0, updated: 0, missingNodes: 0, errors: 1 });
    expect(vi.mocked(logger.warn)).toHaveBeenCalledWith(
      'centrality_refresh.projects_query_failed',
      expect.objectContaining({ err: expect.stringContaining('forced read failure') }),
    );
  });
});
