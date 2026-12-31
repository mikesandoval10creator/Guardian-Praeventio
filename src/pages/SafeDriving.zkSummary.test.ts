// SPDX-License-Identifier: MIT
import { describe, expect, it } from 'vitest';
import { NodeType, type RiskNode } from '../types';
import { summarizeSafeDrivingZkNodes } from './SafeDriving';

function makeNode(
  id: string,
  projectId: string,
  metadata: Record<string, unknown>,
): RiskNode {
  return {
    id,
    projectId,
    type: NodeType.ASSET,
    title: id,
    description: '',
    tags: [],
    connections: [],
    createdAt: '2026-12-31T00:00:00.000Z',
    updatedAt: '2026-12-31T00:00:00.000Z',
    metadata,
  };
}

describe('summarizeSafeDrivingZkNodes', () => {
  it('groups fleet assets, driver fatigue/AI routes and road weather with project isolation', () => {
    const nodes: RiskNode[] = [
      makeNode('v1', 'proj-1', { canonicalKind: 'asset-camion-tolva' }),
      makeNode('v2', 'proj-1', { canonicalKind: 'asset-camion-cisterna' }),
      makeNode('v3', 'proj-1', { canonicalKind: 'asset-camion-pluma' }),
      makeNode('v4', 'proj-1', { sourceType: 'asset-cargador-frontal' }),
      makeNode('v5', 'proj-1', { canonicalKind: 'asset-bulldozer' }),
      makeNode('v6', 'proj-1', { canonicalKind: 'asset-excavadora' }),
      makeNode('f1', 'proj-1', { canonicalKind: 'fatigue-alert' }),
      makeNode('f2', 'proj-1', { canonicalKind: 'circadian-alertness-assessment' }),
      makeNode('f3', 'proj-1', { canonicalKind: 'worker-overtime-alert' }),
      makeNode('f4', 'proj-1', { canonicalKind: 'ai-prediction-fatigue' }),
      makeNode('f5', 'proj-1', { canonicalKind: 'safety-learning', flowStage: 'ai-recommendation-route' }),
      makeNode('w1', 'proj-1', { canonicalKind: 'fog-low-visibility' }),
      makeNode('w2', 'proj-1', { canonicalKind: 'snowfall-event' }),
      makeNode('w3', 'proj-1', { canonicalKind: 'hail-event' }),
      makeNode('w4', 'proj-1', { canonicalKind: 'dust-storm-event' }),
      makeNode('w5', 'proj-1', { canonicalKind: 'sandstorm-event' }),
      makeNode('other', 'proj-1', { canonicalKind: 'audit-finding' }),
      makeNode('other-proj', 'proj-2', { canonicalKind: 'fatigue-alert' }),
    ];

    expect(summarizeSafeDrivingZkNodes(nodes, 'proj-1')).toEqual({
      total: 16,
      fleetAssets: 6,
      driverFatigue: 5,
      roadWeather: 5,
    });
  });

  it('returns zeros when empty or unrelated', () => {
    expect(summarizeSafeDrivingZkNodes([], 'proj-1').total).toBe(0);
    expect(summarizeSafeDrivingZkNodes([makeNode('x', 'proj-1', {})], 'proj-1').total).toBe(0);
  });
});
