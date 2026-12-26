// SPDX-License-Identifier: MIT
// PR F2-7 — Unit tests for causal chain traversal in `recommendationExplainer.ts` via `path.ts`.

import { describe, it, expect } from 'vitest';
import type { ZkEdge } from '../zettelkasten/edges.js';
import {
  explainRecommendation,
  type Evidence,
  type Recommendation,
} from './recommendationExplainer.js';

function makeEdge(id: string, fromNodeId: string, toNodeId: string): ZkEdge {
  return {
    id,
    fromNodeId,
    toNodeId,
    type: 'causes',
    inverseType: 'caused_by',
    tenantId: 'tenant-1',
    projectId: 'proj-1',
    createdBy: 'u-1',
    createdAt: '2026-12-26T00:00:00.000Z',
    weight: 1,
  };
}

const SAMPLE_RECOMMENDATION: Recommendation = {
  id: 'rec-altura-1',
  action: 'Instalar baranda perimetral antes de habilitar el andamio',
  responsibleRole: 'Supervisor de Obra',
  category: 'altura',
};

const SAMPLE_EVIDENCES: Evidence[] = [
  {
    id: 'ev-1',
    kind: 'incident_correlation',
    description: 'Cuasi-accidente reportado en andamio norte',
    citation: '(zk:near-miss-1)',
  },
  {
    id: 'ev-2',
    kind: 'graph_node',
    description: 'Control de baranda vencido o ausente',
    citation: '(zk:ctrl-baranda-1)',
  },
];

describe('explainRecommendation — causalChain via path.ts (PR F2-7)', () => {
  it('computes ordered causalChain and (zk:id) citations across a 4-node graph fixture', () => {
    const nodes = [
      { id: 'near-miss-1' },
      { id: 'peligro-altura-1' },
      { id: 'riesgo-caida-1' },
      { id: 'ctrl-baranda-1' },
    ];
    const edges = [
      makeEdge('e1', 'near-miss-1', 'peligro-altura-1'),
      makeEdge('e2', 'peligro-altura-1', 'riesgo-caida-1'),
      makeEdge('e3', 'riesgo-caida-1', 'ctrl-baranda-1'),
    ];

    const explained = explainRecommendation({
      recommendation: SAMPLE_RECOMMENDATION,
      evidences: SAMPLE_EVIDENCES,
      graph: { nodes, edges },
    });

    expect(explained.causalChain).toEqual([
      'near-miss-1',
      'peligro-altura-1',
      'riesgo-caida-1',
      'ctrl-baranda-1',
    ]);
    expect(explained.causalChainCitations).toEqual([
      '(zk:near-miss-1)',
      '(zk:peligro-altura-1)',
      '(zk:riesgo-caida-1)',
      '(zk:ctrl-baranda-1)',
    ]);
    expect(explained.rationaleMarkdown).toContain('#### Cadena causal');
    expect(explained.rationaleMarkdown).toContain(
      '(zk:near-miss-1) → (zk:peligro-altura-1) → (zk:riesgo-caida-1) → (zk:ctrl-baranda-1)',
    );
    expect(explained.citations).toContain('(zk:peligro-altura-1)');
    expect(explained.citations).toContain('(zk:riesgo-caida-1)');
  });

  it('stays 100% backward compatible when graph is omitted', () => {
    const explained = explainRecommendation({
      recommendation: SAMPLE_RECOMMENDATION,
      evidences: SAMPLE_EVIDENCES,
    });

    expect(explained.causalChain).toBeUndefined();
    expect(explained.causalChainCitations).toBeUndefined();
    expect(explained.rationaleMarkdown).not.toContain('#### Cadena causal');
    expect(explained.citations).toEqual(['(zk:near-miss-1)', '(zk:ctrl-baranda-1)']);
  });

  it('returns an empty causalChain without throwing for empty graphs, disconnected nodes, or cycles', () => {
    const emptyGraphResult = explainRecommendation({
      recommendation: SAMPLE_RECOMMENDATION,
      evidences: SAMPLE_EVIDENCES,
      graph: { nodes: [], edges: [] },
    });
    expect(emptyGraphResult.causalChain).toEqual([]);
    expect(emptyGraphResult.causalChainCitations).toEqual([]);

    // Disconnected cycle: near-miss-1 <-> loop-a, mientras ctrl-baranda-1 está aislado
    const cyclicDisconnected = explainRecommendation({
      recommendation: SAMPLE_RECOMMENDATION,
      evidences: SAMPLE_EVIDENCES,
      graph: {
        nodes: [
          { id: 'near-miss-1' },
          { id: 'loop-a' },
          { id: 'ctrl-baranda-1' },
        ],
        edges: [
          makeEdge('c1', 'near-miss-1', 'loop-a'),
          makeEdge('c2', 'loop-a', 'near-miss-1'),
        ],
      },
    });
    expect(cyclicDisconnected.causalChain).toEqual([]);
    expect(cyclicDisconnected.causalChainCitations).toEqual([]);
    expect(cyclicDisconnected.rationaleMarkdown).not.toContain('#### Cadena causal');
  });

  it('supports explicit fromNodeId/toNodeId via findShortestPath', () => {
    const nodes = [
      { id: 'causa-1' },
      { id: 'intermedio-1' },
      { id: 'conclusion-1' },
    ];
    const edges = [
      makeEdge('e1', 'causa-1', 'intermedio-1'),
      makeEdge('e2', 'intermedio-1', 'conclusion-1'),
    ];

    const explained = explainRecommendation({
      recommendation: SAMPLE_RECOMMENDATION,
      evidences: SAMPLE_EVIDENCES,
      graph: {
        nodes,
        edges,
        fromNodeId: 'causa-1',
        toNodeId: 'conclusion-1',
      },
    });

    expect(explained.causalChain).toEqual(['causa-1', 'intermedio-1', 'conclusion-1']);
    expect(explained.causalChainCitations).toEqual([
      '(zk:causa-1)',
      '(zk:intermedio-1)',
      '(zk:conclusion-1)',
    ]);
  });
});
