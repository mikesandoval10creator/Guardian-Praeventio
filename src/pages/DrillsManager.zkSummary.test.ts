// SPDX-License-Identifier: MIT
import { describe, expect, it } from 'vitest';
import { NodeType, type RiskNode } from '../types';
import { summarizeDrillsManagerZkNodes } from './DrillsManager';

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

describe('summarizeDrillsManagerZkNodes', () => {
  it('groups drill executions, evacuation plans and hazard triggers with project isolation', () => {
    const nodes: RiskNode[] = [
      makeNode('d1', 'p1', { canonicalKind: 'simulacro-evacuacion' }),
      makeNode('d2', 'p1', { canonicalKind: 'simulacro-incendio' }),
      makeNode('d3', 'p1', { sourceType: 'simulacro-rescate-confinado' }),
      makeNode('d4', 'p1', { canonicalKind: 'simulacro-derrame-quimico' }),
      makeNode('d5', 'p1', { canonicalKind: 'simulacro-medevac' }),
      makeNode('p1', 'p1', { canonicalKind: 'plan-evacuacion' }),
      makeNode('p2', 'p1', { canonicalKind: 'plan-emergencia' }),
      makeNode('p3', 'p1', { canonicalKind: 'site-via-evacuacion' }),
      makeNode('p4', 'p1', { canonicalKind: 'safety-learning', flowStage: 'training-evacuacion' }),
      makeNode('t1', 'p1', { canonicalKind: 'evacuation-triggered' }),
      makeNode('t2', 'p1', { canonicalKind: 'seismic-event' }),
      makeNode('t3', 'p1', { canonicalKind: 'tsunami-warning' }),
      makeNode('t4', 'p1', { canonicalKind: 'wildfire-proximity' }),
      makeNode('other', 'p1', { canonicalKind: 'audit-finding' }),
      makeNode('other-proj', 'p2', { canonicalKind: 'simulacro-evacuacion' }),
    ];

    expect(summarizeDrillsManagerZkNodes(nodes, 'p1')).toEqual({
      total: 13,
      drills: 5,
      plans: 4,
      hazardTriggers: 4,
    });
  });

  it('returns zeros when empty or unrelated', () => {
    expect(summarizeDrillsManagerZkNodes([], 'p1').total).toBe(0);
    expect(summarizeDrillsManagerZkNodes([makeNode('x', 'p1', {})], 'p1').total).toBe(0);
  });
});
