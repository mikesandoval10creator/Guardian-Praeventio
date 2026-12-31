// SPDX-License-Identifier: MIT
import { describe, expect, it } from 'vitest';
import { NodeType, type RiskNode } from '../types';
import { summarizeShiftHandoverZkNodes } from './ShiftHandover';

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

describe('summarizeShiftHandoverZkNodes', () => {
  it('groups shift/fatigue, permits/changes/logbook and critical alerts with project isolation', () => {
    const nodes: RiskNode[] = [
      makeNode('f1', 'proj-1', { canonicalKind: 'worker-shift-pattern' }),
      makeNode('f2', 'proj-1', { canonicalKind: 'worker-overtime-alert' }),
      makeNode('f3', 'proj-1', { sourceType: 'fatigue-alert' }),
      makeNode('f4', 'proj-1', { canonicalKind: 'circadian-alertness-assessment' }),
      makeNode('c1', 'proj-1', { canonicalKind: 'operational-change-declared' }),
      makeNode('c2', 'proj-1', { canonicalKind: 'permit-issued' }),
      makeNode('c3', 'proj-1', { canonicalKind: 'permit-expired' }),
      makeNode('c4', 'proj-1', { canonicalKind: 'permit-revoked' }),
      makeNode('c5', 'proj-1', { canonicalKind: 'safety-learning', flowStage: 'libro-obras-entry' }),
      makeNode('a1', 'proj-1', { canonicalKind: 'incident-reported' }),
      makeNode('a2', 'proj-1', { canonicalKind: 'near-miss' }),
      makeNode('a3', 'proj-1', { canonicalKind: 'stop-work-issued' }),
      makeNode('a4', 'proj-1', { canonicalKind: 'man-down-confirmed' }),
      makeNode('a5', 'proj-1', { canonicalKind: 'lone-worker-escalated' }),
      makeNode('other', 'proj-1', { canonicalKind: 'seismic-event' }),
      makeNode('other-proj', 'proj-2', { canonicalKind: 'fatigue-alert' }),
    ];

    expect(summarizeShiftHandoverZkNodes(nodes, 'proj-1')).toEqual({
      total: 14,
      fatigueShift: 4,
      permitsChanges: 5,
      criticalAlerts: 5,
    });
  });

  it('returns zeros when empty or unrelated', () => {
    expect(summarizeShiftHandoverZkNodes([], 'proj-1').total).toBe(0);
    expect(summarizeShiftHandoverZkNodes([makeNode('x', 'proj-1', {})], 'proj-1').total).toBe(0);
  });
});
