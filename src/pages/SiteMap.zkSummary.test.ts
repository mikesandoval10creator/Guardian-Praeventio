// SPDX-License-Identifier: MIT
import { describe, expect, it } from 'vitest';
import { NodeType, type RiskNode } from '../types';
import { summarizeSiteMapZkNodes } from './SiteMap';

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
    createdAt: '2026-12-30T00:00:00.000Z',
    updatedAt: '2026-12-30T00:00:00.000Z',
    metadata,
  };
}

const ALL_IDS = [
  'beacon-ble-mandown',
  'beacon-ble-geofence',
  'site-faena',
  'site-zona',
  'site-frente-trabajo',
  'site-acceso',
  'site-bodega',
  'site-comedor',
  'site-banos',
  'site-enfermeria',
  'site-sala-mando',
  'site-helipuerto',
  'site-zona-confinada-declarada',
];

describe('summarizeSiteMapZkNodes', () => {
  it('groups all 13 site topology and BLE beacon nodes scoped to projectId', () => {
    const nodes: RiskNode[] = [
      ...ALL_IDS.map((kind, i) =>
        makeNode(
          `s${i}`,
          'p1',
          i === 0 ? { sourceType: kind } : i === 1 ? { canonicalKind: 'safety-learning', flowStage: kind } : { canonicalKind: kind },
        ),
      ),
      makeNode('other', 'p1', { canonicalKind: 'fire-event' }),
      makeNode('other-proj', 'p2', { canonicalKind: 'site-faena' }),
    ];

    expect(summarizeSiteMapZkNodes(nodes, 'p1')).toEqual({
      total: 13,
      beacons: 2,
      topologyZones: 11,
    });
  });

  it('returns zeros when empty or unrelated', () => {
    expect(summarizeSiteMapZkNodes([], 'p1')).toEqual({
      total: 0,
      beacons: 0,
      topologyZones: 0,
    });
    expect(summarizeSiteMapZkNodes([makeNode('x', 'p1', {})], 'p1').total).toBe(0);
  });
});
