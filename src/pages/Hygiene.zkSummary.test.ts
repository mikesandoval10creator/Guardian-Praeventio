// SPDX-License-Identifier: MIT
import { describe, expect, it } from 'vitest';
import { NodeType, type RiskNode } from '../types';
import { summarizeHygieneZkNodes } from './Hygiene';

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

describe('summarizeHygieneZkNodes', () => {
  it('groups all 13 hygiene norm nodes scoped to projectId', () => {
    const nodes: RiskNode[] = [
      makeNode('h1', 'p1', { canonicalKind: 'norma-DS-594-Art-3' }),
      makeNode('h2', 'p1', { canonicalKind: 'norma-DS-594-Art-9' }),
      makeNode('h3', 'p1', { sourceType: 'norma-DS-594-Art-21' }),
      makeNode('h4', 'p1', { canonicalKind: 'norma-DS-594-Art-32' }),
      makeNode('h5', 'p1', { canonicalKind: 'norma-DS-594-Art-33' }),
      makeNode('h6', 'p1', { canonicalKind: 'norma-DS-594-Art-35' }),
      makeNode('h7', 'p1', { canonicalKind: 'safety-learning', flowStage: 'norma-DS-594-Art-61' }),
      makeNode('h8', 'p1', { canonicalKind: 'norma-DS-132-Art-74' }),
      makeNode('h9', 'p1', { canonicalKind: 'norma-DS-132-Art-75' }),
      makeNode('h10', 'p1', { canonicalKind: 'norma-NIOSH-42-CFR-84' }),
      makeNode('h11', 'p1', { canonicalKind: 'norma-NIOSH-42-CFR-84-N95' }),
      makeNode('h12', 'p1', { canonicalKind: 'norma-DS-144' }),
      makeNode('h13', 'p1', { canonicalKind: 'norma-Pasquill-Gifford' }),
      makeNode('other', 'p1', { canonicalKind: 'norma-DS-28' }),
      makeNode('other-proj', 'p2', { canonicalKind: 'norma-DS-144' }),
    ];

    expect(summarizeHygieneZkNodes(nodes, 'p1')).toEqual({
      total: 13,
      sanitary: 3,
      ventilation: 6,
      respiratoryAtmosphere: 4,
    });
  });

  it('returns zeros when empty or unrelated', () => {
    expect(summarizeHygieneZkNodes([], 'p1')).toEqual({
      total: 0,
      sanitary: 0,
      ventilation: 0,
      respiratoryAtmosphere: 0,
    });
    expect(summarizeHygieneZkNodes([makeNode('x', 'p1', {})], 'p1').total).toBe(0);
  });
});
