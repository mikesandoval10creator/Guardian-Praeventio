// SPDX-License-Identifier: MIT
import { describe, expect, it } from 'vitest';
import { NodeType, type RiskNode } from '../types';
import { summarizeSafetyTalksZkNodes } from './SafetyTalks';

function makeNode(
  id: string,
  projectId: string,
  metadata: Record<string, unknown>,
): RiskNode {
  return {
    id,
    projectId,
    type: NodeType.TRAINING,
    title: id,
    description: '',
    tags: [],
    connections: [],
    createdAt: '2026-12-30T00:00:00.000Z',
    updatedAt: '2026-12-30T00:00:00.000Z',
    metadata,
  };
}

describe('summarizeSafetyTalksZkNodes', () => {
  it('groups sessions, lessons/microtraining and risk triggers scoped to projectId', () => {
    const nodes: RiskNode[] = [
      makeNode('s1', 'p1', { canonicalKind: 'training-charla-5min' }),
      makeNode('s2', 'p1', { sourceType: 'training-induccion' }),
      makeNode('s3', 'p1', { canonicalKind: 'training-evacuacion' }),
      makeNode('s4', 'p1', { canonicalKind: 'kpi-cumplimiento-charlas' }),
      makeNode('l1', 'p1', { canonicalKind: 'lessons-learned-published' }),
      makeNode('l2', 'p1', { canonicalKind: 'safety-learning', flowStage: 'microtraining-assigned' }),
      makeNode('l3', 'p1', { canonicalKind: 'microtraining-completed' }),
      makeNode('r1', 'p1', { canonicalKind: 'near-miss' }),
      makeNode('r2', 'p1', { canonicalKind: 'sif-precursor' }),
      makeNode('r3', 'p1', { canonicalKind: 'epp-non-compliance-detected' }),
      makeNode('r4', 'p1', { canonicalKind: 'heat-wave-window' }),
      makeNode('r5', 'p1', { canonicalKind: 'uv-extreme-window' }),
      makeNode('other', 'p1', { canonicalKind: 'norma-DS-594' }),
      makeNode('other-proj', 'p2', { canonicalKind: 'near-miss' }),
    ];

    expect(summarizeSafetyTalksZkNodes(nodes, 'p1')).toEqual({
      total: 12,
      sessions: 4,
      lessonsAndMicrotraining: 3,
      riskTriggers: 5,
    });
  });

  it('returns zeros when empty or unrelated', () => {
    expect(summarizeSafetyTalksZkNodes([], 'p1').total).toBe(0);
    expect(summarizeSafetyTalksZkNodes([makeNode('x', 'p1', {})], 'p1').total).toBe(0);
  });
});
