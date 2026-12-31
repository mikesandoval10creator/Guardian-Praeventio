// SPDX-License-Identifier: MIT
import { describe, expect, it } from 'vitest';
import { NodeType, type RiskNode } from '../types';
import { summarizeWorkersZkNodes } from './Workers';

function makeNode(
  id: string,
  projectId: string,
  metadata: Record<string, unknown>,
): RiskNode {
  return {
    id,
    projectId,
    type: NodeType.CONTROL,
    title: id,
    description: '',
    tags: [],
    connections: [],
    createdAt: '2026-12-30T00:00:00.000Z',
    updatedAt: '2026-12-30T00:00:00.000Z',
    metadata,
  };
}

describe('summarizeWorkersZkNodes', () => {
  it('scopes to the selected project and groups canonical worker signals', () => {
    const nodes: RiskNode[] = [
      makeNode('n1', 'p1', { canonicalKind: 'worker-medical-clearance' }),
      makeNode('n2', 'p1', { canonicalKind: 'worker-hv-electrical-permit' }),
      makeNode('n3', 'p1', { canonicalKind: 'epp-replacement-due' }),
      makeNode('n4', 'p1', { canonicalKind: 'safety-learning', flowStage: 'epp-inspection' }),
      makeNode('n5', 'p1', { sourceType: 'microtraining-assigned' }),
      makeNode('n6', 'p1', { canonicalKind: 'microtraining-completed' }),
      makeNode('n7', 'p1', { canonicalKind: 'cert-altura' }),
      makeNode('n8', 'p1', { canonicalKind: 'cert-rigger' }),
      makeNode('n9', 'p1', { canonicalKind: 'fire-event' }),
      makeNode('n10', 'p2', { canonicalKind: 'worker-medical-clearance' }),
    ];

    const summary = summarizeWorkersZkNodes(nodes, 'p1');
    expect(summary).toEqual({
      total: 8,
      medicalClearances: 1,
      hvPermits: 1,
      eppSignals: 2,
      trainingSignals: 2,
      certifications: 2,
    });
  });

  it('returns zeros when no relevant worker signals exist', () => {
    const nodes: RiskNode[] = [
      makeNode('n1', 'p1', { canonicalKind: 'seismic-event' }),
      makeNode('n2', 'p1', {}),
    ];
    expect(summarizeWorkersZkNodes(nodes, 'p1')).toEqual({
      total: 0,
      medicalClearances: 0,
      hvPermits: 0,
      eppSignals: 0,
      trainingSignals: 0,
      certifications: 0,
    });
  });

  it('aggregates across projects when projectId is omitted', () => {
    const nodes: RiskNode[] = [
      makeNode('n1', 'p1', { canonicalKind: 'worker-medical-clearance' }),
      makeNode('n2', 'p2', { canonicalKind: 'worker-hv-electrical-permit' }),
    ];
    expect(summarizeWorkersZkNodes(nodes).total).toBe(2);
  });
});
