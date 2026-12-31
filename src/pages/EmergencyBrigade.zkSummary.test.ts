// SPDX-License-Identifier: MIT
import { describe, expect, it } from 'vitest';
import { NodeType, type RiskNode } from '../types';
import { summarizeEmergencyBrigadeZkNodes } from './EmergencyBrigade';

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
    createdAt: '2026-12-31T00:00:00.000Z',
    updatedAt: '2026-12-31T00:00:00.000Z',
    metadata,
  };
}

describe('summarizeEmergencyBrigadeZkNodes', () => {
  it('groups dispatches/resources, drills/plans and active emergencies with project isolation', () => {
    const nodes: RiskNode[] = [
      makeNode('r1', 'proj-1', { canonicalKind: 'brigade-resource-expired' }),
      makeNode('r2', 'proj-1', { canonicalKind: 'rescue-team-dispatched' }),
      makeNode('r3', 'proj-1', { sourceType: 'medevac-dispatched' }),
      makeNode('r4', 'proj-1', { canonicalKind: 'first-aid-event' }),
      makeNode('d1', 'proj-1', { canonicalKind: 'simulacro-evacuacion' }),
      makeNode('d2', 'proj-1', { canonicalKind: 'simulacro-incendio' }),
      makeNode('d3', 'proj-1', { canonicalKind: 'simulacro-rescate-confinado' }),
      makeNode('d4', 'proj-1', { canonicalKind: 'simulacro-derrame-quimico' }),
      makeNode('d5', 'proj-1', { canonicalKind: 'simulacro-medevac' }),
      makeNode('d6', 'proj-1', { canonicalKind: 'plan-emergencia' }),
      makeNode('d7', 'proj-1', { canonicalKind: 'safety-learning', flowStage: 'plan-evacuacion' }),
      makeNode('a1', 'proj-1', { canonicalKind: 'evacuation-triggered' }),
      makeNode('a2', 'proj-1', { canonicalKind: 'evacuation-completed' }),
      makeNode('a3', 'proj-1', { canonicalKind: 'shelter-in-place-triggered' }),
      makeNode('a4', 'proj-1', { canonicalKind: 'lockdown-triggered' }),
      makeNode('other', 'proj-1', { canonicalKind: 'audit-finding' }),
      makeNode('other-proj', 'proj-2', { canonicalKind: 'evacuation-triggered' }),
    ];

    expect(summarizeEmergencyBrigadeZkNodes(nodes, 'proj-1')).toEqual({
      total: 15,
      dispatchesResources: 4,
      drillsPlans: 7,
      activeEmergencies: 4,
    });
  });

  it('returns zeros when empty or unrelated', () => {
    expect(summarizeEmergencyBrigadeZkNodes([], 'proj-1').total).toBe(0);
    expect(summarizeEmergencyBrigadeZkNodes([makeNode('x', 'proj-1', {})], 'proj-1').total).toBe(0);
  });
});
