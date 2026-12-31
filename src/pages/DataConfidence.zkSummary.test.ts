// SPDX-License-Identifier: MIT
import { describe, expect, it } from 'vitest';
import { NodeType, type RiskNode } from '../types';
import { summarizeDataConfidenceZkNodes } from './DataConfidence';

function makeNode(
  id: string,
  projectId: string,
  metadata: Record<string, unknown>,
): RiskNode {
  return {
    id,
    projectId,
    type: NodeType.REPORT,
    title: id,
    description: '',
    tags: [],
    connections: [],
    createdAt: '2026-12-31T00:00:00.000Z',
    updatedAt: '2026-12-31T00:00:00.000Z',
    metadata,
  };
}

describe('summarizeDataConfidenceZkNodes', () => {
  it('groups orchestrator calls, embeddings and ModelOps/experiment nodes with project isolation', () => {
    const nodes: RiskNode[] = [
      makeNode('o1', 'p1', { canonicalKind: 'orchestrator-call-weather' }),
      makeNode('o2', 'p1', { sourceType: 'orchestrator-call-seismic' }),
      makeNode('o3', 'p1', { canonicalKind: 'orchestrator-call-aqi' }),
      makeNode('e1', 'p1', { canonicalKind: 'embedding-document' }),
      makeNode('e2', 'p1', { canonicalKind: 'embedding-incident-narrative' }),
      makeNode('e3', 'p1', { canonicalKind: 'safety-learning', flowStage: 'embedding-image' }),
      makeNode('m1', 'p1', { canonicalKind: 'model-drift-warning' }),
      makeNode('m2', 'p1', { canonicalKind: 'model-retrain-event' }),
      makeNode('m3', 'p1', { canonicalKind: 'model-version-deployed' }),
      makeNode('m4', 'p1', { canonicalKind: 'feature-flag-experiment' }),
      makeNode('m5', 'p1', { canonicalKind: 'a-b-test-cohort' }),
      makeNode('m6', 'p1', { canonicalKind: 'a-b-test-result' }),
      makeNode('other', 'p1', { canonicalKind: 'seismic-event' }),
      makeNode('other-proj', 'p2', { canonicalKind: 'model-drift-warning' }),
    ];

    expect(summarizeDataConfidenceZkNodes(nodes, 'p1')).toEqual({
      total: 12,
      orchestratorCalls: 3,
      embeddings: 3,
      modelOpsExperiments: 6,
    });
  });

  it('returns zeros when empty or unrelated', () => {
    expect(summarizeDataConfidenceZkNodes([], 'p1').total).toBe(0);
    expect(summarizeDataConfidenceZkNodes([makeNode('x', 'p1', {})], 'p1').total).toBe(0);
  });
});
