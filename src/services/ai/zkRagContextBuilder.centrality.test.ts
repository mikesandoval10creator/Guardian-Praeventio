// SPDX-License-Identifier: MIT
// PR F2-6 — Unit tests for degree-centrality ranking and honest truncation in `zkRagContextBuilder.ts`.

import { describe, it, expect, vi } from 'vitest';
import type { ZkNodeRef } from '../mcp/zettelkastenServer.js';
import type { ZkEdge } from '../zettelkasten/edges.js';
import {
  buildZkRagContext,
  type ZkRagAdapter,
  type ZkRagNodeRef,
} from './zkRagContextBuilder.js';

function makeNode(
  id: string,
  title: string,
  description: string,
  type = 'Riesgo',
  extra: Pick<ZkRagNodeRef, 'degree' | 'centralityScore'> = {},
): ZkRagNodeRef {
  return {
    id,
    type,
    title,
    description,
    tags: ['altura', 'seguridad'],
    projectId: 'proj-1',
    severity: 'high',
    connections: [],
    ...extra,
  };
}

function makeEdge(id: string, fromNodeId: string, toNodeId: string): ZkEdge {
  return {
    id,
    fromNodeId,
    toNodeId,
    type: 'mitigates',
    inverseType: 'mitigated_by',
    tenantId: 'tenant-1',
    projectId: 'proj-1',
    createdBy: 'u-1',
    createdAt: '2026-12-26T00:00:00.000Z',
    weight: 1,
  };
}

function createFakeAdapter(
  nodes: ZkNodeRef[],
  listProjectEdges?: ZkRagAdapter['listProjectEdges'],
): ZkRagAdapter {
  const byId = new Map(nodes.map((n) => [n.id, n]));
  return {
    listAccessibleTenants: vi.fn(async () => ['tenant-1']),
    getNode: vi.fn(async (_tenantId: string, nodeId: string) => byId.get(nodeId) ?? null),
    listNodes: vi.fn(async (_tenantId: string, filter?: { type?: string }) =>
      filter?.type ? nodes.filter((n) => n.type === filter.type) : nodes,
    ),
    expandSubgraph: vi.fn(async () => nodes),
    ...(listProjectEdges ? { listProjectEdges } : {}),
  };
}

