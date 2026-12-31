// SPDX-License-Identifier: MIT
import { describe, expect, it } from 'vitest';
import { NodeType, type RiskNode } from '../types';
import { summarizeEngineeringControlsZkNodes } from './EngineeringControls';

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
    createdAt: '2026-12-31T00:00:00.000Z',
    updatedAt: '2026-12-31T00:00:00.000Z',
    metadata,
  };
}

describe('summarizeEngineeringControlsZkNodes', () => {
  it('groups all 45 physics telemetry nodes across q-dynamic, dp-static and q-flow', () => {
    const prefixes = [
      'hydrant', 'misting', 'uplift', 'hvac', 'gasleak',
      'mineventuri', 'hazmatpipe', 'windload', 'respirator', 'altitude-resp',
      'microwind', 'soilflow', 'slamflow', 'damflow', 'plumeflow',
    ];
    const nodes: RiskNode[] = [
      ...prefixes.map((p, i) => makeNode(`qd-${i}`, 'p1', { canonicalKind: `${p}-q-dynamic` })),
      ...prefixes.map((p, i) => makeNode(`dp-${i}`, 'p1', i === 0 ? { sourceType: `${p}-dp-static` } : { canonicalKind: `${p}-dp-static` })),
      ...prefixes.map((p, i) => makeNode(`qf-${i}`, 'p1', i === 0 ? { canonicalKind: 'safety-learning', flowStage: `${p}-q-flow` } : { canonicalKind: `${p}-q-flow` })),
      makeNode('other', 'p1', { canonicalKind: 'hydrant-alert' }),
      makeNode('other-proj', 'p2', { canonicalKind: 'hydrant-q-dynamic' }),
    ];

    expect(summarizeEngineeringControlsZkNodes(nodes, 'p1')).toEqual({
      total: 45,
      dynamicPressure: 15,
      staticDeltaP: 15,
      volumetricFlow: 15,
    });
  });

  it('returns zeros when empty or unrelated', () => {
    expect(summarizeEngineeringControlsZkNodes([], 'p1').total).toBe(0);
    expect(summarizeEngineeringControlsZkNodes([makeNode('x', 'p1', {})], 'p1').total).toBe(0);
  });
});
