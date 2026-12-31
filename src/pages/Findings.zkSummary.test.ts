// SPDX-License-Identifier: MIT
import { describe, expect, it } from 'vitest';
import { NodeType, type RiskNode } from '../types';
import { summarizeFindingsZkNodes } from './Findings';

function makeNode(
  id: string,
  projectId: string,
  metadata: Record<string, unknown>,
): RiskNode {
  return {
    id,
    projectId,
    type: NodeType.FINDING,
    title: id,
    description: '',
    tags: [],
    connections: [],
    createdAt: '2026-12-30T00:00:00.000Z',
    updatedAt: '2026-12-30T00:00:00.000Z',
    metadata,
  };
}

describe('summarizeFindingsZkNodes', () => {
  it('groups all 6 vision detection nodes scoped to projectId', () => {
    const nodes: RiskNode[] = [
      makeNode('v1', 'p1', { canonicalKind: 'vision-detection-epp-present' }),
      makeNode('v2', 'p1', { sourceType: 'vision-detection-epp-missing' }),
      makeNode('v3', 'p1', { canonicalKind: 'vision-detection-posture-bad' }),
      makeNode('v4', 'p1', { canonicalKind: 'safety-learning', flowStage: 'vision-detection-zone-intrusion' }),
      makeNode('v5', 'p1', { canonicalKind: 'vision-detection-fire' }),
      makeNode('v6', 'p1', { canonicalKind: 'vision-detection-smoke' }),
      makeNode('other', 'p1', { canonicalKind: 'audit-trail-prompt' }),
      makeNode('other-proj', 'p2', { canonicalKind: 'vision-detection-fire' }),
    ];

    expect(summarizeFindingsZkNodes(nodes, 'p1')).toEqual({
      total: 6,
      eppVision: 2,
      hazardVision: 4,
    });
  });

  it('returns zeros when empty or unrelated', () => {
    expect(summarizeFindingsZkNodes([], 'p1')).toEqual({
      total: 0,
      eppVision: 0,
      hazardVision: 0,
    });
    expect(summarizeFindingsZkNodes([makeNode('x', 'p1', {})], 'p1').total).toBe(0);
  });
});
