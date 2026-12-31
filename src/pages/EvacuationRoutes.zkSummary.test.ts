// SPDX-License-Identifier: MIT
import { describe, expect, it } from 'vitest';
import { NodeType, type RiskNode } from '../types';
import { summarizeEvacuationRoutesZkNodes } from './EvacuationRoutes';

function makeNode(
  id: string,
  projectId: string,
  metadata: Record<string, unknown>,
): RiskNode {
  return {
    id,
    projectId,
    type: NodeType.EMERGENCY,
    title: id,
    description: '',
    tags: [],
    connections: [],
    createdAt: '2026-12-30T00:00:00.000Z',
    updatedAt: '2026-12-30T00:00:00.000Z',
    metadata,
  };
}

describe('summarizeEvacuationRoutesZkNodes', () => {
  it('groups safe zones, evacuation/seismic events and plans scoped to projectId', () => {
    const nodes: RiskNode[] = [
      makeNode('z1', 'p1', { canonicalKind: 'site-via-evacuacion' }),
      makeNode('z2', 'p1', { sourceType: 'site-punto-encuentro' }),
      makeNode('z3', 'p1', { canonicalKind: 'site-zona-segura' }),
      makeNode('z4', 'p1', { canonicalKind: 'site-helipuerto' }),
      makeNode('e1', 'p1', { canonicalKind: 'evacuation-triggered' }),
      makeNode('e2', 'p1', { canonicalKind: 'evacuation-completed' }),
      makeNode('e3', 'p1', { canonicalKind: 'shelter-in-place-triggered' }),
      makeNode('e4', 'p1', { canonicalKind: 'safety-learning', flowStage: 'seismic-event' }),
      makeNode('e5', 'p1', { canonicalKind: 'tsunami-warning' }),
      makeNode('p1', 'p1', { canonicalKind: 'plan-evacuacion' }),
      makeNode('p2', 'p1', { canonicalKind: 'simulacro-evacuacion' }),
      makeNode('other', 'p1', { canonicalKind: 'fire-event' }),
      makeNode('other-proj', 'p2', { canonicalKind: 'site-punto-encuentro' }),
    ];

    expect(summarizeEvacuationRoutesZkNodes(nodes, 'p1')).toEqual({
      total: 11,
      safeZones: 4,
      activeEvents: 5,
      plansAndDrills: 2,
    });
  });

  it('returns zeros when empty or unrelated', () => {
    expect(summarizeEvacuationRoutesZkNodes([], 'p1').total).toBe(0);
    expect(summarizeEvacuationRoutesZkNodes([makeNode('x', 'p1', {})], 'p1').total).toBe(0);
  });
});