describe('buildZkRagContext — centrality ranking (PR F2-6)', () => {
  it('promotes a hub node ahead of isolated leaves using degree centrality', async () => {
    // leaf-1 tiene mejor keyword score en título que hub-risk, pero 0 aristas;
    // hub-risk tiene grado 2 (2 controles mitigándolo) -> debe quedar primero.
    const leaf1 = makeNode('leaf-1', 'Caida altura andamio', 'Riesgo aislado en altura');
    const leaf2 = makeNode('leaf-2', 'Caida altura borde', 'Otro riesgo aislado en altura');
    const hubRisk = makeNode('hub-risk', 'Caida en faena', 'Riesgo altura con multiples controles');
    const ctrl1 = makeNode('ctrl-1', 'Baranda', 'Control fisico altura', 'Control');
    const ctrl2 = makeNode('ctrl-2', 'Linea de vida', 'Control colectivo altura', 'Control');

    const edges: ZkEdge[] = [
      makeEdge('e1', 'ctrl-1', 'hub-risk'),
      makeEdge('e2', 'ctrl-2', 'hub-risk'),
    ];

    const listProjectEdges = vi.fn(async () => edges);
    const adapter = createFakeAdapter([leaf1, leaf2, hubRisk, ctrl1, ctrl2], listProjectEdges);

    const ctx = await buildZkRagContext(
      {
        question: 'caida altura andamio',
        tenantId: 'tenant-1',
        contextProjectId: 'proj-1',
        relevantTypes: ['Riesgo', 'Control'],
        maxNodes: 5,
      },
      adapter,
    );

    expect(ctx.isEmpty).toBe(false);
    expect(ctx.centralityApplied).toBe(true);
    expect(ctx.centralityPartial).toBe(false);
    expect(ctx.relevantNodes[0]?.id).toBe('hub-risk');
    // Los nodos con grado 1 (ctrl-1, ctrl-2) quedan antes que las hojas de grado 0 (leaf-1, leaf-2)
    const ids = ctx.relevantNodes.map((n) => n.id);
    expect(ids.indexOf('hub-risk')).toBeLessThan(ids.indexOf('leaf-1'));
    expect(ids.indexOf('ctrl-1')).toBeLessThan(ids.indexOf('leaf-1'));
    expect(listProjectEdges).toHaveBeenCalledWith('tenant-1', 'proj-1', 2001);
  });

  it('respects maxNodes cap strictly after centrality re-ranking (never opens the cap)', async () => {
    const nodes = [
      makeNode('leaf-a', 'Riesgo altura A', 'Detalle altura A'),
      makeNode('leaf-b', 'Riesgo altura B', 'Detalle altura B'),
      makeNode('hub-c', 'Riesgo altura C', 'Detalle altura C'),
      makeNode('ctrl-1', 'Control altura 1', 'Mitiga hub', 'Control'),
      makeNode('ctrl-2', 'Control altura 2', 'Mitiga hub', 'Control'),
    ];
    const edges = [
      makeEdge('e1', 'ctrl-1', 'hub-c'),
      makeEdge('e2', 'ctrl-2', 'hub-c'),
    ];
    const adapter = createFakeAdapter(nodes);

    const ctx = await buildZkRagContext(
      {
        question: 'riesgo altura',
        tenantId: 'tenant-1',
        contextProjectId: 'proj-1',
        relevantTypes: ['Riesgo', 'Control'],
        maxNodes: 2,
      },
      adapter,
      { edges },
    );

    expect(ctx.relevantNodes).toHaveLength(2);
    expect(ctx.groundingNodeIds.size).toBe(2);
    expect(ctx.relevantNodes[0]?.id).toBe('hub-c');
    expect(ctx.centralityApplied).toBe(true);
    expect(ctx.centralityPartial).toBe(false);
  });

  it('marks centralityPartial=true when edge scan hits edgeScanLimit (honest truncation)', async () => {
    const nodes = [
      makeNode('leaf-1', 'Riesgo altura 1', 'Detalle altura'),
      makeNode('hub-1', 'Riesgo altura 2', 'Detalle altura'),
      makeNode('ctrl-1', 'Control altura', 'Detalle altura', 'Control'),
    ];
    // 3 aristas > edgeScanLimit 2 -> la sonda limit+1 detecta truncamiento honesto
    const edges = [
      makeEdge('e1', 'ctrl-1', 'hub-1'),
      makeEdge('e2', 'leaf-1', 'hub-1'),
      makeEdge('e3', 'ctrl-1', 'leaf-1'),
    ];
    const listProjectEdges = vi.fn(async () => edges);
    const adapter = createFakeAdapter(nodes, listProjectEdges);

    const ctx = await buildZkRagContext(
      {
        question: 'riesgo altura',
        tenantId: 'tenant-1',
        contextProjectId: 'proj-1',
        relevantTypes: ['Riesgo', 'Control'],
        maxNodes: 3,
      },
      adapter,
      { edgeScanLimit: 2 },
    );

    expect(listProjectEdges).toHaveBeenCalledWith('tenant-1', 'proj-1', 3);
    expect(ctx.centralityApplied).toBe(true);
    expect(ctx.centralityPartial).toBe(true);
    expect(ctx.centralityEdgeLimit).toBe(2);
    expect(ctx.relevantNodes[0]?.id).toBe('hub-1');
  });

  it('falls back gracefully with centralityPartial=true if edge loader throws', async () => {
    const nodes = [
      makeNode('n-1', 'Riesgo altura', 'Detalle altura'),
      makeNode('n-2', 'Control altura', 'Detalle altura', 'Control'),
    ];
    const listProjectEdges = vi.fn(async () => {
      throw new Error('firestore unavailable');
    });
    const adapter = createFakeAdapter(nodes, listProjectEdges);

    const ctx = await buildZkRagContext(
      {
        question: 'riesgo altura',
        tenantId: 'tenant-1',
        contextProjectId: 'proj-1',
        relevantTypes: ['Riesgo', 'Control'],
      },
      adapter,
    );

    expect(ctx.isEmpty).toBe(false);
    expect(ctx.relevantNodes).toHaveLength(2);
    expect(ctx.centralityApplied).toBe(false);
    expect(ctx.centralityPartial).toBe(true);
  });
});

