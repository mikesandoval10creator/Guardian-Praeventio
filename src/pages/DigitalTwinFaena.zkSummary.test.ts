// @vitest-environment jsdom
import { describe, expect, it, vi } from 'vitest';
import { NodeType, type RiskNode } from '../types';

vi.mock('@react-three/fiber', () => ({
  Canvas: () => null,
}));
vi.mock('@react-three/drei', () => ({
  OrbitControls: () => null,
  Grid: () => null,
  Environment: () => null,
  useGLTF: () => ({ scene: null }),
}));
vi.mock('../services/firebase', () => ({
  db: {},
  doc: vi.fn(),
  getDoc: vi.fn(),
}));
vi.mock('../services/digitalTwin/placedObjectsStore', () => ({
  savePlacedObject: vi.fn(),
  subscribePlacedObjects: vi.fn(() => () => {}),
  updatePlacedObject: vi.fn(),
}));
vi.mock('../services/digitalTwin/photogrammetry/reconstructionJobStore', () => ({
  subscribeReconstructionJobs: vi.fn(() => () => {}),
}));

import { summarizeDigitalTwinZkNodes } from './DigitalTwinFaena';

function makeTwinZkNode(
  id: string,
  projectId: string,
  canonicalKind: string,
  useSourceType = false,
): RiskNode {
  return {
    id,
    projectId,
    type: NodeType.ASSET,
    title: id,
    description: '',
    tags: [],
    connections: [],
    metadata: useSourceType ? { sourceType: canonicalKind } : { canonicalKind },
    createdAt: '2026-12-31T00:00:00.000Z',
    updatedAt: '2026-12-31T00:00:00.000Z',
  };
}

describe('summarizeDigitalTwinZkNodes', () => {
  it('resolves legacy slam-mesh alias and counts topology, assets/beacons, and IoT sensors per project', () => {
    const nodes = [
      makeTwinZkNode('m1', 'p1', 'slam-mesh'),
      makeTwinZkNode('s1', 'p1', 'site-faena'),
      makeTwinZkNode('a1', 'p1', 'asset-grua-torre', true),
      makeTwinZkNode('b1', 'p1', 'beacon-ble-geofence'),
      makeTwinZkNode('i1', 'p1', 'sensor-iot-pm25'),
      makeTwinZkNode('x1', 'p2', 'asset-excavadora'),
      makeTwinZkNode('u1', 'p1', 'permit-issued'),
    ];
    expect(summarizeDigitalTwinZkNodes(nodes, null)).toEqual({
      slamMeshes: 0,
      topologyAnchors: 0,
      assetsAndBeacons: 0,
      iotSensors: 0,
      total: 0,
    });
    expect(summarizeDigitalTwinZkNodes(nodes, 'p1')).toEqual({
      slamMeshes: 1,
      topologyAnchors: 1,
      assetsAndBeacons: 2,
      iotSensors: 1,
      total: 5,
    });
  });
});
