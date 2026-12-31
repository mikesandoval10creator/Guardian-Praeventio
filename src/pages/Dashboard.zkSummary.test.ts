// SPDX-License-Identifier: MIT
import { describe, expect, it } from 'vitest';
import { NodeType, type RiskNode } from '../types';
import { summarizeDashboardZkNodes } from './Dashboard';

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
    createdAt: '2026-12-30T00:00:00.000Z',
    updatedAt: '2026-12-30T00:00:00.000Z',
    metadata,
  };
}

describe('summarizeDashboardZkNodes', () => {
  it('counts all 4 operational buckets scoped to projectId', () => {
    const nodes: RiskNode[] = [
      makeNode('l1', 'p1', { canonicalKind: 'man-down-event' }),
      makeNode('l2', 'p1', { canonicalKind: 'man-down-cancelled-by-user' }),
      makeNode('l3', 'p1', { canonicalKind: 'man-down-confirmed' }),
      makeNode('l4', 'p1', { sourceType: 'lone-worker-escalated' }),
      makeNode('g1', 'p1', { canonicalKind: 'geofence-breach-entry' }),
      makeNode('g2', 'p1', { canonicalKind: 'geofence-breach-exit' }),
      makeNode('g3', 'p1', { canonicalKind: 'geofence-restricted-zone-violation' }),
      makeNode('g4', 'p1', { canonicalKind: 'site-zona-restringida' }),
      makeNode('g5', 'p1', { canonicalKind: 'site-zona-explosion-atex' }),
      makeNode('s1', 'p1', { canonicalKind: 'diat' }),
      makeNode('s2', 'p1', { sourceType: 'diep' }),
      makeNode('c1', 'p1', { canonicalKind: 'evacuation-triggered' }),
      makeNode('c2', 'p1', { canonicalKind: 'incident-reported' }),
      makeNode('c3', 'p1', { canonicalKind: 'sif-precursor' }),
      makeNode('other', 'p1', { canonicalKind: 'norma-DS-594' }),
      makeNode('other-proj', 'p2', { canonicalKind: 'diat' }),
    ];

    expect(summarizeDashboardZkNodes(nodes, 'p1')).toEqual({
      total: 14,
      loneWorkerAlerts: 4,
      geofenceAndZones: 5,
      susesoFilings: 2,
      criticalEvents: 3,
    });
  });

  it('returns zeros when empty or no matching kinds exist', () => {
    expect(summarizeDashboardZkNodes([], 'p1')).toEqual({
      total: 0,
      loneWorkerAlerts: 0,
      geofenceAndZones: 0,
      susesoFilings: 0,
      criticalEvents: 0,
    });
    expect(
      summarizeDashboardZkNodes([makeNode('x', 'p1', {})], 'p1'),
    ).toEqual({
      total: 0,
      loneWorkerAlerts: 0,
      geofenceAndZones: 0,
      susesoFilings: 0,
      criticalEvents: 0,
    });
  });

  it('resolves flowStage when canonicalKind is the safety-learning wrapper', () => {
    const nodes: RiskNode[] = [
      makeNode('f1', 'p1', { canonicalKind: 'safety-learning', flowStage: 'sif-precursor' }),
    ];
    expect(summarizeDashboardZkNodes(nodes, 'p1').criticalEvents).toBe(1);
  });
});