describe('buildZkRagContext — materialized centrality (PR F5-5)', () => {
  it('prefers materialized centralityScore over edge scan, respects maxNodes, and skips listProjectEdges', async () => {
    const leaf1 = makeNode('leaf-1', 'Caida altura andamio', 'Riesgo aislado en altura', 'Riesgo', {
      centralityScore: 0,
    });
    const leaf2 = makeNode('leaf-2', 'Caida altura borde', 'Otro riesgo aislado en altura', 'Riesgo', {
      centralityScore: 1,
    });
    const leaf3 = makeNode('leaf-3', 'Caida altura techo', 'Otro riesgo aislado en altura', 'Riesgo', {
      centralityScore: 0,
    });
    const hubRisk = makeNode('hub-risk', 'Caida en faena', 'Riesgo altura muy conectado', 'Riesgo', {
      centralityScore: 42,
      degree: 42,
    });
    const ctrl1 = makeNode('ctrl-1', 'Baranda', 'Control fisico altura', 'Control', {
      centralityScore: 5,
    });

    const listProjectEdges = vi.fn(async () => []);
    const adapter = createFakeAdapter([leaf1, leaf2, leaf3, hubRisk, ctrl1], listProjectEdges);

    const ctx = await buildZkRagContext(
      {
        question: 'caida altura andamio',
        tenantId: 'tenant-1',
        contextProjectId: 'proj-1',
        relevantTypes: ['Riesgo', 'Control'],
        maxNodes: 2,
      },
      adapter,
    );

    expect(listProjectEdges).not.toHaveBeenCalled();
    expect(ctx.isEmpty).toBe(false);
    expect(ctx.centralityApplied).toBe(true);
    expect(ctx.centralityPartial).toBe(false);
    expect(ctx.centralitySource).toBe('materialized');
    expect(ctx.centralityEdgeLimit).toBeUndefined();
    expect(ctx.relevantNodes).toHaveLength(2);
    expect(ctx.relevantNodes.map((n) => n.id)).toEqual(['hub-risk', 'ctrl-1']);
  });

  it('falls back to materialized degree when centralityScore is absent (without listProjectEdges)', async () => {
    const leaf = makeNode('leaf-1', 'Riesgo altura andamio', 'Riesgo aislado en altura');
    const hub = makeNode('hub-1', 'Riesgo en faena', 'Riesgo altura con grado', 'Riesgo', {
      degree: 7,
    });
    const adapter = createFakeAdapter([leaf, hub]);

    const ctx = await buildZkRagContext(
      {
        question: 'riesgo altura andamio',
        tenantId: 'tenant-1',
        contextProjectId: 'proj-1',
        relevantTypes: ['Riesgo'],
        maxNodes: 1,
      },
      adapter,
    );

    expect(ctx.centralityApplied).toBe(true);
    expect(ctx.centralityPartial).toBe(false);
    expect(ctx.centralitySource).toBe('materialized');
    expect(ctx.centralityEdgeLimit).toBeUndefined();
    expect(ctx.relevantNodes).toHaveLength(1);
    expect(ctx.relevantNodes[0]?.id).toBe('hub-1');
  });
});
