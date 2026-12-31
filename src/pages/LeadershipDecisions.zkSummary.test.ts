// SPDX-License-Identifier: MIT
import { describe, expect, it } from 'vitest';
import { NodeType, type RiskNode } from '../types';
import { summarizeLeadershipDecisionsZkNodes } from './LeadershipDecisions';

function makeNode(
  id: string,
  projectId: string,
  metadata: Record<string, unknown>,
): RiskNode {
  return {
    id,
    projectId,
    type: NodeType.AUDIT,
    title: id,
    description: '',
    tags: [],
    connections: [],
    createdAt: '2026-12-31T00:00:00.000Z',
    updatedAt: '2026-12-31T00:00:00.000Z',
    metadata,
  };
}

describe('summarizeLeadershipDecisionsZkNodes', () => {
  it('groups stop-work decisions, human/AI overrides and BBS/SGI governance with project isolation', () => {
    const nodes: RiskNode[] = [
      makeNode('s1', 'proj-1', { canonicalKind: 'stop-work-issued' }),
      makeNode('s2', 'proj-1', { canonicalKind: 'stop-work-lifted' }),
      makeNode('s3', 'proj-1', { sourceType: 'orden-paralizacion' }),
      makeNode('s4', 'proj-1', { canonicalKind: 'levantamiento-paralizacion' }),
      makeNode('o1', 'proj-1', { canonicalKind: 'audit-trail-override-by-human' }),
      makeNode('o2', 'proj-1', { canonicalKind: 'audit-trail-decision' }),
      makeNode('o3', 'proj-1', { canonicalKind: 'ai-alert-acknowledged' }),
      makeNode('o4', 'proj-1', { canonicalKind: 'ai-alert-dismissed' }),
      makeNode('o5', 'proj-1', { canonicalKind: 'safety-learning', flowStage: 'ai-alert-false-positive-flag' }),
      makeNode('g1', 'proj-1', { canonicalKind: 'bbs-observation' }),
      makeNode('g2', 'proj-1', { canonicalKind: 'annual-sgi-review' }),
      makeNode('g3', 'proj-1', { canonicalKind: 'audit-finding' }),
      makeNode('g4', 'proj-1', { canonicalKind: 'operational-change-declared' }),
      makeNode('other', 'proj-1', { canonicalKind: 'seismic-event' }),
      makeNode('other-proj', 'proj-2', { canonicalKind: 'stop-work-issued' }),
    ];

    expect(summarizeLeadershipDecisionsZkNodes(nodes, 'proj-1')).toEqual({
      total: 13,
      stopWorkDecisions: 4,
      humanAiOverrides: 5,
      sgiGovernance: 4,
    });
  });

  it('returns zeros when empty or unrelated', () => {
    expect(summarizeLeadershipDecisionsZkNodes([], 'proj-1').total).toBe(0);
    expect(summarizeLeadershipDecisionsZkNodes([makeNode('x', 'proj-1', {})], 'proj-1').total).toBe(0);
  });
});
