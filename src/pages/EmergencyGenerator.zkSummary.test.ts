// SPDX-License-Identifier: MIT
import { describe, expect, it } from 'vitest';
import { NodeType, type RiskNode } from '../types';
import { summarizeEmergencyGeneratorZkNodes } from './EmergencyGenerator';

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

const ALL_IDS = [
  'plan-evacuacion',
  'plan-emergencia',
  'plan-prevencion',
  'simulacro-evacuacion',
  'simulacro-incendio',
  'simulacro-rescate-confinado',
  'simulacro-derrame-quimico',
  'simulacro-medevac',
  'brigade-resource-expired',
];

describe('summarizeEmergencyGeneratorZkNodes', () => {
  it('groups all 9 emergency plan, drill and brigade expiry nodes scoped to projectId', () => {
    const nodes: RiskNode[] = [
      ...ALL_IDS.map((kind, i) =>
        makeNode(
          `e${i}`,
          'p1',
          i === 0 ? { sourceType: kind } : i === 1 ? { canonicalKind: 'safety-learning', flowStage: kind } : { canonicalKind: kind },
        ),
      ),
      makeNode('other', 'p1', { canonicalKind: 'fire-event' }),
      makeNode('other-proj', 'p2', { canonicalKind: 'plan-emergencia' }),
    ];

    expect(summarizeEmergencyGeneratorZkNodes(nodes, 'p1')).toEqual({
      total: 9,
      plans: 3,
      drills: 5,
      brigadeExpiry: 1,
    });
  });

  it('returns zeros when empty or unrelated', () => {
    expect(summarizeEmergencyGeneratorZkNodes([], 'p1')).toEqual({
      total: 0,
      plans: 0,
      drills: 0,
      brigadeExpiry: 0,
    });
    expect(summarizeEmergencyGeneratorZkNodes([makeNode('x', 'p1', {})], 'p1').total).toBe(0);
  });
});
