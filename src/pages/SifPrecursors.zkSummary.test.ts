// SPDX-License-Identifier: MIT
import { describe, expect, it } from 'vitest';
import { NodeType, type RiskNode } from '../types';
import { summarizeSifPrecursorsZkNodes } from './SifPrecursors';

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

describe('summarizeSifPrecursorsZkNodes', () => {
  it('groups SIF precursors, high-energy events and stop-work actions with project isolation', () => {
    const nodes: RiskNode[] = [
      makeNode('p1', 'proj-1', { canonicalKind: 'sif-precursor' }),
      makeNode('p2', 'proj-1', { canonicalKind: 'near-miss' }),
      makeNode('p3', 'proj-1', { sourceType: 'fatality' }),
      makeNode('p4', 'proj-1', { canonicalKind: 'lost-time-injury' }),
      makeNode('e1', 'proj-1', { canonicalKind: 'fall-from-height' }),
      makeNode('e2', 'proj-1', { canonicalKind: 'electric-arc-event' }),
      makeNode('e3', 'proj-1', { canonicalKind: 'explosion-event' }),
      makeNode('e4', 'proj-1', { canonicalKind: 'asphyxiation-risk-event' }),
      makeNode('e5', 'proj-1', { canonicalKind: 'crush-event' }),
      makeNode('e6', 'proj-1', { canonicalKind: 'safety-learning', flowStage: 'gas-release-event' }),
      makeNode('s1', 'proj-1', { canonicalKind: 'stop-work-issued' }),
      makeNode('s2', 'proj-1', { canonicalKind: 'stop-work-lifted' }),
      makeNode('s3', 'proj-1', { canonicalKind: 'orden-paralizacion' }),
      makeNode('s4', 'proj-1', { canonicalKind: 'levantamiento-paralizacion' }),
      makeNode('other', 'proj-1', { canonicalKind: 'seismic-event' }),
      makeNode('other-proj', 'proj-2', { canonicalKind: 'sif-precursor' }),
    ];

    expect(summarizeSifPrecursorsZkNodes(nodes, 'proj-1')).toEqual({
      total: 14,
      precursors: 4,
      highEnergyEvents: 6,
      stopWorkActions: 4,
    });
  });

  it('returns zeros when empty or unrelated', () => {
    expect(summarizeSifPrecursorsZkNodes([], 'proj-1').total).toBe(0);
    expect(summarizeSifPrecursorsZkNodes([makeNode('x', 'proj-1', {})], 'proj-1').total).toBe(0);
  });
});
