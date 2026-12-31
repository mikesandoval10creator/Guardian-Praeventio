// SPDX-License-Identifier: MIT
import { describe, expect, it } from 'vitest';
import { NodeType, type RiskNode } from '../types';
import { summarizeLoneWorkerZkNodes } from './LoneWorkerMonitor';

function makeNode(
  id: string,
  projectId: string,
  metadata: Record<string, unknown>,
): RiskNode {
  return {
    id,
    projectId,
    type: NodeType.RISK,
    title: id,
    description: '',
    tags: [],
    connections: [],
    createdAt: '2026-12-31T00:00:00.000Z',
    updatedAt: '2026-12-31T00:00:00.000Z',
    metadata,
  };
}

describe('summarizeLoneWorkerZkNodes', () => {
  it('groups man-down signals, geofence violations and fatigue/shift signals with project isolation', () => {
    const nodes: RiskNode[] = [
      makeNode('m1', 'p1', { canonicalKind: 'man-down-event' }),
      makeNode('m2', 'p1', { canonicalKind: 'man-down-confirmed' }),
      makeNode('m3', 'p1', { sourceType: 'man-down-cancelled-by-user' }),
      makeNode('m4', 'p1', { canonicalKind: 'lone-worker-escalated' }),
      makeNode('g1', 'p1', { canonicalKind: 'geofence-breach-entry' }),
      makeNode('g2', 'p1', { canonicalKind: 'geofence-breach-exit' }),
      makeNode('g3', 'p1', { canonicalKind: 'geofence-restricted-zone-violation' }),
      makeNode('g4', 'p1', { canonicalKind: 'beacon-ble-geofence' }),
      makeNode('g5', 'p1', { canonicalKind: 'vision-detection-zone-intrusion' }),
      makeNode('f1', 'p1', { canonicalKind: 'fatigue-alert' }),
      makeNode('f2', 'p1', { canonicalKind: 'worker-overtime-alert' }),
      makeNode('f3', 'p1', { canonicalKind: 'worker-shift-pattern' }),
      makeNode('f4', 'p1', { canonicalKind: 'safety-learning', flowStage: 'ai-prediction-fatigue' }),
      makeNode('f5', 'p1', { canonicalKind: 'forecast-fatigue-rolling-72h' }),
      makeNode('other', 'p1', { canonicalKind: 'plan-evacuacion' }),
      makeNode('other-proj', 'p2', { canonicalKind: 'man-down-event' }),
    ];

    expect(summarizeLoneWorkerZkNodes(nodes, 'p1')).toEqual({
      total: 14,
      manDownSignals: 4,
      geofenceSignals: 5,
      fatigueSignals: 5,
    });
  });

  it('returns zeros when empty or unrelated', () => {
    expect(summarizeLoneWorkerZkNodes([], 'p1').total).toBe(0);
    expect(summarizeLoneWorkerZkNodes([makeNode('x', 'p1', {})], 'p1').total).toBe(0);
  });
});
