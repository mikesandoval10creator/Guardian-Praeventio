// SPDX-License-Identifier: MIT
import { describe, expect, it } from 'vitest';
import { NodeType, type RiskNode } from '../types';
import { summarizeIncidentFlowHubZkNodes } from './IncidentFlowHub';

function makeNode(
  id: string,
  projectId: string,
  metadata: Record<string, unknown>,
): RiskNode {
  return {
    id,
    projectId,
    type: NodeType.INCIDENT,
    title: id,
    description: '',
    tags: [],
    connections: [],
    createdAt: '2026-12-31T00:00:00.000Z',
    updatedAt: '2026-12-31T00:00:00.000Z',
    metadata,
  };
}

describe('summarizeIncidentFlowHubZkNodes', () => {
  it('groups investigation chain, learning/microtraining and CAPA incl. legacy aliases', () => {
    const nodes: RiskNode[] = [
      makeNode('i1', 'proj-1', { canonicalKind: 'incident-reported' }),
      makeNode('i2', 'proj-1', { canonicalKind: 'near-miss' }),
      makeNode('i3', 'proj-1', { canonicalKind: 'sif-precursor' }),
      makeNode('i4', 'proj-1', { canonicalKind: 'investigation-opened' }),
      makeNode('i5', 'proj-1', { canonicalKind: 'incident-investigation-closed' }),
      makeNode('i6', 'proj-1', { sourceType: 'root-cause-identified' }),
      makeNode('i7', 'proj-1', { canonicalKind: 'investigacion-causa-raiz' }),
      makeNode('l1', 'proj-1', { canonicalKind: 'lesson-published' }),
      makeNode('l2', 'proj-1', { canonicalKind: 'safety-learning', flowStage: 'microtraining-assigned' }),
      makeNode('l3', 'proj-1', { canonicalKind: 'microtraining-completed' }),
      makeNode('c1', 'proj-1', { canonicalKind: 'plan-accion-correctivo' }),
      makeNode('c2', 'proj-1', { canonicalKind: 'plan-accion-preventivo' }),
      makeNode('c3', 'proj-1', { canonicalKind: 'verificacion-eficacia-accion' }),
      makeNode('other', 'proj-1', { canonicalKind: 'seismic-event' }),
      makeNode('other-proj', 'proj-2', { canonicalKind: 'incident-reported' }),
    ];

    expect(summarizeIncidentFlowHubZkNodes(nodes, 'proj-1')).toEqual({
      total: 13,
      investigationChain: 7,
      learningActions: 3,
      capaFollowup: 3,
    });
  });

  it('returns zeros when empty or unrelated', () => {
    expect(summarizeIncidentFlowHubZkNodes([], 'proj-1').total).toBe(0);
    expect(summarizeIncidentFlowHubZkNodes([makeNode('x', 'proj-1', {})], 'proj-1').total).toBe(0);
  });
});
