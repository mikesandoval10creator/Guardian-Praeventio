// @vitest-environment jsdom
import { describe, expect, it } from 'vitest';
import { NodeType, type RiskNode } from '../types';
import {
  TELEMETRY_ENV_ZK_KINDS,
  TELEMETRY_GEOHAZARD_ZK_KINDS,
  TELEMETRY_IOT_ZK_KINDS,
  summarizeTelemetryZkNodes,
} from './Telemetry';

function makeTelemetryZkNode(
  id: string,
  projectId: string,
  canonicalKind: string,
  useSourceType = false,
): RiskNode {
  return {
    id,
    projectId,
    type: NodeType.HYGIENE,
    title: id,
    description: '',
    tags: [],
    connections: [],
    metadata: useSourceType ? { sourceType: canonicalKind } : { canonicalKind },
    createdAt: '2026-12-31T00:00:00.000Z',
    updatedAt: '2026-12-31T00:00:00.000Z',
  };
}

describe('summarizeTelemetryZkNodes', () => {
  it('covers all 33 canonical sensorBus IDs across the 3 telemetry sets', () => {
    expect(TELEMETRY_IOT_ZK_KINDS.size).toBe(16);
    expect(TELEMETRY_ENV_ZK_KINDS.size).toBe(11);
    expect(TELEMETRY_GEOHAZARD_ZK_KINDS.size).toBe(6);

    const nodes: RiskNode[] = [
      ...[...TELEMETRY_IOT_ZK_KINDS].map((k, i) => makeTelemetryZkNode(`i-${i}`, 'p1', k)),
      ...[...TELEMETRY_ENV_ZK_KINDS].map((k, i) => makeTelemetryZkNode(`e-${i}`, 'p1', k, i === 0)),
      ...[...TELEMETRY_GEOHAZARD_ZK_KINDS].map((k, i) => makeTelemetryZkNode(`g-${i}`, 'p1', k)),
    ];
    expect(summarizeTelemetryZkNodes(nodes, 'p1')).toEqual({
      iotSensors: 16,
      environmental: 11,
      geohazards: 6,
      total: 33,
    });
  });

  it('returns zeros without projectId and isolates across projects while ignoring unrelated kinds', () => {
    const nodes = [
      makeTelemetryZkNode('i1', 'p1', 'sensor-iot-lel'),
      makeTelemetryZkNode('e1', 'p1', 'lel-proximity-warning', true),
      makeTelemetryZkNode('g1', 'p2', 'sinkhole-detected'),
      makeTelemetryZkNode('u1', 'p1', 'permit-issued'),
    ];
    expect(summarizeTelemetryZkNodes(nodes, null)).toEqual({
      iotSensors: 0,
      environmental: 0,
      geohazards: 0,
      total: 0,
    });
    expect(summarizeTelemetryZkNodes(nodes, 'p1')).toEqual({
      iotSensors: 1,
      environmental: 1,
      geohazards: 0,
      total: 2,
    });
  });
});
