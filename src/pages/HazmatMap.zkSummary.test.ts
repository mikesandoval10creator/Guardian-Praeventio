// SPDX-License-Identifier: MIT
import { describe, expect, it } from 'vitest';
import { NodeType, type RiskNode } from '../types';
import { summarizeHazmatMapZkNodes } from './HazmatMap';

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

describe('summarizeHazmatMapZkNodes', () => {
  it('groups hazmat assets, releases/plumes (incl. Bernoulli legacy aliases) and DS 43 compliance', () => {
    const nodes: RiskNode[] = [
      makeNode('a1', 'proj-1', { canonicalKind: 'asset-tanque-hazmat' }),
      makeNode('a2', 'proj-1', { canonicalKind: 'asset-tanque-combustible' }),
      makeNode('a3', 'proj-1', { canonicalKind: 'asset-tanque-glp' }),
      makeNode('a4', 'proj-1', { sourceType: 'asset-cilindro-gas' }),
      makeNode('a5', 'proj-1', { canonicalKind: 'asset-tuberia-proceso' }),
      makeNode('r1', 'proj-1', { canonicalKind: 'environmental-spill' }),
      makeNode('r2', 'proj-1', { canonicalKind: 'gas-release-event' }),
      makeNode('r3', 'proj-1', { canonicalKind: 'burn-chemical' }),
      makeNode('r4', 'proj-1', { canonicalKind: 'exposure-acute' }),
      makeNode('r5', 'proj-1', { canonicalKind: 'hazmat-pipe' }),
      makeNode('r6', 'proj-1', { canonicalKind: 'gas-leak-anomaly' }),
      makeNode('r7', 'proj-1', { canonicalKind: 'gas-dispersion' }),
      makeNode('d1', 'proj-1', { canonicalKind: 'simulacro-derrame-quimico' }),
      makeNode('d2', 'proj-1', { canonicalKind: 'norma-DS-43' }),
      makeNode('d3', 'proj-1', { canonicalKind: 'norma-DS-43-Art-22' }),
      makeNode('d4', 'proj-1', { canonicalKind: 'safety-learning', flowStage: 'norma-DS-43-Art-46' }),
      makeNode('other', 'proj-1', { canonicalKind: 'seismic-event' }),
      makeNode('other-proj', 'proj-2', { canonicalKind: 'asset-tanque-hazmat' }),
    ];

    expect(summarizeHazmatMapZkNodes(nodes, 'proj-1')).toEqual({
      total: 16,
      hazmatAssets: 5,
      releasesPlumes: 7,
      ds43Compliance: 4,
    });
  });

  it('returns zeros when empty or unrelated', () => {
    expect(summarizeHazmatMapZkNodes([], 'proj-1').total).toBe(0);
    expect(summarizeHazmatMapZkNodes([makeNode('x', 'proj-1', {})], 'proj-1').total).toBe(0);
  });
});
