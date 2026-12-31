// SPDX-License-Identifier: MIT
import { describe, expect, it } from 'vitest';
import { NodeType, type RiskNode } from '../types';
import { summarizeVisitorsZkNodes } from './Visitors';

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

describe('summarizeVisitorsZkNodes', () => {
  it('groups access credentials, ODI DS 44/2024 inductions and zone alerts with project isolation', () => {
    const nodes: RiskNode[] = [
      makeNode('a1', 'proj-1', { canonicalKind: 'visitor-induction' }),
      makeNode('a2', 'proj-1', { canonicalKind: 'subcontractor-credential' }),
      makeNode('a3', 'proj-1', { sourceType: 'worker-profile' }),
      makeNode('o1', 'proj-1', { canonicalKind: 'derecho-saber' }),
      makeNode('o2', 'proj-1', { canonicalKind: 'derecho-saber-recibido' }),
      makeNode('o3', 'proj-1', { canonicalKind: 'odi-obligacion-informar' }),
      makeNode('o4', 'proj-1', { canonicalKind: 'safety-learning', flowStage: 'training-induccion' }),
      makeNode('z1', 'proj-1', { canonicalKind: 'geofence-breach-entry' }),
      makeNode('z2', 'proj-1', { canonicalKind: 'geofence-restricted-zone-violation' }),
      makeNode('z3', 'proj-1', { canonicalKind: 'vision-detection-zone-intrusion' }),
      makeNode('other', 'proj-1', { canonicalKind: 'seismic-event' }),
      makeNode('other-proj', 'proj-2', { canonicalKind: 'visitor-induction' }),
    ];

    expect(summarizeVisitorsZkNodes(nodes, 'proj-1')).toEqual({
      total: 10,
      accessCredentials: 3,
      odiInductions: 4,
      zoneAlerts: 3,
    });
  });

  it('returns zeros when empty or unrelated', () => {
    expect(summarizeVisitorsZkNodes([], 'proj-1').total).toBe(0);
    expect(summarizeVisitorsZkNodes([makeNode('x', 'proj-1', {})], 'proj-1').total).toBe(0);
  });
});
