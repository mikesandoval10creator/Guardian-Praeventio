// SPDX-License-Identifier: MIT
import { describe, expect, it } from 'vitest';
import { NodeType, type RiskNode } from '../types';
import { summarizeCuadrillasZkNodes } from './CuadrillasDashboard';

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
    createdAt: '2026-12-30T00:00:00.000Z',
    updatedAt: '2026-12-30T00:00:00.000Z',
    metadata,
  };
}

describe('summarizeCuadrillasZkNodes', () => {
  it('groups shift/fatigue, lone-worker/geofence and field execution signals scoped to projectId', () => {
    const nodes: RiskNode[] = [
      makeNode('f1', 'p1', { canonicalKind: 'worker-shift-pattern' }),
      makeNode('f2', 'p1', { sourceType: 'worker-overtime-alert' }),
      makeNode('f3', 'p1', { canonicalKind: 'fatigue-alert' }),
      makeNode('f4', 'p1', { canonicalKind: 'circadian-alertness-assessment' }),
      makeNode('l1', 'p1', { canonicalKind: 'man-down-event' }),
      makeNode('l2', 'p1', { canonicalKind: 'man-down-confirmed' }),
      makeNode('l3', 'p1', { canonicalKind: 'lone-worker-escalated' }),
      makeNode('l4', 'p1', { canonicalKind: 'safety-learning', flowStage: 'geofence-breach-entry' }),
      makeNode('l5', 'p1', { canonicalKind: 'geofence-restricted-zone-violation' }),
      makeNode('e1', 'p1', { canonicalKind: 'inspection-pre-task' }),
      makeNode('e2', 'p1', { canonicalKind: 'check-list-cinco-pasos' }),
      makeNode('e3', 'p1', { canonicalKind: 'stop-work-issued' }),
      makeNode('e4', 'p1', { canonicalKind: 'bbs-observation' }),
      makeNode('other', 'p1', { canonicalKind: 'norma-DS-594' }),
      makeNode('other-proj', 'p2', { canonicalKind: 'fatigue-alert' }),
    ];

    expect(summarizeCuadrillasZkNodes(nodes, 'p1')).toEqual({
      total: 13,
      shiftAndFatigue: 4,
      loneWorkerAndGeofence: 5,
      fieldExecution: 4,
    });
  });

  it('returns zeros when empty or unrelated', () => {
    expect(summarizeCuadrillasZkNodes([], 'p1').total).toBe(0);
    expect(summarizeCuadrillasZkNodes([makeNode('x', 'p1', {})], 'p1').total).toBe(0);
  });
});
