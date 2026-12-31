// SPDX-License-Identifier: MIT
import { describe, expect, it } from 'vitest';
import { NodeType, type RiskNode } from '../types';
import { summarizeLessonsLearnedZkNodes } from './LessonsLearned';

function makeNode(
  id: string,
  projectId: string,
  metadata: Record<string, unknown>,
): RiskNode {
  return {
    id,
    projectId,
    type: NodeType.DOCUMENT,
    title: id,
    description: '',
    tags: [],
    connections: [],
    createdAt: '2026-12-31T00:00:00.000Z',
    updatedAt: '2026-12-31T00:00:00.000Z',
    metadata,
  };
}

describe('summarizeLessonsLearnedZkNodes', () => {
  it('groups published lessons (incl. lesson-published alias), incident origins and clusters', () => {
    const nodes: RiskNode[] = [
      makeNode('l1', 'p1', { canonicalKind: 'lessons-learned-published' }),
      makeNode('l2', 'p1', { canonicalKind: 'lesson-published' }),
      makeNode('l3', 'p1', { canonicalKind: 'safety-learning', flowStage: 'microtraining-assigned' }),
      makeNode('l4', 'p1', { canonicalKind: 'microtraining-completed' }),
      makeNode('l5', 'p1', { sourceType: 'training-charla-5min' }),
      makeNode('l6', 'p1', { canonicalKind: 'capacitacion-evidencia' }),
      makeNode('o1', 'p1', { canonicalKind: 'incident-reported' }),
      makeNode('o2', 'p1', { canonicalKind: 'near-miss' }),
      makeNode('o3', 'p1', { canonicalKind: 'incident-investigation-closed' }),
      makeNode('o4', 'p1', { canonicalKind: 'root-cause-identified' }),
      makeNode('o5', 'p1', { canonicalKind: 'investigacion-causa-raiz' }),
      makeNode('c1', 'p1', { canonicalKind: 'cluster-similar-incidents' }),
      makeNode('c2', 'p1', { canonicalKind: 'cluster-similar-near-misses' }),
      makeNode('c3', 'p1', { canonicalKind: 'embedding-incident-narrative' }),
      makeNode('other', 'p1', { canonicalKind: 'seismic-event' }),
      makeNode('other-proj', 'p2', { canonicalKind: 'lessons-learned-published' }),
    ];

    expect(summarizeLessonsLearnedZkNodes(nodes, 'p1')).toEqual({
      total: 14,
      publishedLessons: 6,
      incidentOrigins: 5,
      patternClusters: 3,
    });
  });

  it('returns zeros when empty or unrelated', () => {
    expect(summarizeLessonsLearnedZkNodes([], 'p1').total).toBe(0);
    expect(summarizeLessonsLearnedZkNodes([makeNode('x', 'p1', {})], 'p1').total).toBe(0);
  });
});
