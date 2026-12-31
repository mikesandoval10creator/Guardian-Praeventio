// SPDX-License-Identifier: MIT
import { describe, expect, it } from 'vitest';
import { NodeType, type RiskNode } from '../types';
import { summarizeMinsalZkNodes } from './MinsalProtocols';

function makeNode(
  id: string,
  projectId: string,
  metadata: Record<string, unknown>,
): RiskNode {
  return {
    id,
    projectId,
    type: NodeType.NORMATIVE,
    title: id,
    description: '',
    tags: [],
    connections: [],
    createdAt: '2026-12-30T00:00:00.000Z',
    updatedAt: '2026-12-30T00:00:00.000Z',
    metadata,
  };
}

describe('summarizeMinsalZkNodes', () => {
  it('groups all 12 MINSAL/SUSESO norm nodes scoped to projectId', () => {
    const nodes: RiskNode[] = [
      makeNode('n1', 'p1', { canonicalKind: 'norma-SUSESO-Circular-3241' }),
      makeNode('n2', 'p1', { canonicalKind: 'norma-DS-594-Art-57' }),
      makeNode('n3', 'p1', { sourceType: 'norma-DS-594-Art-103' }),
      makeNode('n4', 'p1', { canonicalKind: 'norma-SUSESO-Circular-3596' }),
      makeNode('n5', 'p1', { canonicalKind: 'safety-learning', flowStage: 'norma-DS-594-Art-110' }),
      makeNode('n6', 'p1', { canonicalKind: 'norma-SUSESO-Protocolo-PLANESI' }),
      makeNode('n7', 'p1', { canonicalKind: 'norma-DS-594-Art-65' }),
      makeNode('n8', 'p1', { canonicalKind: 'norma-DS-594-Art-53' }),
      makeNode('n9', 'p1', { canonicalKind: 'norma-DS-594-Art-72' }),
      makeNode('n10', 'p1', { canonicalKind: 'norma-DS-594-Art-49' }),
      makeNode('n11', 'p1', { canonicalKind: 'norma-DS-28' }),
      makeNode('n12', 'p1', { canonicalKind: 'norma-DS-28-Art-4' }),
      makeNode('other', 'p1', { canonicalKind: 'norma-DS-144' }),
      makeNode('other-proj', 'p2', { canonicalKind: 'norma-DS-28' }),
    ];

    expect(summarizeMinsalZkNodes(nodes, 'p1')).toEqual({
      total: 12,
      prexor: 3,
      tmert: 2,
      planesi: 3,
      altitudeThermal: 4,
    });
  });

  it('returns zeros when empty or unrelated', () => {
    expect(summarizeMinsalZkNodes([], 'p1')).toEqual({
      total: 0,
      prexor: 0,
      tmert: 0,
      planesi: 0,
      altitudeThermal: 0,
    });
    expect(summarizeMinsalZkNodes([makeNode('x', 'p1', {})], 'p1').total).toBe(0);
  });
});
