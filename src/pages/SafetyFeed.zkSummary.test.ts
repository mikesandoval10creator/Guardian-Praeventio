// SPDX-License-Identifier: MIT
import { describe, expect, it } from 'vitest';
import { NodeType, type RiskNode } from '../types';
import { summarizeSafetyFeedZkNodes } from './SafetyFeed';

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
    createdAt: '2026-12-30T00:00:00.000Z',
    updatedAt: '2026-12-30T00:00:00.000Z',
    metadata,
  };
}

const ALL_IDS = [
  'fall-from-height',
  'struck-by',
  'caught-in-between',
  'crush-event',
  'cut-laceration',
  'falling-objects',
  'explosion-event',
  'electric-arc-event',
  'burn-thermal',
  'burn-chemical',
  'burn-electrical',
  'gas-release-event',
  'exposure-acute',
  'exposure-chronic-flag',
  'asphyxiation-risk-event',
  'noise-overexposure-event',
  'epp-non-compliance-detected',
];

describe('summarizeSafetyFeedZkNodes', () => {
  it('groups all 17 hazard event and EPP non-compliance nodes scoped to projectId', () => {
    const nodes: RiskNode[] = [
      ...ALL_IDS.map((kind, i) =>
        makeNode(
          `f${i}`,
          'p1',
          i === 0 ? { sourceType: kind } : i === 1 ? { canonicalKind: 'safety-learning', flowStage: kind } : { canonicalKind: kind },
        ),
      ),
      makeNode('other', 'p1', { canonicalKind: 'odor-anomaly-report' }),
      makeNode('other-proj', 'p2', { canonicalKind: 'fall-from-height' }),
    ];

    expect(summarizeSafetyFeedZkNodes(nodes, 'p1')).toEqual({
      total: 17,
      mechanicalFall: 6,
      thermalEnergy: 6,
      exposureEpp: 5,
    });
  });

  it('returns zeros when empty or unrelated', () => {
    expect(summarizeSafetyFeedZkNodes([], 'p1')).toEqual({
      total: 0,
      mechanicalFall: 0,
      thermalEnergy: 0,
      exposureEpp: 0,
    });
    expect(summarizeSafetyFeedZkNodes([makeNode('x', 'p1', {})], 'p1').total).toBe(0);
  });
});
