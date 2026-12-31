// SPDX-License-Identifier: MIT
import { describe, expect, it } from 'vitest';
import { NodeType, type RiskNode } from '../types';
import { summarizePizarraZkNodes } from './Pizarra';

function makeNode(
  id: string,
  projectId: string,
  metadata: Record<string, unknown>,
): RiskNode {
  return {
    id,
    projectId,
    type: NodeType.LESSON_LEARNED,
    title: id,
    description: '',
    tags: [],
    connections: [],
    createdAt: '2026-12-30T00:00:00.000Z',
    updatedAt: '2026-12-30T00:00:00.000Z',
    metadata,
  };
}

describe('summarizePizarraZkNodes', () => {
  it('groups canonical ZK nodes into 4 buckets scoped to projectId', () => {
    const nodes: RiskNode[] = [
      makeNode('n1', 'p1', { canonicalKind: 'norma-DS-594' }),
      makeNode('n2', 'p1', { sourceType: 'norma-ISO-45001' }),
      makeNode('s1', 'p1', { canonicalKind: 'site-faena' }),
      makeNode('s2', 'p1', { canonicalKind: 'beacon-ble-mandown' }),
      makeNode('c1', 'p1', { canonicalKind: 'engineering-control' }),
      makeNode('c2', 'p1', { canonicalKind: 'lessons-learned-published' }),
      makeNode('c3', 'p1', { canonicalKind: 'training-induccion' }),
      makeNode('c4', 'p1', { canonicalKind: 'safety-learning', flowStage: 'microtraining-completed' }),
      makeNode('c5', 'p1', { canonicalKind: 'capacitacion-anual-plan' }),
      makeNode('e1', 'p1', { canonicalKind: 'fire-event' }),
      makeNode('e2', 'p1', { canonicalKind: 'seismic-event' }),
      makeNode('plain', 'p1', {}),
      makeNode('other-proj', 'p2', { canonicalKind: 'fire-event' }),
    ];

    expect(summarizePizarraZkNodes(nodes, 'p1')).toEqual({
      canonicalTotal: 11,
      normativeAnchors: 2,
      siteTopology: 2,
      controlsAndTraining: 5,
      operationalEvents: 2,
    });
  });

  it('returns zeros when empty or non-canonical', () => {
    expect(summarizePizarraZkNodes([], 'p1').canonicalTotal).toBe(0);
    expect(summarizePizarraZkNodes([makeNode('x', 'p1', {})], 'p1').canonicalTotal).toBe(0);
  });
});
